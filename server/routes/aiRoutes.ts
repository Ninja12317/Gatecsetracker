import express from 'express';
import { SUBJECT_MAP, GATE_2027_SYLLABUS } from '../../src/data/syllabus.ts';
import {
  sanitizeFetchedQuestions,
  VALID_SUBJECT_IDS,
} from '../../src/utils/pyqServerHelpers.ts';
import { parseAndCategorizeBulkJson } from '../../src/utils/vaultImporter.ts';
import type { Question, SubjectId } from '../../src/types/index.ts';
import {
  callSubqSavant,
  extractImageUrlsFromHtml,
  fetchPublicImageAsDataUri,
  sanitizeReasoningEffort,
  streamSubqSavant,
  testSubqConnection,
  validateInlineImageDataUri,
  validateInlinePdfDataUri,
  type SubqChatMessage,
  type SubqContentPart,
} from '../services/subqClient.ts';

// Static prefix kept byte-identical across calls to maximize prompt caching
const GATE_COPILOT_SYSTEM_PROMPT = `You are an elite IIT Madras GATE CSE 2027 mentor and subject-matter expert across all 12 official GATE CSE 2027 sections:
1. General Aptitude (GA)
2. Engineering Mathematics (EM: Discrete Math, Linear Algebra, Calculus, Probability)
3. Digital Logic (DL)
4. Computer Organization & Architecture (COA)
5. C Programming (C)
6. Data Structures (DS)
7. Algorithms (ALGO)
8. Theory of Computation (TOC)
9. Compiler Design (CD)
10. Operating Systems (OS)
11. Databases (DBMS)
12. Computer Networks (CN)

Output Rules (Strict):
- Lead immediately with a crisp 1-line **Answer / Verdict** (never greet or add filler).
- Format all equations, recurrences, asymptotic bounds, and matrices in valid KaTeX ($...$ inline, $$...$$ display, \\begin{bmatrix}...\\end{bmatrix}).
- Keep explanations sharp and exam-focused: 3 to 5 tight bullet points by default unless the student explicitly requests Deep Proof mode.
- When solving numericals or code snippets, check exact edge cases (0-vs-1 indexing, byte-vs-word addressing, signed overflow, short-circuit evaluation, IEEE-754 rounding, TCP/IP header lengths).
- When relevant, end with a bold 1-line **GATE Trap:** or **Exam Shortcut:** callout.
- Never mention internal models, providers, APIs, tokens, or billing.`;

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeSolvedKey(
  rawFormat: string,
  correctAnswerRaw: string,
  natAnswerRaw?: number
): {
  questionType: 'MCQ' | 'MSQ' | 'NAT';
  correctAnswer: string;
  correctOption: string;
  correctOptions: string[];
  natAnswer: number;
} {
  const upperFmt = String(rawFormat || 'MCQ').trim().toUpperCase();
  const questionType: 'MCQ' | 'MSQ' | 'NAT' =
    upperFmt === 'MSQ' || upperFmt === 'NAT' ? upperFmt : 'MCQ';

  const trimmed = String(correctAnswerRaw || '').trim();

  if (questionType === 'MCQ') {
    const letter = trimmed.toUpperCase().replace(/[^A-E]/g, '').slice(0, 1);
    return {
      questionType,
      correctAnswer: letter,
      correctOption: letter,
      correctOptions: [],
      natAnswer: 0,
    };
  }

  if (questionType === 'MSQ') {
    const letters = Array.from(
      new Set(
        trimmed
          .toUpperCase()
          .replace(/[^A-E]/g, '')
          .split('')
          .filter((c) => /^[A-E]$/.test(c))
      )
    ).sort();
    return {
      questionType,
      correctAnswer: letters.join(','),
      correctOption: '',
      correctOptions: letters,
      natAnswer: 0,
    };
  }

  const numericCandidate =
    typeof natAnswerRaw === 'number' && Number.isFinite(natAnswerRaw)
      ? natAnswerRaw
      : Number(trimmed.replace(/[^0-9.+-]/g, ''));
  const natAnswer = Number.isFinite(numericCandidate) ? numericCandidate : 0;
  return {
    questionType: 'NAT',
    correctAnswer: trimmed || String(natAnswer),
    correctOption: '',
    correctOptions: [],
    natAnswer,
  };
}

