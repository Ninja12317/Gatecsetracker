import 'dotenv/config';
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { SUBJECT_MAP } from './src/data/syllabus.ts';
import {
  getIstDateString,
  validatePublicGateUrl,
  sanitizeFetchedQuestions,
  sanitizeFetchedTip,
  VALID_SUBJECT_IDS,
} from './src/utils/pyqServerHelpers.ts';
import {
  parseAndCategorizeBulkJson,
  resolveGithubVaultCandidateUrls,
} from './src/utils/vaultImporter.ts';
import {
  extractArshanPyqData,
  extractEmbeddedQuestionsFromJsSafe,
  extractQuestionsFromArshanMarkdown,
  normalizeArshanStructuredQuestions,
  questionHasAnswerKey,
  type ArshanPyqKeyRecord,
} from './src/utils/arshanNormalizer.ts';
import { deduplicateQuestionPool } from './src/utils/testBuilder.ts';
import type { Question, SubjectId, TipItem } from './src/types/index.ts';
import {
  callSubqSavant,
  extractImageUrlsFromHtml,
  fetchPublicImageAsDataUri,
  resolveSubqModel,
  sanitizeReasoningEffort,
  type SubqContentPart,
} from './server/services/subqClient.ts';
import { createAiRouter } from './server/routes/aiRoutes.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SUBJECT_COOLDOWN_MS = 45_000;
const GATER_CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

interface GateRRepoCacheEntry {
  sourceUrl: string;
  branch: string;
  syncedAt: string;
  fetchedAtMs: number;
  count: number;
  rawText: string;
}

let gaterRepoCache: GateRRepoCacheEntry | null = null;

interface ArshanRepoCacheEntry {
  branch: string;
  syncedAt: string;
  fetchedAtMs: number;
  playableCount: number;
  pyqKeysCount: number;
  rawText: string;
}

let arshanRepoCache: ArshanRepoCacheEntry | null = null;

interface DailyAutopilotCacheEntry {
  istDate: string;
  questions: Question[];
  dailyTrap: Omit<TipItem, 'id' | 'isCustom'> | null;
  sources: string[];
  fetchedAt: string;
}

// Server-side IST calendar-day cache for /api/daily-autopilot (at most 1 upstream call/day)
let dailyAutopilotCache: DailyAutopilotCacheEntry | null = null;
// Per-subject cooldown tracker
const subjectCooldownMap = new Map<string, number>();

function stripHtmlServer(html: string): string {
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

async function fetchWithTimeout(url: string, timeoutMs = 15_000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'gate27-war-room-sync',
        Accept: 'application/json',
      },
    });
  } finally {
    clearTimeout(timer);
  }
}

const QUESTION_SCHEMA_INSTRUCTIONS = `Return ONLY a valid JSON object matching the strict schema. Allowed subjectId values: "ga","em","dl","coa","cprog","ds","algo","toc","cd","os","dbms","cn".`;

const STRICT_QUESTION_ARRAY_SCHEMA = {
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
          sourceTag: { type: 'string' },
          sourceUrl: { type: 'string' },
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
};