export function createAiRouter(): express.Router {
  const router = express.Router();

  /**
   * GET /api/ai/test-subq
   * Minimal reasoning_effort: "low" live ping to subq-savant-1.4.
   */
  router.get('/test-subq', async (_req, res) => {
    const result = await testSubqConnection();
    const statusMessage = result.ok
      ? `SubQ Savant responded in ${result.latencyMs}ms${result.replyPreview ? ` ("${result.replyPreview}")` : ''}.`
      : result.errorMessage || 'SubQ Savant API key is not configured on the server.';
    res.status(200).json({
      ...result,
      connected: result.ok,
      modelUsed: result.model,
      statusMessage,
    });
  });

  /**
   * POST /api/ai/solve-pyq
   * Solves a single GATE PYQ (MCQ, MSQ, NAT), automatically converting any embedded
   * public <img> URLs in bodyHtml to inline base64 data URIs on the server.
   */
  router.post('/solve-pyq', async (req, res) => {
    const rawPrompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
    const rawBodyHtml = typeof req.body?.bodyHtml === 'string' ? req.body.bodyHtml : '';
    const title = typeof req.body?.title === 'string' ? req.body.title.slice(0, 220) : 'GATE CSE PYQ';
    const formatRaw = typeof req.body?.format === 'string' ? req.body.format.toUpperCase() : 'MCQ';
    const format: 'MCQ' | 'MSQ' | 'NAT' =
      formatRaw === 'MSQ' || formatRaw === 'NAT' ? formatRaw : 'MCQ';
    const sourceUrl = typeof req.body?.sourceUrl === 'string' ? req.body.sourceUrl.slice(0, 400) : '';
    const rawOptions = Array.isArray(req.body?.options) ? req.body.options.slice(0, 6) : [];
    const effort = sanitizeReasoningEffort(req.body?.reasoningEffort);

    const questionText = (rawBodyHtml ? stripHtml(rawBodyHtml) : rawPrompt).slice(0, 6500);
    if (questionText.length < 6) {
      res.status(400).json({ ok: false, errorMessage: 'Question statement is too short to solve.' });
      return;
    }

    const optionsBlock =
      format !== 'NAT' && rawOptions.length > 0
        ? `\nOptions:\n${rawOptions
            .map((o: { id?: string; text?: string }) => `${String(o?.id ?? '')}. ${stripHtml(String(o?.text ?? '')).slice(0, 600)}`)
            .join('\n')}`
        : '';

    // Fetch up to 2 embedded diagrams server-side and encode as inline base64 data URIs
    const imgUrls = extractImageUrlsFromHtml(rawBodyHtml, 2);
    const inlineImages: string[] = [];
    for (const url of imgUrls) {
      const dataUri = await fetchPublicImageAsDataUri(url);
      if (dataUri) inlineImages.push(dataUri);
    }

    const promptText = `Solve this GATE Computer Science Previous Year Question rigorously from first principles.
Title: ${title}
Format: ${format}
Reference: ${sourceUrl || 'GATE CSE Archive'}
Question:
${questionText}${optionsBlock}

Requirements:
- Use valid KaTeX math notation ($...$ inline, $$...$$ display) in stepsMarkdown.
- For MCQ: correctAnswer MUST be a single uppercase letter (A, B, C, or D).
- For MSQ: correctAnswer MUST be comma-separated sorted uppercase letters (e.g. "A,C").
- For NAT: correctAnswer MUST be the exact numeric string (and populate natAnswer with the numeric value, natTolerance typically 0.01).
- Double-check edge cases, sign conventions, 0-vs-1 indexing, and byte-vs-word addressing.`;

    const userContent: string | SubqContentPart[] =
      inlineImages.length > 0
        ? [
            { type: 'text', text: promptText },
            ...inlineImages.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
          ]
        : promptText;

    const result = await callSubqSavant<{
      correctAnswer: string;
      questionType: string;
      confidence: string;
      natAnswer: number;
      natTolerance: number;
      stepsMarkdown: string;
      optionElimination: string;
      shortcutTip: string;
    }>({
      reasoningEffort: effort,
      messages: [
        {
          role: 'system',
          content:
            'You are a senior IIT Madras GATE CSE professor. Solve GATE PYQs with zero hand-waving, exact arithmetic, and KaTeX formulas.',
        },
        { role: 'user', content: userContent },
      ],
      jsonSchema: {
        name: 'gate_pyq_solution',
        schema: {
          type: 'object',
          properties: {
            correctAnswer: { type: 'string' },
            questionType: { type: 'string', enum: ['MCQ', 'MSQ', 'NAT'] },
            confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
            natAnswer: { type: 'number' },
            natTolerance: { type: 'number' },
            stepsMarkdown: { type: 'string' },
            optionElimination: { type: 'string' },
            shortcutTip: { type: 'string' },
          },
        },
      },
    });

    if (!result.ok || !result.parsed) {
      res.status(200).json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        statusCode: result.statusCode,
        errorMessage: result.errorMessage || 'Could not solve this PYQ right now.',
        usage: result.usage,
      });
      return;
    }

    const p = result.parsed;
    const norm = normalizeSolvedKey(p.questionType || format, p.correctAnswer, p.natAnswer);
    const natTolerance =
      norm.questionType === 'NAT' && Number.isFinite(p.natTolerance)
        ? Math.max(0, Math.min(100, p.natTolerance))
        : 0.01;

    res.json({
      ok: true,
      engine: result.engine,
      modelUsed: result.modelUsed,
      fallbackUsed: result.fallbackUsed,
      latencyMs: result.latencyMs,
      imagesAnalyzed: inlineImages.length,
      usage: result.usage,
      solution: {
        correctAnswer: norm.correctAnswer,
        questionType: norm.questionType,
        correctOption: norm.correctOption,
        correctOptions: norm.correctOptions,
        natAnswer: norm.natAnswer,
        natTolerance,
        confidence: p.confidence === 'high' || p.confidence === 'medium' || p.confidence === 'low' ? p.confidence : 'high',
        stepsMarkdown: String(p.stepsMarkdown || '').trim().slice(0, 6000),
        optionElimination: String(p.optionElimination || '').trim().slice(0, 2800),
        shortcutTip: String(p.shortcutTip || '').trim().slice(0, 1200),
      },
    });
  });

  /**
   * POST /api/ai/solve-batch
   * Solves up to 25 pending-key GATE PYQs in ONE single SubQ Savant (reasoning_effort: "high") call.
   */
  router.post('/solve-batch', async (req, res) => {
    const rawList = Array.isArray(req.body?.questions) ? req.body.questions.slice(0, 25) : [];
    if (rawList.length === 0) {
      res.status(400).json({ ok: false, errorMessage: 'Provide at least 1 pending question to solve.' });
      return;
    }

    const formattedItems = rawList.map(
      (
        item: {
          id?: string;
          title?: string;
          format?: string;
          prompt?: string;
          bodyHtml?: string;
          options?: Array<{ id?: string; text?: string }>;
        },
        idx: number
      ) => {
        const id = String(item?.id || `q_${idx}`).slice(0, 120);
        const fmt =
          typeof item?.format === 'string' && ['MCQ', 'MSQ', 'NAT'].includes(item.format.toUpperCase())
            ? item.format.toUpperCase()
            : 'MCQ';
        const text = (item?.bodyHtml ? stripHtml(String(item.bodyHtml)) : String(item?.prompt || '')).slice(0, 1500);
        const opts =
          fmt !== 'NAT' && Array.isArray(item?.options) && item.options.length > 0
            ? item.options
                .slice(0, 5)
                .map((o) => `  ${String(o?.id ?? '')}. ${stripHtml(String(o?.text ?? '')).slice(0, 220)}`)
                .join('\n')
            : '';
        return `[Q#${idx + 1} | questionId="${id}" | format=${fmt} | title="${String(item?.title || '').slice(0, 100)}"]\n${text}${opts ? `\n${opts}` : ''}`;
      }
    );

    const result = await callSubqSavant<{
      solutions: Array<{
        questionId: string;
        questionType: string;
        correctAnswer: string;
        natAnswer: number;
        natTolerance: number;
        confidence: string;
        stepsMarkdown: string;
        optionElimination: string;
        shortcutTip: string;
      }>;
    }>({
      reasoningEffort: 'high',
      timeoutMs: 150_000,
      messages: [
        {
          role: 'system',
          content:
            'You are a senior IIT Madras GATE CSE professor grading a full batch of GATE PYQs. Solve every single question carefully and return exact official keys and KaTeX explanations for ALL questionIds.',
        },
        {
          role: 'user',
          content: `Solve all ${formattedItems.length} pending GATE CSE questions below. Preserve the exact questionId for each item.\n\n${formattedItems.join('\n\n---\n\n')}`,
        },
      ],
      jsonSchema: {
        name: 'gate_batch_solutions',
        schema: {
          type: 'object',
          properties: {
            solutions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  questionId: { type: 'string' },
                  questionType: { type: 'string', enum: ['MCQ', 'MSQ', 'NAT'] },
                  correctAnswer: { type: 'string' },
                  natAnswer: { type: 'number' },
                  natTolerance: { type: 'number' },
                  confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
                  stepsMarkdown: { type: 'string' },
                  optionElimination: { type: 'string' },
                  shortcutTip: { type: 'string' },
                },
              },
            },
          },
        },
      },
    });

    if (!result.ok || !result.parsed || !Array.isArray(result.parsed.solutions)) {
      res.status(200).json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        statusCode: result.statusCode,
        errorMessage: result.errorMessage || 'Batch solve failed right now.',
        usage: result.usage,
      });
      return;
    }

    const normalized = result.parsed.solutions
      .filter((s) => s && typeof s.questionId === 'string' && s.questionId.trim().length > 0)
      .map((s) => {
        const norm = normalizeSolvedKey(s.questionType, s.correctAnswer, s.natAnswer);
        return {
          questionId: s.questionId.trim(),
          questionType: norm.questionType,
          correctAnswer: norm.correctAnswer,
          correctOption: norm.correctOption,
          correctOptions: norm.correctOptions,
          natAnswer: norm.natAnswer,
          natTolerance:
            norm.questionType === 'NAT' && Number.isFinite(s.natTolerance)
              ? Math.max(0, Math.min(100, s.natTolerance))
              : 0.01,
          confidence:
            s.confidence === 'high' || s.confidence === 'medium' || s.confidence === 'low'
              ? s.confidence
              : 'high',
          stepsMarkdown: String(s.stepsMarkdown || '').trim().slice(0, 4800),
          optionElimination: String(s.optionElimination || '').trim().slice(0, 2000),
          shortcutTip: String(s.shortcutTip || '').trim().slice(0, 1000),
        };
      });

    res.json({
      ok: true,
      engine: result.engine,
      modelUsed: result.modelUsed,
      fallbackUsed: result.fallbackUsed,
      latencyMs: result.latencyMs,
      usage: result.usage,
      solutions: normalized,
    });
  });

  /**
   * POST /api/ai/doubt-chat
   * Multi-turn follow-up doubt tutor below any solved GATE PYQ.
   */
  router.post('/doubt-chat', async (req, res) => {
    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (message.length < 2 || message.length > 2000) {
      res.status(400).json({ ok: false, errorMessage: 'Enter a doubt between 2 and 2,000 characters.' });
      return;
    }

    const qCtx = req.body?.questionContext && typeof req.body.questionContext === 'object' ? req.body.questionContext : {};
    const qPrompt = stripHtml(String(qCtx.prompt || qCtx.bodyHtml || '')).slice(0, 3000);
    const qAnswer = String(qCtx.officialAnswer || '').slice(0, 200);
    const qExpl = String(qCtx.explanation || '').slice(0, 2500);
    const qOptions = Array.isArray(qCtx.options)
      ? qCtx.options
          .slice(0, 5)
          .map((o: { id?: string; text?: string }) => `${String(o?.id ?? '')}. ${stripHtml(String(o?.text ?? '')).slice(0, 250)}`)
          .join('\n')
      : '';

    const rawHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-8) : [];
    const messages: SubqChatMessage[] = [
      {
        role: 'system',
        content: `You are an IIT Madras GATE CSE 2027 tutor answering a student's follow-up doubt on a specific PYQ.
Be direct, mathematically rigorous, concise (under 220 words unless a derivation is needed), and format all formulas with KaTeX ($...$ / $$...$$).
Never contradict verified mathematics; if the student asks "why isn't option B right?", give a concrete counter-example.

QUESTION CONTEXT:
Title: ${String(qCtx.title || 'GATE PYQ').slice(0, 160)}
Format: ${String(qCtx.format || 'MCQ').slice(0, 12)}
Statement: ${qPrompt}
${qOptions ? `Options:\n${qOptions}` : ''}
Official/Solved Key: ${qAnswer || 'Not yet saved'}
Existing Explanation: ${qExpl || 'None'}`,
      },
    ];

    for (const turn of rawHistory) {
      if (!turn || typeof turn !== 'object') continue;
      const role = turn.role === 'assistant' ? 'assistant' : 'user';
      const text = typeof turn.text === 'string' ? turn.text.trim().slice(0, 1500) : '';
      if (text) {
        messages.push({ role, content: text });
      }
    }
    messages.push({ role: 'user', content: message });

    const result = await callSubqSavant({
      reasoningEffort: sanitizeReasoningEffort(req.body?.reasoningEffort),
      messages,
    });

    if (!result.ok) {
      res.status(200).json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        statusCode: result.statusCode,
        errorMessage: result.errorMessage || 'Could not answer your doubt right now.',
        usage: result.usage,
      });
      return;
    }

    res.json({
      ok: true,
      engine: result.engine,
      modelUsed: result.modelUsed,
      fallbackUsed: result.fallbackUsed,
      latencyMs: result.latencyMs,
      usage: result.usage,
      replyMarkdown: result.content,
    });
  });

  /**
   * POST /api/ai/generate-questions
   * GATE 2027 Extra Questions Generator (5/10/15/25 original exam-grade questions).
   */
  router.post('/generate-questions', async (req, res) => {
    const rawSubject = typeof req.body?.subjectId === 'string' ? req.body.subjectId.trim().toLowerCase() : 'algo';
    const isWeakMix = rawSubject === 'weak_mix';
    if (!isWeakMix && !VALID_SUBJECT_IDS.includes(rawSubject as SubjectId)) {
      res.status(400).json({ ok: false, errorMessage: 'Invalid GATE CSE 2027 subject selected.' });
      return;
    }

    const allowedCounts = new Set([5, 10, 15, 25]);
    const rawCount = Number(req.body?.count);
    const count = allowedCounts.has(rawCount) ? rawCount : 5;

    const formatMode =
      typeof req.body?.formatMode === 'string' && ['mix', 'MCQ', 'MSQ', 'NAT'].includes(req.body.formatMode)
        ? (req.body.formatMode as 'mix' | 'MCQ' | 'MSQ' | 'NAT')
        : 'mix';

    const difficultyMode =
      typeof req.body?.difficulty === 'string' &&
      ['standard', 'iitm_tough', 'quick_1m'].includes(req.body.difficulty)
        ? (req.body.difficulty as 'standard' | 'iitm_tough' | 'quick_1m')
        : 'standard';

    const subtopicFocus =
      typeof req.body?.subtopicFocus === 'string' ? req.body.subtopicFocus.trim().slice(0, 160) : '';

    const weakSubjects: SubjectId[] = Array.isArray(req.body?.weakSubjects)
      ? req.body.weakSubjects
          .map((s: unknown) => String(s).trim().toLowerCase())
          .filter((s: string): s is SubjectId => VALID_SUBJECT_IDS.includes(s as SubjectId))
          .slice(0, 6)
      : [];

    const mistakeSubtopics: string[] = Array.isArray(req.body?.mistakeSubtopics)
      ? req.body.mistakeSubtopics
          .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
          .map((s: string) => s.trim().slice(0, 100))
          .slice(0, 12)
      : [];

    const existingFingerprints = new Set<string>(
      Array.isArray(req.body?.existingFingerprints)
        ? req.body.existingFingerprints.filter((x: unknown): x is string => typeof x === 'string').slice(0, 800)
        : []
    );

    const subjectBrief = isWeakMix
      ? `Weak / Mistake Bucket Mix across subjects: ${
          weakSubjects.length > 0
            ? weakSubjects.map((id) => `${SUBJECT_MAP[id]?.name} ("${id}")`).join(', ')
            : 'OS ("os"), DBMS ("dbms"), COA ("coa"), Algorithms ("algo"), TOC ("toc"), CN ("cn")'
        }.${mistakeSubtopics.length > 0 ? ` Focus specifically on these weak subtopics: ${mistakeSubtopics.join('; ')}.` : ''}`
      : `Subject: ${SUBJECT_MAP[rawSubject as SubjectId].name} (subjectId: "${rawSubject}"). Official subtopics: ${SUBJECT_MAP[
          rawSubject as SubjectId
        ].subtopics
          .map((s) => s.title)
          .join('; ')}.${subtopicFocus ? ` Specific concept focus requested: "${subtopicFocus}".` : ''}`;

    const formatInstruction =
      formatMode === 'mix'
        ? 'Use a realistic GATE 2027 mix (~55% MCQ, ~20% MSQ, ~25% NAT).'
        : `Generate STRICTLY ${formatMode} questions only.`;

    const difficultyInstruction =
      difficultyMode === 'iitm_tough'
        ? 'Difficulty: IIT Madras Tough / Conceptual Twist (2-mark heavy, multi-concept synthesis, subtle boundary/MSQ traps).'
        : difficultyMode === 'quick_1m'
        ? 'Difficulty: Quick 1-Mark Drills (ALL questions marks=1, crisp conceptual checks, 60–90 second solving time).'
        : 'Difficulty: Standard GATE 2027 paper calibration (balanced 1-mark and 2-mark questions, authentic IIT exam style).';

    const result = await callSubqSavant<{ questions: Array<Record<string, unknown>> }>({
      reasoningEffort: 'high',
      timeoutMs: 160_000,
      messages: [
        {
          role: 'system',
          content: `You are an IIT Madras GATE CSE 2027 exam paper setter creating 100% ORIGINAL, never-before-seen practice questions (NOT copied verbatim from old PYQs).
Every single question MUST have:
- Unambiguous, self-contained problem statement with valid KaTeX ($...$ / $$...$$).
- Verified, mathematically double-checked answer key (MCQ: single letter A/B/C/D; MSQ: sorted uppercase array of 1-4 letters; NAT: exact finite number with natTolerance).
- Concise, rigorous step-by-step proof in explanation and distractor breakdown in wrongOptionAnalysis.
- Valid canonical subjectId from: ${VALID_SUBJECT_IDS.join(', ')}.`,
        },
        {
          role: 'user',
          content: `Generate EXACTLY ${count} original GATE CSE 2027 practice questions.
${subjectBrief}
${formatInstruction}
${difficultyInstruction}
For NAT questions, set options to [] and correctOption to "" and correctOptions to [].
For MCQ questions, provide 4 options (A, B, C, D), set correctOption to one of A/B/C/D, correctOptions to [], natAnswer to 0.
For MSQ questions, provide 4 options (A, B, C, D), set correctOptions to sorted array of all true options (e.g. ["A","C"]), correctOption to "", natAnswer to 0.`,
        },
      ],
      jsonSchema: {
        name: 'gate27_extra_questions',
        schema: {
          type: 'object',
          properties: {
            questions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  subjectId: { type: 'string', enum: [...VALID_SUBJECT_IDS] },
                  subtopic: { type: 'string' },
                  format: { type: 'string', enum: ['MCQ', 'MSQ', 'NAT'] },
                  marks: { type: 'number', enum: [1, 2] },
                  difficulty: { type: 'string', enum: ['Easy', 'Medium', 'Hard'] },
                  prompt: { type: 'string' },
                  codeSnippet: { type: 'string' },
                  options: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', enum: ['A', 'B', 'C', 'D'] },
                        text: { type: 'string' },
                      },
                    },
                  },
                  correctOption: { type: 'string' },
                  correctOptions: { type: 'array', items: { type: 'string' } },
                  natAnswer: { type: 'number' },
                  natTolerance: { type: 'number' },
                  natUnit: { type: 'string' },
                  explanation: { type: 'string' },
                  wrongOptionAnalysis: { type: 'string' },
                },
              },
            },
          },
        },
      },
    });

    if (!result.ok || !result.parsed || !Array.isArray(result.parsed.questions)) {
      res.status(200).json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        statusCode: result.statusCode,
        errorMessage: result.errorMessage || 'Could not generate extra questions right now.',
        usage: result.usage,
      });
      return;
    }

    const sanitized = sanitizeFetchedQuestions(result.parsed.questions, {
      defaultSubjectId: isWeakMix ? weakSubjects[0] ?? 'algo' : (rawSubject as SubjectId),
      fallbackSourceUrl: 'https://gate2027.iitm.ac.in/',
      existingFingerprints,
      maxItems: count,
    });

    const taggedQuestions: Question[] = sanitized.map((q, idx) => ({
      ...q,
      id: `ai27-${Date.now().toString(36)}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      year: 2027,
      marks: difficultyMode === 'quick_1m' ? 1 : q.marks,
      sourceTag: 'AI Practice 2027',
      sourceCategory: 'EXTRA_PRACTICE',
      hasAnswerKey: true,
      isCustom: true,
      verifiedByAi: true,
    }));

    res.json({
      ok: true,
      engine: result.engine,
      modelUsed: result.modelUsed,
      fallbackUsed: result.fallbackUsed,
      latencyMs: result.latencyMs,
      usage: result.usage,
      questions: taggedQuestions,
    });
  });

  /**
   * POST /api/ai/check-image
   * Analyzes a Sketchpad canvas snapshot or uploaded question photo (inline base64 JPEG/PNG).
   */
  router.post('/check-image', async (req, res) => {
    const imageDataUri = typeof req.body?.imageDataUri === 'string' ? req.body.imageDataUri.trim() : '';
    const check = validateInlineImageDataUri(imageDataUri);
    if (!check.ok) {
      res.status(400).json({ ok: false, errorMessage: check.error || 'Invalid image data.' });
      return;
    }

    const contextText =
      typeof req.body?.contextText === 'string' ? req.body.contextText.trim().slice(0, 2000) : '';
    const mode = req.body?.mode === 'solve_image' ? 'solve_image' : 'check_work';

    const instruction =
      mode === 'solve_image'
        ? `Read the GATE CSE problem, diagram, circuit, automaton, or handwritten derivation in this image and solve it completely from first principles.`
        : `Inspect the student's rough work / derivation / diagram drawn on the sketchpad image. Identify any algebra, sign, logic, or conceptual mistakes, then provide the clean corrected derivation and final answer.`;

    const result = await callSubqSavant<{
      verdict: string;
      summary: string;
      mistakesFound: string[];
      correctedStepsMarkdown: string;
      finalAnswer: string;
      keyFormula: string;
    }>({
      reasoningEffort: 'high',
      timeoutMs: 120_000,
      messages: [
        {
          role: 'system',
          content:
            'You are an IIT Madras GATE CSE professor reviewing a student sketchpad or problem image. Be precise, supportive, and render all math with valid KaTeX ($...$ / $$...$$).',
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `${instruction}${contextText ? `\n\nAssociated Question Context:\n${contextText}` : ''}`,
            },
            {
              type: 'image_url',
              image_url: { url: imageDataUri },
            },
          ],
        },
      ],
      jsonSchema: {
        name: 'sketchpad_work_audit',
        schema: {
          type: 'object',
          properties: {
            verdict: {
              type: 'string',
              enum: ['Correct', 'Partially Correct', 'Mistake Detected', 'Problem Solved', 'Unclear Image'],
            },
            summary: { type: 'string' },
            mistakesFound: { type: 'array', items: { type: 'string' } },
            correctedStepsMarkdown: { type: 'string' },
            finalAnswer: { type: 'string' },
            keyFormula: { type: 'string' },
          },
        },
      },
    });

    if (!result.ok || !result.parsed) {
      res.status(200).json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        statusCode: result.statusCode,
        errorMessage: result.errorMessage || 'Could not analyze the sketchpad image right now.',
        usage: result.usage,
      });
      return;
    }

    res.json({
      ok: true,
      engine: result.engine,
      modelUsed: result.modelUsed,
      fallbackUsed: result.fallbackUsed,
      latencyMs: result.latencyMs,
      usage: result.usage,
      analysis: {
        verdict: String(result.parsed.verdict || 'Problem Solved'),
        summary: String(result.parsed.summary || '').trim().slice(0, 1000),
        mistakesFound: Array.isArray(result.parsed.mistakesFound)
          ? result.parsed.mistakesFound.slice(0, 8).map((m) => String(m).slice(0, 400))
          : [],
        correctedStepsMarkdown: String(result.parsed.correctedStepsMarkdown || '').trim().slice(0, 6000),
        finalAnswer: String(result.parsed.finalAnswer || '').trim().slice(0, 400),
        keyFormula: String(result.parsed.keyFormula || '').trim().slice(0, 400),
      },
    });
  });

  /**
   * POST /api/ai/extract-pdf
   * PDF Mega-Slicer / Past Paper Importer: extracts structured GATE questions from an inline base64 PDF.
   */
  router.post('/extract-pdf', async (req, res) => {
    const fileDataUri = typeof req.body?.fileDataUri === 'string' ? req.body.fileDataUri.trim() : '';
    const check = validateInlinePdfDataUri(fileDataUri);
    if (!check.ok) {
      res.status(400).json({ ok: false, errorMessage: check.error || 'Invalid PDF file.' });
      return;
    }

    const rawFilename = typeof req.body?.filename === 'string' ? req.body.filename.trim() : 'gate-paper.pdf';
    const filename = rawFilename.replace(/[^a-zA-Z0-9._ -]/g, '_').slice(0, 80) || 'gate-paper.pdf';
    const rawDefaultSubj =
      typeof req.body?.defaultSubjectId === 'string' ? req.body.defaultSubjectId.trim().toLowerCase() : '';
    const defaultSubjectId: SubjectId = VALID_SUBJECT_IDS.includes(rawDefaultSubj as SubjectId)
      ? (rawDefaultSubj as SubjectId)
      : 'algo';
    const maxQuestions = Math.max(1, Math.min(25, Number(req.body?.maxQuestions) || 15));

    const result = await callSubqSavant<{
      paperSummary: string;
      questions: Array<Record<string, unknown>>;
    }>({
      reasoningEffort: 'high',
      timeoutMs: 160_000,
      messages: [
        {
          role: 'system',
          content: `You are a GATE CSE PDF question extractor. Extract structured MCQ, MSQ, and NAT questions cleanly from the attached PDF, preserving exact mathematical expressions using KaTeX ($...$ / $$...$$). Solve or extract the official answer key for each question. Allowed subjectId values: ${VALID_SUBJECT_IDS.join(', ')}.`,
        },
        {
          role: 'user',
          content: [
            {
              type: 'text',
              text: `Extract up to ${maxQuestions} complete GATE CSE questions from "${filename}". Include options (for MCQ/MSQ), verified answer keys, marks (1 or 2), subtopic, and concise step-by-step explanation.`,
            },
            {
              type: 'file',
              file: {
                filename,
                file_data: fileDataUri,
              },
            },
          ],
        },
      ],
      jsonSchema: {
        name: 'gate_pdf_extraction',
        schema: {
          type: 'object',
          properties: {
            paperSummary: { type: 'string' },
            questions: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  subjectId: { type: 'string', enum: [...VALID_SUBJECT_IDS] },
                  subtopic: { type: 'string' },
                  format: { type: 'string', enum: ['MCQ', 'MSQ', 'NAT'] },
                  marks: { type: 'number', enum: [1, 2] },
                  difficulty: { type: 'string', enum: ['Easy', 'Medium', 'Hard'] },
                  prompt: { type: 'string' },
                  codeSnippet: { type: 'string' },
                  options: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        id: { type: 'string', enum: ['A', 'B', 'C', 'D'] },
                        text: { type: 'string' },
                      },
                    },
                  },
                  correctOption: { type: 'string' },
                  correctOptions: { type: 'array', items: { type: 'string' } },
                  natAnswer: { type: 'number' },
                  natTolerance: { type: 'number' },
                  natUnit: { type: 'string' },
                  explanation: { type: 'string' },
                  wrongOptionAnalysis: { type: 'string' },
                },
              },
            },
          },
        },
      },
    });

    if (!result.ok || !result.parsed) {
      res.status(200).json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        statusCode: result.statusCode,
        errorMessage: result.errorMessage || 'Could not extract questions from this PDF right now.',
        usage: result.usage,
      });
      return;
    }

    const sanitized = sanitizeFetchedQuestions(result.parsed.questions ?? [], {
      defaultSubjectId,
      fallbackSourceUrl: 'https://gate2027.iitm.ac.in/',
      maxItems: maxQuestions,
    });

    const taggedQuestions: Question[] = sanitized.map((q, idx) => ({
      ...q,
      id: `pdf-${Date.now().toString(36)}-${idx}-${Math.random().toString(36).slice(2, 6)}`,
      year: 2027,
      sourceTag: `PDF Import · ${filename.slice(0, 36)}`,
      sourceCategory: 'EXTRA_PRACTICE',
      hasAnswerKey: true,
      isCustom: true,
    }));

    res.json({
      ok: true,
      engine: result.engine,
      modelUsed: result.modelUsed,
      fallbackUsed: result.fallbackUsed,
      latencyMs: result.latencyMs,
      usage: result.usage,
      paperSummary: String(result.parsed.paperSummary || `Extracted ${taggedQuestions.length} question(s) from ${filename}.`).slice(0, 500),
      questions: taggedQuestions,
    });
  });

  /**
   * POST /api/ai/analyze-weakness
   * Sends full Mistake Bucket, all Mock scores, and all 12-Subject Syllabus statuses
   * in ONE single SubQ Savant (reasoning_effort: "high") call to produce a 7-Day Score Recovery Plan.
   */
  router.post('/analyze-weakness', async (req, res) => {
    const mistakes = Array.isArray(req.body?.mistakes) ? req.body.mistakes.slice(0, 120) : [];
    const mocks = Array.isArray(req.body?.mocks) ? req.body.mocks.slice(0, 80) : [];
    const syllabusStats = Array.isArray(req.body?.syllabusStats) ? req.body.syllabusStats.slice(0, 12) : [];
    const daysLeft = Number.isFinite(Number(req.body?.daysLeft)) ? Number(req.body.daysLeft) : 60;

    if (mistakes.length === 0 && mocks.length === 0 && syllabusStats.length === 0) {
      res.status(400).json({
        ok: false,
        errorMessage: 'Log at least one mock test, mistake, or syllabus update before running the Deep Audit.',
      });
      return;
    }

    const digest = {
      daysLeftUntilGate2027: daysLeft,
      syllabus12Subjects: syllabusStats.map((s: Record<string, unknown>) => ({
        subjectId: String(s.subjectId || ''),
        name: String(s.name || ''),
        weight: Number(s.weight || 0),
        mastered: Number(s.mastered || 0),
        revising: Number(s.revising || 0),
        inProgress: Number(s.inProgress || 0),
        notStarted: Number(s.notStarted || 0),
        weakSubtopics: Array.isArray(s.weakSubtopics) ? s.weakSubtopics.slice(0, 8) : [],
      })),
      mocksSummary: mocks.map((m: Record<string, unknown>) => ({
        date: String(m.date || ''),
        name: String(m.name || '').slice(0, 80),
        type: String(m.type || ''),
        subjectId: String(m.subjectId || 'all'),
        score: Number(m.score || 0),
        maxScore: Number(m.maxScore || 100),
        accuracy: Number(m.accuracy || 0),
        penaltyMarks: Number(m.penaltyMarks || 0),
        wrong: Number(m.wrong || 0),
      })),
      mistakeBucket: mistakes.map((mk: Record<string, unknown>) => ({
        subjectId: String(mk.subjectId || ''),
        subtopic: String(mk.subtopic || '').slice(0, 80),
        errorTag: String(mk.errorTag || ''),
        timesWrong: Number(mk.timesWrong || 1),
        userNote: String(mk.userNote || '').slice(0, 140),
        snippet: String(mk.snippet || '').slice(0, 180),
      })),
    };

    const result = await callSubqSavant<{
      executiveSummary: string;
      projectedScoreGain: string;
      topNegativeMarkingTraps: Array<{
        title: string;
        subjectId: string;
        pattern: string;
        fixRule: string;
      }>;
      weakSubjectPriority: Array<{
        subjectId: string;
        urgency: string;
        targetMarks: string;
        focusSubtopics: string[];
      }>;
      sevenDayPlan: Array<{
        dayNumber: number;
        theme: string;
        focusSubjects: string[];
        drillPlan: string;
        revisionTarget: string;
        trapCheck: string;
      }>;
    }>({
      reasoningEffort: 'high',
      timeoutMs: 140_000,
      messages: [
        {
          role: 'system',
          content: `You are an elite IIT Madras GATE CSE mentor performing a deep diagnostic audit across a candidate's ENTIRE Mistake Bucket, Mock Test score splits, and 12-Subject Syllabus progress.
Identify the exact highest-ROI negative-marking leaks and build a concrete, realistic 7-Day Score Recovery Plan. Use KaTeX ($...$) where formulas help.`,
        },
        {
          role: 'user',
          content: `Analyze this complete GATE 2027 candidate dataset and produce a sharp 7-Day Score Recovery Plan:\n${JSON.stringify(digest)}`,
        },
      ],
      jsonSchema: {
        name: 'gate27_deep_recovery_audit',
        schema: {
          type: 'object',
          properties: {
            executiveSummary: { type: 'string' },
            projectedScoreGain: { type: 'string' },
            topNegativeMarkingTraps: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  title: { type: 'string' },
                  subjectId: { type: 'string' },
                  pattern: { type: 'string' },
                  fixRule: { type: 'string' },
                },
              },
            },
            weakSubjectPriority: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  subjectId: { type: 'string' },
                  urgency: { type: 'string', enum: ['Critical', 'High', 'Medium'] },
                  targetMarks: { type: 'string' },
                  focusSubtopics: { type: 'array', items: { type: 'string' } },
                },
              },
            },
            sevenDayPlan: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  dayNumber: { type: 'number' },
                  theme: { type: 'string' },
                  focusSubjects: { type: 'array', items: { type: 'string' } },
                  drillPlan: { type: 'string' },
                  revisionTarget: { type: 'string' },
                  trapCheck: { type: 'string' },
                },
              },
            },
          },
        },
      },
    });

    if (!result.ok || !result.parsed) {
      res.status(200).json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        statusCode: result.statusCode,
        errorMessage: result.errorMessage || 'Could not complete the Deep Audit right now.',
        usage: result.usage,
      });
      return;
    }

    res.json({
      ok: true,
      engine: result.engine,
      modelUsed: result.modelUsed,
      fallbackUsed: result.fallbackUsed,
      latencyMs: result.latencyMs,
      usage: result.usage,
      audit: result.parsed,
    });
  });

  /**
   * POST /api/ai/generate-vault-pack
   * Generates 5, 10, or 20 exam-grade Traps, Tricks & Formula Vault cards for any of the 12 subjects,
   * then runs them through parseAndCategorizeBulkJson for 100% schema consistency.
   */
  router.post('/generate-vault-pack', async (req, res) => {
    const rawSubject = typeof req.body?.subjectId === 'string' ? req.body.subjectId.trim().toLowerCase() : 'algo';
    if (!VALID_SUBJECT_IDS.includes(rawSubject as SubjectId)) {
      res.status(400).json({ ok: false, errorMessage: 'Select a valid GATE CSE 2027 subject.' });
      return;
    }
    const subjectId = rawSubject as SubjectId;
    const allowedCounts = new Set([5, 10, 20]);
    const rawCount = Number(req.body?.count);
    const count = allowedCounts.has(rawCount) ? rawCount : 5;
    const focusArea = typeof req.body?.focusArea === 'string' ? req.body.focusArea.trim().slice(0, 140) : '';
    const existingTitles: string[] = Array.isArray(req.body?.existingTitles)
      ? req.body.existingTitles.filter((x: unknown): x is string => typeof x === 'string').slice(0, 60)
      : [];

    const subj = SUBJECT_MAP[subjectId] || GATE_2027_SYLLABUS[0];
    const effort = sanitizeReasoningEffort(req.body?.reasoningEffort);

    const result = await callSubqSavant<{
      cards: Array<{
        subjectId: string;
        title: string;
        category: string;
        summary: string;
        detail: string;
        formula: string;
        codeSnippet: string;
      }>;
    }>({
      reasoningEffort: effort,
      timeoutMs: count >= 20 ? 120_000 : 75_000,
      messages: [
        {
          role: 'system',
          content:
            'You are an IIT Madras GATE CSE 2027 professor authoring dense, high-yield Formula, Exam Trap, Shortcut, and Edge Case revision cards. Use valid KaTeX ($...$) in formulas and derivations.',
        },
        {
          role: 'user',
          content: `Generate EXACTLY ${count} distinct, exam-grade revision cards for "${subj.name}" (subjectId: "${subjectId}").
Subtopics: ${subj.subtopics.map((s) => s.title).join('; ')}.${focusArea ? `\nFocus especially on: ${focusArea}` : ''}${
            existingTitles.length > 0 ? `\nDo NOT duplicate these titles:\n- ${existingTitles.slice(0, 40).join('\n- ')}` : ''
          }`,
        },
      ],
      jsonSchema: {
        name: 'gate27_vault_pack',
        schema: {
          type: 'object',
          properties: {
            cards: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  subjectId: { type: 'string', enum: [...VALID_SUBJECT_IDS] },
                  title: { type: 'string' },
                  category: { type: 'string', enum: ['Exam Trap', 'Formula', 'Shortcut', 'Edge Case'] },
                  summary: { type: 'string' },
                  detail: { type: 'string' },
                  formula: { type: 'string' },
                  codeSnippet: { type: 'string' },
                },
              },
            },
          },
        },
      },
    });

    if (!result.ok || !result.parsed || !Array.isArray(result.parsed.cards)) {
      res.status(200).json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        statusCode: result.statusCode,
        errorMessage: result.errorMessage || 'Could not generate Vault cards right now.',
        usage: result.usage,
      });
      return;
    }

    const parsedPack = parseAndCategorizeBulkJson(
      JSON.stringify({
        packName: `SubQ Savant · ${subj.shortName} (${result.parsed.cards.length} Cards)`,
        cards: result.parsed.cards,
      }),
      {
        source: 'JSON Import',
        packName: `SubQ Savant · ${subj.shortName} Pack`,
      }
    );

    if (!parsedPack.ok || !parsedPack.pack) {
      res.status(200).json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        errorMessage: parsedPack.error || 'Generated cards could not be categorized.',
        usage: result.usage,
      });
      return;
    }

    res.json({
      ok: true,
      engine: result.engine,
      modelUsed: result.modelUsed,
      fallbackUsed: result.fallbackUsed,
      latencyMs: result.latencyMs,
      usage: result.usage,
      pack: parsedPack.pack,
      stats: parsedPack.stats,
    });
  });

  /**
   * POST /api/ai/cs-explain
   * Explains CS Lab tool outputs (C Code Runner, TOC Simulator, Digital Logic, COA Cache/VM, IEEE-754, CN CIDR).
   */
  router.post('/cs-explain', async (req, res) => {
    const allowedTools = new Set(['code_runner', 'toc', 'digital_logic', 'coa', 'ieee', 'cn']);
    const tool =
      typeof req.body?.tool === 'string' && allowedTools.has(req.body.tool)
        ? req.body.tool
        : 'code_runner';
    const summary = typeof req.body?.summary === 'string' ? req.body.summary.trim().slice(0, 3500) : '';
    const codeOrInput =
      typeof req.body?.codeOrInput === 'string' ? req.body.codeOrInput.trim().slice(0, 4000) : '';
    const computedOutput =
      typeof req.body?.computedOutput === 'string' ? req.body.computedOutput.trim().slice(0, 2000) : '';

    if (summary.length < 4 && codeOrInput.length < 4) {
      res.status(400).json({ ok: false, errorMessage: 'Provide CS Lab state or code to explain.' });
      return;
    }

    const result = await callSubqSavant<{
      headline: string;
      dryRunMarkdown: string;
      complexityOrBounds: string;
      gateExamTrap: string;
      quickCheckQuestion: string;
    }>({
      reasoningEffort: sanitizeReasoningEffort(req.body?.reasoningEffort),
      messages: [
        {
          role: 'system',
          content:
            'You are an IIT Madras GATE CSE professor explaining a live CS Lab simulation output. Provide an intuitive step-by-step dry run, exact asymptotic complexity or mathematical invariants using KaTeX ($...$ / $$...$$), and highlight the classic GATE exam trap.',
        },
        {
          role: 'user',
          content: `Tool: ${tool}
Lab Summary: ${summary}
${codeOrInput ? `Input / Code / Design:\n${codeOrInput}` : ''}
${computedOutput ? `Computed Output:\n${computedOutput}` : ''}`,
        },
      ],
      jsonSchema: {
        name: 'cs_lab_explanation',
        schema: {
          type: 'object',
          properties: {
            headline: { type: 'string' },
            dryRunMarkdown: { type: 'string' },
            complexityOrBounds: { type: 'string' },
            gateExamTrap: { type: 'string' },
            quickCheckQuestion: { type: 'string' },
          },
        },
      },
    });

    if (!result.ok || !result.parsed) {
      res.status(200).json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        statusCode: result.statusCode,
        errorMessage: result.errorMessage || 'Could not explain this simulation right now.',
        usage: result.usage,
      });
      return;
    }

    res.json({
      ok: true,
      engine: result.engine,
      modelUsed: result.modelUsed,
      fallbackUsed: result.fallbackUsed,
      latencyMs: result.latencyMs,
      usage: result.usage,
      explanation: result.parsed,
    });
  });

  /**
   * POST /api/ai/gate-copilot
   * Live SSE streaming GATE CSE 2027 tutor with screen context, Short/Deep effort toggle,
   * and inline base64 screenshot solving.
   */
  router.post('/gate-copilot', async (req, res) => {
    const rawMessage = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 4000) : '';
    const rawImage = typeof req.body?.imageDataUri === 'string' ? req.body.imageDataUri.trim() : '';
    const mode = req.body?.mode === 'deep' ? 'deep' : 'short';
    const reasoningEffort = mode === 'deep' ? 'high' : 'low';

    if (!rawMessage && !rawImage) {
      res.status(400).json({ ok: false, errorMessage: 'Ask a GATE question or attach a screenshot first.' });
      return;
    }

    let validatedImageUri = '';
    if (rawImage) {
      const imgCheck = validateInlineImageDataUri(rawImage);
      if (!imgCheck.ok) {
        res.status(400).json({ ok: false, errorMessage: imgCheck.error || 'Invalid inline image attachment.' });
        return;
      }
      validatedImageUri = rawImage;
    }

    const rawContext = req.body?.context && typeof req.body.context === 'object' ? req.body.context : null;
    const contextLabel =
      typeof rawContext?.label === 'string' ? rawContext.label.trim().slice(0, 140) : '';
    const contextDetails =
      typeof rawContext?.details === 'string' ? rawContext.details.trim().slice(0, 2600) : '';

    const rawHistory = Array.isArray(req.body?.history) ? req.body.history.slice(-10) : [];
    const messages: SubqChatMessage[] = [
      { role: 'system', content: GATE_COPILOT_SYSTEM_PROMPT },
    ];

    for (const turn of rawHistory) {
      const role = turn?.role === 'assistant' ? 'assistant' : 'user';
      const text = typeof turn?.text === 'string' ? turn.text.trim().slice(0, 2000) : '';
      if (text) {
        messages.push({ role, content: text });
      }
    }

    const modeDirective =
      mode === 'deep'
        ? '[Mode: Deep Proof — provide a rigorous step-by-step derivation, verify boundary cases, and eliminate distractors clearly while keeping KaTeX clean.]'
        : '[Mode: Short — keep the answer ultra-crisp: 1-line verdict, 3–5 tight bullets with KaTeX, and a 1-line GATE Trap or Exam Shortcut.]';

    const contextBlock =
      contextLabel || contextDetails
        ? `\n[Current Study Screen Context: ${contextLabel || 'GATE CSE 2027 Workspace'}${
            contextDetails ? `\n${contextDetails}` : ''
          }]`
        : '';

    const finalUserText = `${modeDirective}${contextBlock}\n\nStudent Question:\n${
      rawMessage || 'Solve this attached GATE CSE question clearly and highlight any exam trap.'
    }`;

    const userContent: string | SubqContentPart[] = validatedImageUri
      ? [
          { type: 'text', text: finalUserText },
          { type: 'image_url', image_url: { url: validatedImageUri } },
        ]
      : finalUserText;

    messages.push({ role: 'user', content: userContent });

    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const abortController = new AbortController();
    let streamClosed = false;

    const writeSse = (payload: Record<string, unknown> | '[DONE]') => {
      if (streamClosed || res.writableEnded) return;
      if (payload === '[DONE]') {
        res.write('data: [DONE]\n\n');
      } else {
        res.write(`data: ${JSON.stringify(payload)}\n\n`);
      }
    };

    res.on('close', () => {
      if (!res.writableEnded) {
        streamClosed = true;
        abortController.abort();
      }
    });

    await streamSubqSavant({
      messages,
      reasoningEffort,
      signal: abortController.signal,
      onStatus: (status) => {
        writeSse({ type: 'status', status });
      },
      onDelta: (text) => {
        writeSse({ type: 'delta', text });
      },
      onDone: (meta) => {
        writeSse({
          type: 'done',
          engine: meta.engine,
          modelUsed: meta.modelUsed,
          latencyMs: meta.latencyMs,
          usage: meta.usage,
          fallbackUsed: meta.fallbackUsed,
        });
        writeSse('[DONE]');
        if (!res.writableEnded) res.end();
      },
      onError: (message, statusCode) => {
        writeSse({ type: 'error', message, statusCode: statusCode || 503 });
        writeSse('[DONE]');
        if (!res.writableEnded) res.end();
      },
    });

    if (!res.writableEnded) {
      res.end();
    }
  });

  return router;
}