async function startServer() {
  const app = express();
  // Larger body caps strictly scoped to multimodal Sketchpad image, PDF importer, and Deep Audit routes
  app.use('/api/ai/check-image', express.json({ limit: '12mb' }));
  app.use('/api/ai/gate-copilot', express.json({ limit: '10mb' }));
  app.use('/api/ai/extract-pdf', express.json({ limit: '20mb' }));
  app.use('/api/ai/analyze-weakness', express.json({ limit: '2mb' }));
  app.use(express.json({ limit: '1mb' }));

  // Mount unified SubQ Savant /api/ai/* endpoints
  app.use('/api/ai', createAiRouter());

  // Health & engine status endpoint
  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      model: resolveSubqModel(),
      primaryEngine: 'subq-savant',
      istDate: getIstDateString(),
      dailyAutopilotCached: dailyAutopilotCache?.istDate === getIstDateString(),
      gaterCachedCount: gaterRepoCache?.count ?? 0,
      arshanCachedPlayableCount: arshanRepoCache?.playableCount ?? 0,
      arshanCachedPyqKeysCount: arshanRepoCache?.pyqKeysCount ?? 0,
    });
  });

  /**
   * GET /api/sync-gater-repo
   * Server-side CORS-free proxy for khushit-shah/gater-frontend public/questions-filtered.json.
   * Resolves default branch via GitHub API with automatic fallbacks to main, master, and khushitshah.com.
   */
  app.get('/api/sync-gater-repo', async (req, res) => {
    const force = req.query.force === '1' || req.query.force === 'true';
    const now = Date.now();

    if (!force && gaterRepoCache && now - gaterRepoCache.fetchedAtMs < GATER_CACHE_TTL_MS) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.send(gaterRepoCache.rawText);
      return;
    }

    let resolvedBranch = 'main';
    try {
      const repoMetaResp = await fetchWithTimeout(
        'https://api.github.com/repos/khushit-shah/gater-frontend',
        6_000
      );
      if (repoMetaResp.ok) {
        const meta = (await repoMetaResp.json()) as { default_branch?: string };
        if (typeof meta?.default_branch === 'string' && /^[a-zA-Z0-9._-]+$/.test(meta.default_branch)) {
          resolvedBranch = meta.default_branch;
        }
      }
    } catch {
      // Fallback gracefully to main/master
    }

    const candidateUrls = Array.from(
      new Set([
        `https://raw.githubusercontent.com/khushit-shah/gater-frontend/${resolvedBranch}/public/questions-filtered.json`,
        'https://raw.githubusercontent.com/khushit-shah/gater-frontend/main/public/questions-filtered.json',
        'https://raw.githubusercontent.com/khushit-shah/gater-frontend/master/public/questions-filtered.json',
        'https://khushitshah.com/gater-frontend/questions-filtered.json',
      ])
    );

    let lastError = 'Unable to reach GitHub raw dataset.';
    for (const url of candidateUrls) {
      try {
        const resp = await fetchWithTimeout(url, 20_000);
        if (!resp.ok) {
          lastError = `HTTP ${resp.status} from ${url}`;
          continue;
        }
        const text = await resp.text();
        if (text.length < 100 || text.length > 25_000_000) {
          lastError = 'Unexpected dataset size.';
          continue;
        }
        const parsed: unknown = JSON.parse(text);
        const count = Array.isArray(parsed)
          ? parsed.length
          : parsed && typeof parsed === 'object' && Array.isArray((parsed as { questions?: unknown }).questions)
          ? ((parsed as { questions: unknown[] }).questions).length
          : parsed && typeof parsed === 'object'
          ? Object.keys(parsed).length
          : 0;

        if (count === 0) {
          lastError = 'Dataset contained 0 entries.';
          continue;
        }

        const syncedAt = new Date().toISOString();
        const envelope = JSON.stringify({
          ok: true,
          sourceUrl: url,
          branch: resolvedBranch,
          syncedAt,
          count,
          data: parsed,
        });

        gaterRepoCache = {
          sourceUrl: url,
          branch: resolvedBranch,
          syncedAt,
          fetchedAtMs: now,
          count,
          rawText: envelope,
        };

        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.send(envelope);
        return;
      } catch (err) {
        lastError = err instanceof Error ? err.message : 'Fetch failed';
      }
    }

    if (gaterRepoCache) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.send(gaterRepoCache.rawText);
      return;
    }

    res.status(200).json({
      ok: false,
      message: `Could not sync GateR dataset right now (${lastError}). Serving local cached bank.`,
    });
  });

  /**
   * GET /api/sync-arshan-repo
   * Server-side CORS-free proxy for https://github.com/arshanalikhan/gate-cse.
   * Performs dynamic tree discovery in 1 GitHub API call (main -> master -> default_branch fallback),
   * then fetches raw JSON/JS/MD files from raw.githubusercontent.com (zero API rate-limit burn).
   */
  app.get('/api/sync-arshan-repo', async (req, res) => {
    const force = req.query.force === '1' || req.query.force === 'true';
    const now = Date.now();

    if (!force && arshanRepoCache && now - arshanRepoCache.fetchedAtMs < GATER_CACHE_TTL_MS) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.send(arshanRepoCache.rawText);
      return;
    }

    const ARSHAN_OWNER = 'arshanalikhan';
    const ARSHAN_REPO = 'gate-cse';
    const candidateBranches = ['main', 'master'];

    // Discover branch & recursive file tree cleanly in a single API call
    let resolvedBranch = 'main';
    let treePaths: string[] = [];

    for (const branch of candidateBranches) {
      try {
        const treeUrl = `https://api.github.com/repos/${ARSHAN_OWNER}/${ARSHAN_REPO}/git/trees/${branch}?recursive=1`;
        const treeResp = await fetchWithTimeout(treeUrl, 10_000);
        if (!treeResp.ok) continue;
        const treeJson = (await treeResp.json()) as {
          tree?: Array<{ path?: string; type?: string; size?: number }>;
        };
        if (Array.isArray(treeJson.tree) && treeJson.tree.length > 0) {
          resolvedBranch = branch;
          treePaths = treeJson.tree
            .filter(
              (entry) =>
                entry.type === 'blob' &&
                typeof entry.path === 'string' &&
                !entry.path.includes('..') &&
                (entry.size ?? 0) < 5_000_000
            )
            .map((entry) => entry.path as string);
          break;
        }
      } catch {
        // Try next branch
      }
    }

    // Fallback: if GitHub tree API is rate-limited, query known raw paths directly on main
    const isRelevantFile = (p: string): boolean => {
      if (!/^[a-zA-Z0-9._/-]+$/.test(p) || p.includes('..')) return false;
      if (p === 'site.json') return true;
      if (/^data\/[^/]+\.json$/i.test(p)) {
        return !/weightage\.json$/i.test(p);
      }
      if (/^mock\/[^/]+\.(json|js)$/i.test(p)) return true;
      if (/^content\/.*(predicted|practice|mock|pyq|quiz|test).*\.md$/i.test(p)) return true;
      return false;
    };

    const targetPaths =
      treePaths.length > 0
        ? treePaths.filter(isRelevantFile).slice(0, 24)
        : [
            'site.json',
            'data/predicted-2027.json',
            'data/pyq.json',
            'mock/mock.js',
            'content/predicted-2027.md',
          ];

    const safeBranch = /^[a-zA-Z0-9._-]+$/.test(resolvedBranch) ? resolvedBranch : 'main';
    const rawBase = `https://raw.githubusercontent.com/${ARSHAN_OWNER}/${ARSHAN_REPO}/${safeBranch}/`;

    const filesParsed: string[] = [];
    const jsonQuestions: Question[] = [];
    const mdQuestions: Question[] = [];
    const jsQuestions: Question[] = [];
    const pyqAnswerKeys: ArshanPyqKeyRecord[] = [];
    const structuredJsonBasenames = new Set<string>();
    const pendingMdFiles: Array<{ filePath: string; text: string }> = [];
    let siteTitle = 'GATE CSE 2027';

    // Fetch discovered raw files in parallel (zero GitHub REST API rate-limit burn)
    const fetched = await Promise.allSettled(
      targetPaths.map(async (filePath) => {
        const url = `${rawBase}${filePath}`;
        const r = await fetchWithTimeout(url, 15_000);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const text = await r.text();
        if (text.length > 6_000_000) throw new Error('File exceeds 6MB safety cap');
        return { filePath, text };
      })
    );

    const getStemBasename = (p: string): string =>
      p
        .toLowerCase()
        .replace(/^.*\//, '')
        .replace(/\.(json|md|js)$/i, '');

    for (const outcome of fetched) {
      if (outcome.status !== 'fulfilled') continue;
      const { filePath, text } = outcome.value;
      const lower = filePath.toLowerCase();

      if (lower === 'site.json') {
        try {
          const site = JSON.parse(text) as { title?: string };
          if (typeof site?.title === 'string' && site.title.trim()) {
            siteTitle = site.title.trim();
          }
          filesParsed.push(filePath);
        } catch {
          // Ignore malformed site.json
        }
        continue;
      }

      if (lower.endsWith('.json')) {
        try {
          const parsed: unknown = JSON.parse(text);
          if (lower === 'data/pyq.json' || lower.endsWith('/pyq.json')) {
            const { pyqAnswerKeys: keys, playablePyqs } = extractArshanPyqData(parsed, safeBranch);
            pyqAnswerKeys.push(...keys);
            jsonQuestions.push(...playablePyqs);
            if (playablePyqs.length > 0) structuredJsonBasenames.add(getStemBasename(filePath));
          } else {
            const qs = normalizeArshanStructuredQuestions(parsed, filePath, safeBranch);
            jsonQuestions.push(...qs);
            if (qs.length > 0) structuredJsonBasenames.add(getStemBasename(filePath));
          }
          filesParsed.push(filePath);
        } catch {
          // Ignore non-question JSON files
        }
        continue;
      }

      if (lower.endsWith('.js')) {
        const extracted = extractEmbeddedQuestionsFromJsSafe(text, filePath, safeBranch);
        if (extracted.length > 0) {
          jsQuestions.push(...extracted);
        }
        filesParsed.push(filePath);
        continue;
      }

      if (lower.endsWith('.md')) {
        pendingMdFiles.push({ filePath, text });
      }
    }

    // Only parse Markdown files that do NOT already have an authoritative structured JSON source
    for (const { filePath, text } of pendingMdFiles) {
      if (structuredJsonBasenames.has(getStemBasename(filePath))) {
        continue;
      }
      const extracted = extractQuestionsFromArshanMarkdown(text, filePath, safeBranch);
      if (extracted.length > 0) {
        mdQuestions.push(...extracted);
      }
      filesParsed.push(filePath);
    }

    // Prefer structured JSON over Markdown duplicates, then strictly deduplicate by ID & normalized text hash
    const allPlayable = deduplicateQuestionPool([...jsonQuestions, ...jsQuestions, ...mdQuestions]);

    if (allPlayable.length === 0 && pyqAnswerKeys.length === 0) {
      if (arshanRepoCache) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.send(arshanRepoCache.rawText);
        return;
      }
      res.status(200).json({
        ok: false,
        message: 'Could not reach arshanalikhan/gate-cse right now. Serving cached bank.',
      });
      return;
    }

    const syncedAt = new Date().toISOString();
    const predicted2027Count = allPlayable.filter((q) => q.sourceCategory === 'PREDICTED_2027').length;
    const extraPracticeCount = allPlayable.filter((q) => q.sourceCategory === 'EXTRA_PRACTICE').length;
    const pyqPlayableCount = allPlayable.filter((q) => q.sourceCategory === 'PYQ').length;
    const withAnswersCount = allPlayable.filter((q) => questionHasAnswerKey(q)).length;

    const envelope = JSON.stringify({
      ok: true,
      repo: `${ARSHAN_OWNER}/${ARSHAN_REPO}`,
      sourceUrl: `https://github.com/${ARSHAN_OWNER}/${ARSHAN_REPO}`,
      branch: safeBranch,
      siteTitle,
      syncedAt,
      filesParsed,
      stats: {
        playableCount: allPlayable.length,
        pyqPlayableCount,
        pyqKeysCount: pyqAnswerKeys.length,
        predicted2027Count,
        extraPracticeCount,
        withAnswersCount,
      },
      questions: allPlayable,
      pyqAnswerKeys,
    });

    arshanRepoCache = {
      branch: safeBranch,
      syncedAt,
      fetchedAtMs: now,
      playableCount: allPlayable.length,
      pyqKeysCount: pyqAnswerKeys.length,
      rawText: envelope,
    };

    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(envelope);
  });

  /**
   * POST /api/sync-vault-github
   * Zero-AI-cost CORS-free GitHub bundle fetcher for Traps, Tricks & Formula Vault.
   * Strictly SSRF-allowlisted to github.com and raw.githubusercontent.com HTTPS URLs.
   */
  app.post('/api/sync-vault-github', async (req, res) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url.trim() : '';
    const customPackName =
      typeof req.body?.packName === 'string' ? req.body.packName.trim().slice(0, 100) : '';

    const resolved = resolveGithubVaultCandidateUrls(rawUrl);
    if (!resolved.ok || resolved.urls.length === 0) {
      res.status(400).json({
        ok: false,
        message: resolved.error || 'Invalid GitHub URL.',
      });
      return;
    }

    let lastError = 'No vault JSON bundle found at that GitHub location.';
    for (const candidateUrl of resolved.urls) {
      try {
        const resp = await fetchWithTimeout(candidateUrl, 12_000);
        if (!resp.ok) {
          lastError = `HTTP ${resp.status} at ${candidateUrl}`;
          continue;
        }
        const rawText = await resp.text();
        if (rawText.length < 10 || rawText.length > 2_500_000) {
          lastError = 'File size out of allowed bounds (max 2.5 MB).';
          continue;
        }
        const parsed = parseAndCategorizeBulkJson(rawText, {
          packName: customPackName || `GitHub: ${resolved.displayLabel}`,
          source: 'GitHub Sync',
          sourceUrl: candidateUrl,
          maxCards: 500,
        });
        if (!parsed.ok || !parsed.pack) {
          lastError = parsed.error || 'File did not contain valid vault cards.';
          continue;
        }
        res.json({
          ok: true,
          resolvedUrl: candidateUrl,
          pack: parsed.pack,
          stats: parsed.stats,
          message: `Synced ${parsed.pack.cardCount} card(s) from ${resolved.displayLabel}.`,
        });
        return;
      } catch (err) {
        lastError = err instanceof Error ? err.message : 'GitHub fetch failed.';
      }
    }

    res.status(200).json({
      ok: false,
      message: `Could not sync GitHub bundle (${lastError}). Tip: link directly to a raw .json file or add gate27-vault.json / vault.json to your repo root.`,
    });
  });

  /**
   * POST /api/verify-single-pyq
   * On-Demand verification for a single GATE PYQ routed through SubQ Savant (automatic Gemini fallback).
   */
  app.post('/api/verify-single-pyq', async (req, res) => {
    const rawPrompt = typeof req.body?.prompt === 'string' ? req.body.prompt : '';
    const rawBodyHtml = typeof req.body?.bodyHtml === 'string' ? req.body.bodyHtml : '';
    const title = typeof req.body?.title === 'string' ? req.body.title.slice(0, 200) : 'GATE CSE PYQ';
    const formatRaw = typeof req.body?.format === 'string' ? req.body.format.toUpperCase() : 'MCQ';
    const format: 'MCQ' | 'MSQ' | 'NAT' =
      formatRaw === 'MSQ' || formatRaw === 'NAT' ? formatRaw : 'MCQ';
    const sourceUrl = typeof req.body?.sourceUrl === 'string' ? req.body.sourceUrl.slice(0, 400) : '';
    const rawOptions = Array.isArray(req.body?.options) ? req.body.options.slice(0, 6) : [];
    const effort = sanitizeReasoningEffort(req.body?.reasoningEffort);

    const questionText = (rawBodyHtml ? stripHtmlServer(rawBodyHtml) : rawPrompt).slice(0, 6000);
    if (questionText.length < 6) {
      res.status(400).json({ ok: false, message: 'Question statement is too short to verify.' });
      return;
    }

    const optionsBlock =
      format !== 'NAT' && rawOptions.length > 0
        ? `\nOptions:\n${rawOptions
            .map((o: { id?: string; text?: string }) => `${String(o?.id ?? '')}. ${stripHtmlServer(String(o?.text ?? '')).slice(0, 500)}`)
            .join('\n')}`
        : '';

    const imgUrls = extractImageUrlsFromHtml(rawBodyHtml, 2);
    const inlineImages: string[] = [];
    for (const url of imgUrls) {
      const dataUri = await fetchPublicImageAsDataUri(url);
      if (dataUri) inlineImages.push(dataUri);
    }

    const promptText = `You are a senior IIT Madras GATE CSE professor verifying an official GATE Computer Science Previous Year Question.
Solve the question rigorously from first principles and provide the exact official answer key. Use valid KaTeX ($...$ / $$...$$) in explanation.

Title: ${title}
Format: ${format}
Reference URL: ${sourceUrl || 'N/A'}
Question:
${questionText}${optionsBlock}`;

    const userContent: string | SubqContentPart[] =
      inlineImages.length > 0
        ? [
            { type: 'text', text: promptText },
            ...inlineImages.map((url) => ({ type: 'image_url' as const, image_url: { url } })),
          ]
        : promptText;

    const result = await callSubqSavant<{
      format: string;
      correctOption: string;
      correctOptions: string[];
      natAnswer: number;
      natTolerance: number;
      explanation: string;
      wrongOptionAnalysis: string;
    }>({
      reasoningEffort: effort,
      messages: [
        { role: 'system', content: 'You are a rigorous IIT Madras GATE CSE professor verifying official answer keys.' },
        { role: 'user', content: userContent },
      ],
      jsonSchema: {
        name: 'verify_single_pyq',
        schema: {
          type: 'object',
          properties: {
            format: { type: 'string', enum: ['MCQ', 'MSQ', 'NAT'] },
            correctOption: { type: 'string' },
            correctOptions: { type: 'array', items: { type: 'string' } },
            natAnswer: { type: 'number' },
            natTolerance: { type: 'number' },
            explanation: { type: 'string' },
            wrongOptionAnalysis: { type: 'string' },
          },
        },
      },
    });

    if (!result.ok || !result.parsed) {
      res.status(200).json({
        ok: false,
        quotaExceeded: result.statusCode === 429 || result.statusCode === 402,
        engine: result.engine,
        modelUsed: result.modelUsed,
        usage: result.usage,
        message: result.errorMessage || 'Could not verify this question automatically right now — try again or enter the key below.',
      });
      return;
    }

    const parsed = result.parsed;
    const outFormat: 'MCQ' | 'MSQ' | 'NAT' =
      parsed.format === 'MSQ' || parsed.format === 'NAT' || parsed.format === 'MCQ'
        ? parsed.format
        : format;

    const cleanMcq =
      outFormat === 'MCQ' && typeof parsed.correctOption === 'string'
        ? parsed.correctOption.trim().toUpperCase().replace(/[^A-E]/g, '').slice(0, 1)
        : '';

    const cleanMsq =
      outFormat === 'MSQ' && Array.isArray(parsed.correctOptions)
        ? Array.from(
            new Set(
              parsed.correctOptions
                .map((x) => String(x).trim().toUpperCase().replace(/[^A-E]/g, '').slice(0, 1))
                .filter((x) => /^[A-E]$/.test(x))
            )
          ).sort()
        : [];

    const cleanNat =
      outFormat === 'NAT' && typeof parsed.natAnswer === 'number' && Number.isFinite(parsed.natAnswer)
        ? parsed.natAnswer
        : 0;

    const validKey =
      (outFormat === 'MCQ' && cleanMcq.length === 1) ||
      (outFormat === 'MSQ' && cleanMsq.length > 0) ||
      (outFormat === 'NAT' && Number.isFinite(cleanNat));

    if (!validKey) {
      res.status(200).json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        usage: result.usage,
        message: 'Could not extract a valid answer key — enter the key manually below.',
      });
      return;
    }

    res.json({
      ok: true,
      engine: result.engine,
      modelUsed: result.modelUsed,
      fallbackUsed: result.fallbackUsed,
      usage: result.usage,
      verified: {
        format: outFormat,
        correctOption: cleanMcq,
        correctOptions: cleanMsq,
        natAnswer: cleanNat,
        natTolerance:
          outFormat === 'NAT' && typeof parsed.natTolerance === 'number' && Number.isFinite(parsed.natTolerance)
            ? Math.max(0, Math.min(100, parsed.natTolerance))
            : 0.01,
        explanation:
          typeof parsed.explanation === 'string' && parsed.explanation.trim().length > 0
            ? parsed.explanation.trim().slice(0, 4800)
            : 'Verified from first principles.',
        wrongOptionAnalysis:
          typeof parsed.wrongOptionAnalysis === 'string'
            ? parsed.wrongOptionAnalysis.trim().slice(0, 2800)
            : '',
      },
    });
  });

  /**
   * POST /api/daily-autopilot
   * Runs at most ONCE per calendar day (IST). Routed through SubQ Savant.
   */
  app.post('/api/daily-autopilot', async (req, res) => {
    const istDate = getIstDateString();
    const existingFingerprints = new Set<string>(
      Array.isArray(req.body?.existingFingerprints)
        ? req.body.existingFingerprints.filter((x: unknown): x is string => typeof x === 'string').slice(0, 500)
        : []
    );

    if (dailyAutopilotCache && dailyAutopilotCache.istDate === istDate) {
      const unseen = dailyAutopilotCache.questions.filter(
        (q) => !q.fingerprint || !existingFingerprints.has(q.fingerprint)
      );
      res.json({
        ok: true,
        istDate,
        cached: true,
        questions: unseen,
        dailyTrap: dailyAutopilotCache.dailyTrap,
        sources: dailyAutopilotCache.sources,
      });
      return;
    }

    const result = await callSubqSavant<{
      questions: Array<Record<string, unknown>>;
      dailyTrap: Record<string, unknown>;
    }>({
      reasoningEffort: 'high',
      timeoutMs: 120_000,
      messages: [
        {
          role: 'system',
          content:
            'You are an IIT Madras GATE CSE 2027 professor preparing a daily 6-question practice digest and 1 high-yield Daily Exam Trap card.',
        },
        {
          role: 'user',
          content: `Create 6 high-rigor GATE CSE questions across diverse subjects (os, dbms, coa, algo, toc, cn, em, cprog, ds) with a mix of MCQ, MSQ, and NAT formats, PLUS 1 Daily Exam Trap card. Every question must have a verified answer key and rigorous KaTeX proof. ${QUESTION_SCHEMA_INSTRUCTIONS}`,
        },
      ],
      jsonSchema: {
        name: 'daily_autopilot_bundle',
        schema: {
          type: 'object',
          properties: {
            questions: STRICT_QUESTION_ARRAY_SCHEMA.properties.questions,
            dailyTrap: {
              type: 'object',
              properties: {
                subjectId: { type: 'string', enum: [...VALID_SUBJECT_IDS] },
                title: { type: 'string' },
                category: { type: 'string', enum: ['Exam Trap', 'Formula', 'Shortcut', 'Edge Case'] },
                summary: { type: 'string' },
                detail: { type: 'string' },
                formula: { type: 'string' },
                sourceUrl: { type: 'string' },
              },
            },
          },
        },
      },
    });

    if (!result.ok || !result.parsed) {
      res.status(200).json({
        ok: false,
        quotaExceeded: result.statusCode === 429 || result.statusCode === 402,
        engine: result.engine,
        modelUsed: result.modelUsed,
        usage: result.usage,
        message: result.errorMessage || 'Could not run daily autopilot right now · Using cached DB',
      });
      return;
    }

    const fallbackUrl = 'https://gateoverflow.in/';
    const questions = sanitizeFetchedQuestions(result.parsed.questions ?? [], {
      fallbackSourceUrl: fallbackUrl,
      existingFingerprints,
      maxItems: 8,
    });
    const dailyTrap = sanitizeFetchedTip(result.parsed.dailyTrap, fallbackUrl);
    const sources = [fallbackUrl];

    if (questions.length > 0 || dailyTrap) {
      dailyAutopilotCache = {
        istDate,
        questions,
        dailyTrap,
        sources,
        fetchedAt: new Date().toISOString(),
      };
    }

    res.json({
      ok: true,
      istDate,
      cached: false,
      engine: result.engine,
      modelUsed: result.modelUsed,
      usage: result.usage,
      questions,
      dailyTrap,
      sources,
    });
  });

  /**
   * POST /api/fetch-subject-pyqs
   * Generates/retrieves 5 unseen subject GATE CSE questions via SubQ Savant.
   */
  app.post('/api/fetch-subject-pyqs', async (req, res) => {
    const rawSubject = typeof req.body?.subjectId === 'string' ? req.body.subjectId.trim().toLowerCase() : '';
    if (!VALID_SUBJECT_IDS.includes(rawSubject as SubjectId)) {
      res.status(400).json({ ok: false, message: 'Invalid GATE CSE subjectId.' });
      return;
    }
    const subjectId = rawSubject as SubjectId;

    const now = Date.now();
    const lastRun = subjectCooldownMap.get(subjectId) ?? 0;
    const elapsed = now - lastRun;
    if (elapsed < SUBJECT_COOLDOWN_MS) {
      const waitSecs = Math.ceil((SUBJECT_COOLDOWN_MS - elapsed) / 1000);
      res.status(429).json({
        ok: false,
        cooldown: true,
        retryAfterSeconds: waitSecs,
        message: `Cooldown active for ${SUBJECT_MAP[subjectId].shortName}. Try again in ${waitSecs}s.`,
      });
      return;
    }

    const existingFingerprints = new Set<string>(
      Array.isArray(req.body?.existingFingerprints)
        ? req.body.existingFingerprints.filter((x: unknown): x is string => typeof x === 'string').slice(0, 600)
        : []
    );

    subjectCooldownMap.set(subjectId, now);
    const subj = SUBJECT_MAP[subjectId];

    const result = await callSubqSavant<{ questions: Array<Record<string, unknown>> }>({
      reasoningEffort: 'high',
      timeoutMs: 120_000,
      messages: [
        {
          role: 'system',
          content: 'You are an IIT Madras GATE CSE professor authoring rigorous subject-specific GATE questions.',
        },
        {
          role: 'user',
          content: `Create 5 distinct, exam-grade GATE CSE questions specifically for "${subj.name}" (subjectId: "${subj.id}").
Cover topics from: ${subj.subtopics.map((s) => s.title).join('; ')}.
Include a realistic mix of MCQ, MSQ, and NAT formats with exact verified answer keys and step-by-step KaTeX proofs.
${QUESTION_SCHEMA_INSTRUCTIONS}`,
        },
      ],
      jsonSchema: {
        name: 'subject_pyq_batch',
        schema: STRICT_QUESTION_ARRAY_SCHEMA,
      },
    });

    if (!result.ok || !result.parsed) {
      res.status(200).json({
        ok: false,
        quotaExceeded: result.statusCode === 429 || result.statusCode === 402,
        engine: result.engine,
        modelUsed: result.modelUsed,
        usage: result.usage,
        message: result.errorMessage || 'Could not fetch subject questions right now · Using cached DB',
      });
      return;
    }

    const questions = sanitizeFetchedQuestions(result.parsed.questions ?? [], {
      defaultSubjectId: subjectId,
      fallbackSourceUrl: 'https://gateoverflow.in/',
      existingFingerprints,
      maxItems: 5,
    });

    res.json({
      ok: true,
      subjectId,
      engine: result.engine,
      modelUsed: result.modelUsed,
      usage: result.usage,
      questions,
      sources: ['https://gateoverflow.in/'],
      cooldownSeconds: Math.round(SUBJECT_COOLDOWN_MS / 1000),
    });
  });

  /**
   * POST /api/ingest-url
   * One-Click Public URL Importer routed through SubQ Savant.
   * Strictly SSRF-validated against public gateoverflow.in / goclasses.in / gate.iitm.ac.in / nptel.ac.in.
   */
  app.post('/api/ingest-url', async (req, res) => {
    const rawUrl = typeof req.body?.url === 'string' ? req.body.url : '';
    const validation = validatePublicGateUrl(rawUrl);
    if (!validation.valid || !validation.normalizedUrl) {
      res.status(400).json({
        ok: false,
        message: validation.error ?? 'Invalid public GATE URL.',
      });
      return;
    }

    const existingFingerprints = new Set<string>(
      Array.isArray(req.body?.existingFingerprints)
        ? req.body.existingFingerprints.filter((x: unknown): x is string => typeof x === 'string').slice(0, 600)
        : []
    );

    const targetUrl = validation.normalizedUrl;

    let pageText = '';
    try {
      const resp = await fetchWithTimeout(targetUrl, 12_000);
      if (resp.ok) {
        const html = await resp.text();
        pageText = stripHtmlServer(html).slice(0, 14_000);
      }
    } catch {
      // Allow graceful handling below if page fetch fails
    }

    if (pageText.length < 40) {
      res.status(200).json({
        ok: false,
        message: 'Could not read public content from that URL. Verify the page is publicly accessible without login.',
      });
      return;
    }

    const result = await callSubqSavant<{ questions: Array<Record<string, unknown>> }>({
      reasoningEffort: 'high',
      timeoutMs: 120_000,
      messages: [
        {
          role: 'system',
          content: 'You are a GATE CSE parser extracting structured MCQ/MSQ/NAT questions and proofs from a public study page.',
        },
        {
          role: 'user',
          content: `Extract up to 8 structured GATE CSE questions from this public page (${targetUrl}), preserving verified answer keys and rigorous KaTeX proofs. Set sourceUrl to "${targetUrl}".\n\nPAGE TEXT:\n${pageText}`,
        },
      ],
      jsonSchema: {
        name: 'ingest_url_questions',
        schema: STRICT_QUESTION_ARRAY_SCHEMA,
      },
    });

    if (!result.ok || !result.parsed) {
      res.status(200).json({
        ok: false,
        quotaExceeded: result.statusCode === 429 || result.statusCode === 402,
        engine: result.engine,
        modelUsed: result.modelUsed,
        usage: result.usage,
        message: result.errorMessage || 'Unable to parse that public URL right now.',
      });
      return;
    }

    const questions = sanitizeFetchedQuestions(result.parsed.questions ?? [], {
      fallbackSourceUrl: targetUrl,
      existingFingerprints,
      maxItems: 8,
    });

    if (questions.length === 0) {
      res.json({
        ok: false,
        engine: result.engine,
        modelUsed: result.modelUsed,
        usage: result.usage,
        message: 'No new structured GATE questions could be extracted from that URL (or they are already in your bank).',
      });
      return;
    }

    res.json({
      ok: true,
      engine: result.engine,
      modelUsed: result.modelUsed,
      usage: result.usage,
      sourceUrl: targetUrl,
      questions,
    });
  });

  /**
   * POST /api/parse-mock-result
   * Universal Mock Test Result Parser routed through SubQ Savant.
   */
  app.post('/api/parse-mock-result', async (req, res) => {
    const rawText = typeof req.body?.rawText === 'string' ? req.body.rawText.trim() : '';
    if (rawText.length < 10) {
      res.status(400).json({
        ok: false,
        message: 'Paste at least 10 characters of a mock test summary to parse.',
      });
      return;
    }
    if (rawText.length > 8000) {
      res.status(400).json({
        ok: false,
        message: 'Pasted summary is too long (maximum 8,000 characters).',
      });
      return;
    }

    const cleanedText = stripHtmlServer(rawText).slice(0, 6000);
    const nullableNum = { anyOf: [{ type: 'number' }, { type: 'null' }] };

    const result = await callSubqSavant<Record<string, unknown>>({
      reasoningEffort: 'low',
      messages: [
        {
          role: 'system',
          content:
            'You are a strict JSON parser for GATE CSE mock test summaries (GO Classes, Made Easy, ACE Academy, GateOverflow, Testbook, Zeal). Extract structured fields accurately.',
        },
        {
          role: 'user',
          content: `Extract structured fields from this raw pasted exam summary. Use null for fields not present.
Mapping rules:
- Discrete Math / Linear Algebra / Calculus / Probability -> subjectId "em"
- C Programming / Pointers / Recursion -> subjectId "cprog"
- Data Structures / Trees / Graphs / Heaps / Hashing -> subjectId "ds"
- Full-Length Mock / AIMT / Grand Test -> type "Full-Length Mock", subjectId "all"
- Topic Wise Test / Mini Test -> type "Topic-Wise Test"
- Subject Wise Test -> type "Subject Test"
- Parenthesized "(a + b)" splits in GO Classes summaries always represent (1-Mark + 2-Mark).

RAW EXAM SUMMARY:
"""
${cleanedText}
"""`,
        },
      ],
      jsonSchema: {
        name: 'parse_mock_summary',
        schema: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            source: { type: 'string' },
            subjectId: { type: 'string', enum: ['all', ...VALID_SUBJECT_IDS] },
            type: { type: 'string', enum: ['Full-Length Mock', 'Subject Test', 'Topic-Wise Test'] },
            score: { type: 'number' },
            maxScore: { type: 'number' },
            percentage: nullableNum,
            accuracy: nullableNum,
            totalQuestions: nullableNum,
            attempted: nullableNum,
            correct: nullableNum,
            wrong: nullableNum,
            unattempted: nullableNum,
            q1Attempted: nullableNum,
            q2Attempted: nullableNum,
            q1Correct: nullableNum,
            q2Correct: nullableNum,
            q1Wrong: nullableNum,
            q2Wrong: nullableNum,
            q1Total: nullableNum,
            q2Total: nullableNum,
            positiveMarks: nullableNum,
            penaltyMarks: nullableNum,
            q1PositiveMarks: nullableNum,
            q2PositiveMarks: nullableNum,
            q1PenaltyMarks: nullableNum,
            q2PenaltyMarks: nullableNum,
            durationMinutes: nullableNum,
            timeTakenMinutes: nullableNum,
            rank: nullableNum,
            totalCandidates: nullableNum,
            percentile: nullableNum,
          },
        },
      },
    });

    if (!result.ok || !result.parsed) {
      res.status(200).json({
        ok: false,
        quotaExceeded: result.statusCode === 429 || result.statusCode === 402,
        engine: result.engine,
        modelUsed: result.modelUsed,
        usage: result.usage,
        message: result.errorMessage || 'Could not structure this summary automatically — edit fields below.',
      });
      return;
    }

    const parsed = result.parsed;
    const clampOptNum = (v: unknown, min: number, max: number, roundInt = false): number | undefined => {
      if (v === null || v === undefined || v === '') return undefined;
      const n = Number(v);
      if (!Number.isFinite(n)) return undefined;
      const clamped = Math.max(min, Math.min(max, n));
      return roundInt ? Math.round(clamped) : Math.round(clamped * 100) / 100;
    };

    const validTypes = new Set(['Full-Length Mock', 'Subject Test', 'Topic-Wise Test']);
    const validMockSubjects = new Set<string>(['all', ...VALID_SUBJECT_IDS]);
    const rawType =
      typeof parsed.type === 'string' && validTypes.has(parsed.type)
        ? (parsed.type as 'Full-Length Mock' | 'Subject Test' | 'Topic-Wise Test')
        : 'Subject Test';
    const rawSubjectId =
      typeof parsed.subjectId === 'string' && validMockSubjects.has(parsed.subjectId.toLowerCase())
        ? parsed.subjectId.toLowerCase()
        : 'all';

    const maxScore = clampOptNum(parsed.maxScore, 1, 300) ?? 100;
    const score = clampOptNum(parsed.score, -100, 300) ?? 0;
    const normalizedScore = Math.max(-100, Math.min(100, Math.round((score / maxScore) * 10000) / 100));
    const percentage = clampOptNum(parsed.percentage, -100, 100) ?? normalizedScore;

    const correct = clampOptNum(parsed.correct, 0, 300, true);
    const wrong = clampOptNum(parsed.wrong, 0, 300, true);
    const attempted =
      clampOptNum(parsed.attempted, 0, 300, true) ??
      (correct !== undefined && wrong !== undefined ? correct + wrong : undefined);
    const totalQuestions = clampOptNum(parsed.totalQuestions, 0, 300, true);
    const unattempted =
      clampOptNum(parsed.unattempted, 0, 300, true) ??
      (totalQuestions !== undefined && attempted !== undefined ? Math.max(0, totalQuestions - attempted) : 0);

    let accuracy = clampOptNum(parsed.accuracy, 0, 100, true);
    if (accuracy === undefined) {
      if (correct !== undefined && attempted !== undefined && attempted > 0) {
        accuracy = Math.max(0, Math.min(100, Math.round((correct / attempted) * 100)));
      } else {
        accuracy = Math.max(0, Math.min(100, Math.round(Math.max(0, normalizedScore))));
      }
    }

    const nameStr =
      typeof parsed.name === 'string' && parsed.name.trim().length >= 3
        ? parsed.name.trim().slice(0, 160)
        : `${typeof parsed.source === 'string' && parsed.source.trim() ? parsed.source.trim() : 'GATE'} · ${rawType}`;
    const sourceStr =
      typeof parsed.source === 'string' && parsed.source.trim().length >= 1
        ? parsed.source.trim().slice(0, 120)
        : 'GATE Test Series';

    const draft = {
      name: nameStr,
      source: sourceStr,
      subjectId: rawType === 'Full-Length Mock' ? 'all' : rawSubjectId,
      type: rawType,
      score,
      maxScore,
      normalizedScore,
      percentage,
      accuracy,
      totalQuestions,
      attempted,
      correct,
      wrong,
      unattempted,
      q1Attempted: clampOptNum(parsed.q1Attempted, 0, 200, true),
      q2Attempted: clampOptNum(parsed.q2Attempted, 0, 200, true),
      q1Correct: clampOptNum(parsed.q1Correct, 0, 200, true),
      q2Correct: clampOptNum(parsed.q2Correct, 0, 200, true),
      q1Wrong: clampOptNum(parsed.q1Wrong, 0, 200, true),
      q2Wrong: clampOptNum(parsed.q2Wrong, 0, 200, true),
      q1Total: clampOptNum(parsed.q1Total, 0, 200, true),
      q2Total: clampOptNum(parsed.q2Total, 0, 200, true),
      positiveMarks: clampOptNum(parsed.positiveMarks, 0, 300),
      penaltyMarks: clampOptNum(
        parsed.penaltyMarks !== null && parsed.penaltyMarks !== undefined
          ? Math.abs(Number(parsed.penaltyMarks))
          : undefined,
        0,
        150
      ),
      q1PositiveMarks: clampOptNum(parsed.q1PositiveMarks, 0, 200),
      q2PositiveMarks: clampOptNum(parsed.q2PositiveMarks, 0, 300),
      q1PenaltyMarks: clampOptNum(
        parsed.q1PenaltyMarks !== null && parsed.q1PenaltyMarks !== undefined
          ? Math.abs(Number(parsed.q1PenaltyMarks))
          : undefined,
        0,
        150
      ),
      q2PenaltyMarks: clampOptNum(
        parsed.q2PenaltyMarks !== null && parsed.q2PenaltyMarks !== undefined
          ? Math.abs(Number(parsed.q2PenaltyMarks))
          : undefined,
        0,
        150
      ),
      durationMinutes: clampOptNum(parsed.durationMinutes, 0, 600),
      timeTakenMinutes: clampOptNum(parsed.timeTakenMinutes, 0, 600),
      rank: clampOptNum(parsed.rank, 1, 500000, true),
      totalCandidates: clampOptNum(parsed.totalCandidates, 1, 500000, true),
      percentile: clampOptNum(parsed.percentile, 0, 100),
      parseSource: 'ai_free_tier' as const,
    };

    res.json({
      ok: true,
      engine: result.engine,
      model: result.modelUsed,
      usage: result.usage,
      draft,
    });
  });

  /**
   * POST /api/generate-daily-traps
   * Generates exam-grade GATE CSE traps & shortcuts routed through SubQ Savant.
   */
  app.post('/api/generate-daily-traps', async (req, res) => {
    const istDate = getIstDateString();
    const rawCount = Number(req.body?.count);
    const count = Number.isFinite(rawCount) ? Math.max(1, Math.min(20, Math.round(rawCount))) : 5;
    const modeRaw = typeof req.body?.mode === 'string' ? req.body.mode : 'daily';
    const mode: 'ai_daily' | 'ai_subject' | 'mistake_mined' =
      modeRaw === 'mistakes' || modeRaw === 'mistake_mined'
        ? 'mistake_mined'
        : modeRaw === 'subject' || modeRaw === 'ai_subject'
        ? 'ai_subject'
        : 'ai_daily';

    const requestedSubjects: SubjectId[] = Array.isArray(req.body?.subjects)
      ? req.body.subjects
          .map((s: unknown) => String(s).trim().toLowerCase())
          .filter((s: string): s is SubjectId => VALID_SUBJECT_IDS.includes(s as SubjectId))
          .slice(0, 12)
      : [];

    const weakTopics: string[] = Array.isArray(req.body?.weakTopicsFromMistakeBucket)
      ? req.body.weakTopicsFromMistakeBucket
          .filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x: string) => x.trim().slice(0, 100))
          .slice(0, 15)
      : [];

    const existingTitlesRaw: string[] = Array.isArray(req.body?.existingTitles)
      ? req.body.existingTitles
          .filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
          .map((x: string) => x.trim().slice(0, 160))
          .slice(0, 120)
      : [];
    const existingTitleSet = new Set(existingTitlesRaw.map((t) => t.toLowerCase()));

    const mistakeSamples: Array<{
      questionId?: string;
      subjectId?: string;
      subtopic?: string;
      errorTag?: string;
      promptSnippet?: string;
      userNote?: string;
    }> = Array.isArray(req.body?.mistakeSamples) ? req.body.mistakeSamples.slice(0, 6) : [];

    const subjectContext =
      requestedSubjects.length > 0
        ? requestedSubjects.map((id) => `${SUBJECT_MAP[id]?.name ?? id} (subjectId: "${id}")`).join(', ')
        : 'All 12 GATE CSE 2027 subjects';

    const avoidList =
      existingTitlesRaw.length > 0
        ? `\nDO NOT repeat or closely paraphrase any of these already-saved titles:\n- ${existingTitlesRaw.slice(0, 45).join('\n- ')}`
        : '';

    const mistakeBlock =
      mode === 'mistake_mined' && mistakeSamples.length > 0
        ? `\nMINE CONCISE PERSONAL TRAP CARDS DIRECTLY FROM THESE ACTUAL WRONG PYQs:\n${mistakeSamples
            .map(
              (m, idx) =>
                `${idx + 1}. [subjectId=${m.subjectId ?? 'algo'}, questionId=${m.questionId ?? ''}, errorTag=${m.errorTag ?? 'Conceptual Gap'}, subtopic=${m.subtopic ?? ''}] ${stripHtmlServer(String(m.promptSnippet ?? '')).slice(0, 320)}${m.userNote ? ` | Student note: ${m.userNote.slice(0, 160)}` : ''}`
            )
            .join('\n')}`
        : weakTopics.length > 0
        ? `\nPrioritize conceptual traps from these weak topics & mistake tags: ${weakTopics.join(', ')}.`
        : '';

    const result = await callSubqSavant<{
      traps: Array<{
        subjectId: string;
        title: string;
        category: string;
        summary: string;
        detail: string;
        formula: string;
        sourceQuestionId: string;
      }>;
    }>({
      reasoningEffort: sanitizeReasoningEffort(req.body?.reasoningEffort),
      messages: [
        {
          role: 'system',
          content:
            'You are a senior IIT Madras GATE CSE 2027 professor writing ultra-sharp exam traps, formulas, edge cases, and solving shortcuts using KaTeX.',
        },
        {
          role: 'user',
          content: `Generate EXACTLY ${count} distinct, high-rigor GATE CSE cards for: ${subjectContext}.${mistakeBlock}${avoidList}`,
        },
      ],
      jsonSchema: {
        name: 'daily_traps_pack',
        schema: {
          type: 'object',
          properties: {
            traps: {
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
                  sourceQuestionId: { type: 'string' },
                },
              },
            },
          },
        },
      },
    });

    if (!result.ok || !result.parsed || !Array.isArray(result.parsed.traps)) {
      res.status(200).json({
        ok: false,
        quotaExceeded: result.statusCode === 429 || result.statusCode === 402,
        istDate,
        engine: result.engine,
        modelUsed: result.modelUsed,
        usage: result.usage,
        message: result.errorMessage || 'Showing cached vault cards right now.',
      });
      return;
    }

    const validCategories = new Set(['Exam Trap', 'Formula', 'Shortcut', 'Edge Case']);
    const cleaned: Array<{
      subjectId: SubjectId;
      title: string;
      category: 'Exam Trap' | 'Formula' | 'Shortcut' | 'Edge Case';
      summary: string;
      detail: string;
      formula: string;
      trapSource: 'ai_daily' | 'ai_subject' | 'mistake_mined';
      generatedDateIst: string;
      sourceQuestionId?: string;
    }> = [];

    for (const obj of result.parsed.traps) {
      if (cleaned.length >= count) break;
      const rawSubj = typeof obj.subjectId === 'string' ? obj.subjectId.trim().toLowerCase() : '';
      const subjectId: SubjectId = VALID_SUBJECT_IDS.includes(rawSubj as SubjectId)
        ? (rawSubj as SubjectId)
        : requestedSubjects[0] ?? 'algo';
      const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 160) : '';
      const detail = typeof obj.detail === 'string' ? obj.detail.trim().slice(0, 2800) : '';
      if (title.length < 4 || detail.length < 10) continue;
      if (existingTitleSet.has(title.toLowerCase())) continue;
      existingTitleSet.add(title.toLowerCase());

      const rawCat = typeof obj.category === 'string' ? obj.category.trim() : 'Exam Trap';
      const category = (validCategories.has(rawCat) ? rawCat : 'Exam Trap') as
        | 'Exam Trap'
        | 'Formula'
        | 'Shortcut'
        | 'Edge Case';
      const summary =
        typeof obj.summary === 'string' && obj.summary.trim().length > 0
          ? obj.summary.trim().slice(0, 380)
          : detail.slice(0, 180);
      const formula = typeof obj.formula === 'string' ? obj.formula.trim().slice(0, 380) : '';
      const sourceQuestionId =
        typeof obj.sourceQuestionId === 'string' && obj.sourceQuestionId.trim().length > 0
          ? obj.sourceQuestionId.trim().slice(0, 120)
          : undefined;

      cleaned.push({
        subjectId,
        title,
        category,
        summary,
        detail,
        formula,
        trapSource: mode,
        generatedDateIst: istDate,
        ...(sourceQuestionId ? { sourceQuestionId } : {}),
      });
    }

    res.json({
      ok: cleaned.length > 0,
      istDate,
      engine: result.engine,
      modelUsed: result.modelUsed,
      usage: result.usage,
      traps: cleaned,
      ...(cleaned.length === 0 ? { message: 'All generated cards were already in your vault.' } : {}),
    });
  });

  /**
   * POST /api/visualize-code
   * Deep Trace & Flowchart Mode routed through SubQ Savant.
   */
  app.post('/api/visualize-code', async (req, res) => {
    const rawCode = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
    const language =
      typeof req.body?.language === 'string' && ['c', 'pseudocode', 'python'].includes(req.body.language)
        ? req.body.language
        : 'c';

    if (rawCode.length < 5 || rawCode.length > 6000) {
      res.status(400).json({
        ok: false,
        engine: 'ai',
        error: 'Provide between 5 and 6,000 characters of code to trace.',
      });
      return;
    }

    const numberedCode = rawCode
      .split('\n')
      .map((line: string, i: number) => `${i + 1}: ${line}`)
      .join('\n');

    const result = await callSubqSavant<{
      stdout: string;
      flowchart: {
        mode: string;
        nodes: Array<Record<string, unknown>>;
        edges: Array<Record<string, unknown>>;
      };
      frames: Array<Record<string, unknown>>;
    }>({
      reasoningEffort: sanitizeReasoningEffort(req.body?.reasoningEffort),
      timeoutMs: 90_000,
      messages: [
        {
          role: 'system',
          content:
            'You are a strict GATE CSE compiler & dry-run execution tracer. Trace C/pseudocode/Python with exact semantics (static variables, integer division, pointer dereferences, recursion stack, exact stdout).',
        },
        {
          role: 'user',
          content: `Trace this ${language.toUpperCase()} snippet step-by-step (keep frames <= 45, nodes <= 28). Use mode "recursion_tree" for recursive functions else "flowchart". Each frame's variables must be an array of {name, value} pairs.\n\nCODE:\n${numberedCode}`,
        },
      ],
      jsonSchema: {
        name: 'visualize_code_trace',
        schema: {
          type: 'object',
          properties: {
            stdout: { type: 'string' },
            flowchart: {
              type: 'object',
              properties: {
                mode: { type: 'string', enum: ['recursion_tree', 'flowchart'] },
                nodes: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string' },
                      label: { type: 'string' },
                      type: {
                        type: 'string',
                        enum: ['start', 'process', 'decision', 'call', 'return', 'io', 'end'],
                      },
                      line: { type: 'number' },
                      stepRefs: { type: 'array', items: { type: 'number' } },
                      returnLabel: { type: 'string' },
                    },
                  },
                },
                edges: {
                  type: 'array',
                  items: {
                    type: 'object',
                    properties: {
                      from: { type: 'string' },
                      to: { type: 'string' },
                      label: { type: 'string' },
                    },
                  },
                },
              },
            },
            frames: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  step: { type: 'number' },
                  line: { type: 'number' },
                  activeNodeId: { type: 'string' },
                  variables: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        value: { type: 'string' },
                      },
                    },
                  },
                  memoryPointers: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        address: { type: 'string' },
                        value: { type: 'string' },
                      },
                    },
                  },
                  callStack: { type: 'array', items: { type: 'string' } },
                  outputSoFar: { type: 'string' },
                  branchTaken: { type: 'string', enum: ['true', 'false', 'null'] },
                  explanation: { type: 'string' },
                },
              },
            },
          },
        },
      },
    });

    if (!result.ok || !result.parsed || !Array.isArray(result.parsed.frames) || result.parsed.frames.length === 0) {
      res.status(200).json({
        ok: false,
        engine: 'ai',
        aiEngine: result.engine,
        modelUsed: result.modelUsed,
        usage: result.usage,
        quotaExceeded: result.statusCode === 429 || result.statusCode === 402,
        error: result.errorMessage || 'Deep Trace is temporarily unavailable — use Fast Local Run.',
      });
      return;
    }

    const parsed = result.parsed;
    const validTypes = new Set(['start', 'end', 'process', 'decision', 'call', 'return', 'io']);
    const rawNodes = Array.isArray(parsed.flowchart?.nodes) ? parsed.flowchart.nodes : [];
    const nodes = rawNodes.slice(0, 32).map((n, idx) => ({
      id: String(n.id || `n_${idx + 1}`).slice(0, 40),
      label: String(n.label || `Step ${idx + 1}`).slice(0, 40),
      type: validTypes.has(String(n.type))
        ? (String(n.type) as 'start' | 'end' | 'process' | 'decision' | 'call' | 'return' | 'io')
        : 'process',
      line: Math.max(1, Math.min(500, Number(n.line) || 1)),
      stepRefs: Array.isArray(n.stepRefs)
        ? n.stepRefs.map(Number).filter((x) => Number.isInteger(x) && x >= 1)
        : [],
      returnLabel:
        typeof n.returnLabel === 'string' && n.returnLabel.trim()
          ? n.returnLabel.trim().slice(0, 24)
          : undefined,
    }));

    const nodeIds = new Set(nodes.map((n) => n.id));
    const rawEdges = Array.isArray(parsed.flowchart?.edges) ? parsed.flowchart.edges : [];
    const edges = rawEdges
      .slice(0, 64)
      .map((e) => ({
        from: String(e.from || '').slice(0, 40),
        to: String(e.to || '').slice(0, 40),
        label: typeof e.label === 'string' && e.label.trim() ? e.label.trim().slice(0, 16) : undefined,
      }))
      .filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));

    const frames = parsed.frames.slice(0, 60).map((f, idx) => {
      const varsObj: Record<string, string> = {};
      if (Array.isArray(f.variables)) {
        for (const pair of (f.variables as Array<{ name?: string; value?: string }>).slice(0, 20)) {
          if (pair?.name) varsObj[String(pair.name).slice(0, 32)] = String(pair.value ?? '').slice(0, 64);
        }
      } else if (f.variables && typeof f.variables === 'object') {
        for (const [k, v] of Object.entries(f.variables as Record<string, unknown>).slice(0, 20)) {
          varsObj[String(k).slice(0, 32)] = String(v).slice(0, 64);
        }
      }
      const memPtrs = Array.isArray(f.memoryPointers)
        ? (f.memoryPointers as Array<Record<string, unknown>>).slice(0, 12).map((m) => ({
            name: String(m.name || 'ptr').slice(0, 24),
            address: String(m.address || '0x1000').slice(0, 24),
            value: String(m.value || '').slice(0, 48),
          }))
        : [];
      const stack = Array.isArray(f.callStack)
        ? f.callStack.slice(0, 20).map((s) => String(s).slice(0, 48))
        : ['main()'];
      const bt =
        f.branchTaken === 'true' || f.branchTaken === true
          ? ('true' as const)
          : f.branchTaken === 'false' || f.branchTaken === false
          ? ('false' as const)
          : null;
      const activeId = String(f.activeNodeId || nodes[0]?.id || 'n1').slice(0, 40);
      return {
        step: idx + 1,
        line: Math.max(1, Math.min(500, Number(f.line) || 1)),
        activeNodeId: activeId,
        variables: varsObj,
        memoryPointers: memPtrs,
        callStack: stack,
        outputSoFar: String(f.outputSoFar ?? '').slice(0, 1000),
        branchTaken: bt,
        explanation: String(f.explanation || `Executed step ${idx + 1}`).slice(0, 220),
      };
    });

    for (const frame of frames) {
      const nd = nodes.find((n) => n.id === frame.activeNodeId);
      if (nd && !nd.stepRefs.includes(frame.step)) {
        nd.stepRefs.push(frame.step);
      }
    }

    const mode = parsed.flowchart?.mode === 'recursion_tree' ? 'recursion_tree' : 'flowchart';

    res.json({
      ok: true,
      engine: 'ai',
      aiEngine: result.engine,
      modelUsed: result.modelUsed,
      usage: result.usage,
      stdout: String(parsed.stdout ?? frames[frames.length - 1]?.outputSoFar ?? '').slice(0, 2000),
      frames,
      flowchart: { mode, nodes, edges },
    });
  });

  // --- TOC Studio: Custom Formal Language Classifier (SubQ Savant + In-Memory Cache) ---
  interface ClassifiedLanguageResult {
    expression: string;
    chomskyClass: string;
    isDcfl: boolean;
    complementClass: string;
    myhillNerode: string;
    pumpingSketch: string;
    automatonOrGrammarHint: string;
    gateTrap: string;
  }
  const languageClassifyCache = new Map<string, ClassifiedLanguageResult>();

  app.post('/api/classify-language', async (req, res) => {
    const rawExpr = typeof req.body?.expression === 'string' ? req.body.expression.trim() : '';
    if (rawExpr.length < 3 || rawExpr.length > 300) {
      res.status(400).json({
        ok: false,
        error: 'Enter a formal language definition between 3 and 300 characters.',
      });
      return;
    }

    const cacheKey = rawExpr.toLowerCase().replace(/\s+/g, ' ');
    const cached = languageClassifyCache.get(cacheKey);
    if (cached) {
      res.json({ ok: true, cached: true, result: cached });
      return;
    }

    const result = await callSubqSavant<{
      chomskyClass: string;
      isDcfl: boolean;
      complementClass: string;
      myhillNerode: string;
      pumpingSketch: string;
      automatonOrGrammarHint: string;
      gateTrap: string;
    }>({
      reasoningEffort: sanitizeReasoningEffort(req.body?.reasoningEffort),
      messages: [
        {
          role: 'system',
          content:
            'You are an IIT Madras GATE CSE Theory of Computation (TOC) professor classifying formal languages within the Chomsky Hierarchy.',
        },
        {
          role: 'user',
          content: `Classify this formal language accurately within the Chomsky Hierarchy and GATE CSE syllabus:\nLANGUAGE:\n${rawExpr}`,
        },
      ],
      jsonSchema: {
        name: 'classify_formal_language',
        schema: {
          type: 'object',
          properties: {
            chomskyClass: {
              type: 'string',
              enum: ['Regular', 'DCFL', 'CFL (Non-DCFL)', 'CSL', 'Recursive', 'RE (Non-Recursive)', 'Not RE'],
            },
            isDcfl: { type: 'boolean' },
            complementClass: { type: 'string' },
            myhillNerode: { type: 'string' },
            pumpingSketch: { type: 'string' },
            automatonOrGrammarHint: { type: 'string' },
            gateTrap: { type: 'string' },
          },
        },
      },
    });

    if (!result.ok || !result.parsed) {
      res.status(200).json({
        ok: false,
        quotaExceeded: result.statusCode === 429 || result.statusCode === 402,
        engine: result.engine,
        modelUsed: result.modelUsed,
        usage: result.usage,
        error: result.errorMessage || 'AI classifier temporarily unavailable · Use the 28 curated GATE languages below.',
      });
      return;
    }

    const parsed = result.parsed;
    const classified: ClassifiedLanguageResult = {
      expression: rawExpr,
      chomskyClass: String(parsed.chomskyClass).slice(0, 40),
      isDcfl: Boolean(parsed.isDcfl),
      complementClass: String(parsed.complementClass ?? 'Depends on closure of this class.').slice(0, 180),
      myhillNerode: String(parsed.myhillNerode ?? 'See equivalence class behavior.').slice(0, 220),
      pumpingSketch: String(parsed.pumpingSketch ?? 'Apply Regular or CFL Pumping Lemma.').slice(0, 280),
      automatonOrGrammarHint: String(parsed.automatonOrGrammarHint ?? 'Construct minimal recognizer.').slice(0, 220),
      gateTrap: String(parsed.gateTrap ?? 'Verify alphabet size and exponent bounds carefully.').slice(0, 220),
    };

    if (languageClassifyCache.size >= 200) {
      const oldestKey = languageClassifyCache.keys().next().value;
      if (oldestKey) languageClassifyCache.delete(oldestKey);
    }
    languageClassifyCache.set(cacheKey, classified);

    res.json({
      ok: true,
      cached: false,
      engine: result.engine,
      modelUsed: result.modelUsed,
      usage: result.usage,
      result: classified,
    });
  });

  // Ensure PWA manifest & Service Worker always serve with exact headers in both dev & production
  const pwaStaticMiddleware = (staticRoot: string) =>
    express.static(staticRoot, {
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.webmanifest')) {
          res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
          res.setHeader('Cache-Control', 'public, max-age=3600');
        } else if (filePath.endsWith('sw.js')) {
          res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.setHeader('Service-Worker-Allowed', '/');
        }
      },
    });

  // Frontend serving: Vite middleware in dev, dist/ in production
  if (process.env.NODE_ENV !== 'production') {
    const publicDir = path.resolve(__dirname, 'public');
    app.use(pwaStaticMiddleware(publicDir));
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      plugins: [
        {
          name: 'disable-vite-client-ws-when-hmr-off',
          enforce: 'post',
          transform(code, id) {
            if (id.includes('vite/dist/client/client.mjs') || id.endsWith('/@vite/client')) {
              return {
                code: code.replace(
                  'transport.connect(createHMRHandler(handleMessage));',
                  '/* WebSocket transport disabled while HMR is off */',
                ),
                map: null,
              };
            }
          },
        },
      ],
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(pwaStaticMiddleware(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`GATE '27 // WAR ROOM server listening on http://0.0.0.0:${port}`);
  });
}

void startServer();
