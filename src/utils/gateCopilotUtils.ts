import type { NavView, SubjectId, VaultCard, VaultKind } from '../types';
import { GATE_2027_SYLLABUS } from '../data/syllabus';

export type CopilotMode = 'short' | 'deep';

export interface CopilotPageContext {
  key: string;
  view?: NavView;
  label: string;
  subjectId?: SubjectId;
  subjectName?: string;
  topic?: string;
  summary?: string;
  details?: string;
}

export interface CopilotMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  mode?: CopilotMode;
  contextLabel?: string;
  imagePreview?: string; // transient in-memory preview (stripped on localStorage save)
  hadImage?: boolean;
  error?: string;
  incomplete?: boolean;
  savedToVault?: boolean;
}

export interface CopilotQuickAction {
  id: string;
  label: string;
  promptPrefix: string;
  defaultWithContext: string;
  defaultWithoutContext: string;
  preferDeep?: boolean;
}

export const COPILOT_STORAGE_KEY = 'gate27_copilot_thread_v1';
export const COPILOT_MAX_PERSISTED_TURNS = 20;

export const COPILOT_QUICK_ACTIONS: CopilotQuickAction[] = [
  {
    id: 'explain_30s',
    label: 'Explain in 30s',
    promptPrefix: 'Explain this clearly in 30 seconds for GATE CSE 2027:',
    defaultWithContext: 'Explain the current topic in 30 seconds with key GATE exam takeaways.',
    defaultWithoutContext: 'Explain the highest-yield GATE CSE 2027 concept I should revise in 30 seconds.',
  },
  {
    id: 'solve_step',
    label: 'Solve Step-by-Step',
    promptPrefix: 'Solve this step-by-step with exact equations and final GATE answer:',
    defaultWithContext: 'Solve or work through a representative GATE numerical on the current context step-by-step.',
    defaultWithoutContext: 'Walk me through a classic 2-mark GATE CSE numerical step-by-step (COA cache or OS paging).',
    preferDeep: true,
  },
  {
    id: 'common_traps',
    label: 'Common GATE Traps',
    promptPrefix: 'List the most common GATE CSE exam traps and edge cases for:',
    defaultWithContext: 'What are the top GATE CSE exam traps and silly-mistake pitfalls on this topic?',
    defaultWithoutContext: 'Give me the 5 deadliest GATE CSE traps across C, OS, COA, and TOC.',
  },
  {
    id: 'formula_sheet',
    label: 'Formula Sheet',
    promptPrefix: 'Give a crisp KaTeX GATE formula sheet for:',
    defaultWithContext: 'Give a compact KaTeX formula & invariant cheat sheet for the current topic.',
    defaultWithoutContext: 'Give a compact must-memorize KaTeX formula sheet for GATE CSE 2027 high-weightage topics.',
  },
  {
    id: 'quiz_3',
    label: 'Quiz Me (3 Qs)',
    promptPrefix: 'Quiz me with 3 crisp GATE-level rapid questions (1 MCQ, 1 MSQ, 1 NAT) and brief answer keys at the end on:',
    defaultWithContext: 'Quiz me with 3 crisp GATE-level rapid questions (with brief answers at the bottom) on the current topic.',
    defaultWithoutContext: 'Quiz me with 3 crisp GATE CSE mixed rapid questions (1M/2M) with brief answers at the bottom.',
  },
];

export type ClientCopilotSseEvent =
  | { type: 'status'; status: 'thinking' }
  | { type: 'delta'; text: string }
  | {
      type: 'done';
      engine?: string;
      modelUsed?: string;
      latencyMs?: number;
      usage?: Record<string, number>;
      fallbackUsed?: boolean;
    }
  | { type: 'error'; message: string; statusCode?: number }
  | { type: 'stream_end' }
  | { type: 'ignore' };

export function parseClientCopilotSseLine(rawLine: string): ClientCopilotSseEvent {
  const line = rawLine.trim();
  if (!line || !line.startsWith('data:')) return { type: 'ignore' };
  const payload = line.slice(5).trim();
  if (!payload) return { type: 'ignore' };
  if (payload === '[DONE]') return { type: 'stream_end' };

  try {
    const parsed = JSON.parse(payload) as Record<string, unknown>;
    if (parsed.type === 'status' && parsed.status === 'thinking') {
      return { type: 'status', status: 'thinking' };
    }
    if (parsed.type === 'delta' && typeof parsed.text === 'string') {
      return { type: 'delta', text: parsed.text };
    }
    if (parsed.type === 'done') {
      return {
        type: 'done',
        engine: typeof parsed.engine === 'string' ? parsed.engine : undefined,
        modelUsed: typeof parsed.modelUsed === 'string' ? parsed.modelUsed : undefined,
        latencyMs: typeof parsed.latencyMs === 'number' ? parsed.latencyMs : undefined,
        usage:
          parsed.usage && typeof parsed.usage === 'object'
            ? (parsed.usage as Record<string, number>)
            : undefined,
        fallbackUsed: Boolean(parsed.fallbackUsed),
      };
    }
    if (parsed.type === 'error' && typeof parsed.message === 'string') {
      return {
        type: 'error',
        message: parsed.message,
        statusCode: typeof parsed.statusCode === 'number' ? parsed.statusCode : undefined,
      };
    }
  } catch {
    return { type: 'ignore' };
  }

  return { type: 'ignore' };
}

export function loadCopilotHistory(): CopilotMessage[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(COPILOT_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (m): m is CopilotMessage =>
          Boolean(m) &&
          typeof m.id === 'string' &&
          (m.role === 'user' || m.role === 'assistant') &&
          typeof m.text === 'string'
      )
      .slice(-COPILOT_MAX_PERSISTED_TURNS);
  } catch {
    return [];
  }
}

export function saveCopilotHistory(messages: CopilotMessage[]): void {
  if (typeof window === 'undefined') return;
  try {
    const sanitized = messages
      .filter((m) => m.text.trim().length > 0 || m.hadImage || m.error)
      .slice(-COPILOT_MAX_PERSISTED_TURNS)
      .map((m) => ({
        id: m.id,
        role: m.role,
        text: m.text,
        createdAt: m.createdAt,
        mode: m.mode,
        contextLabel: m.contextLabel,
        hadImage: Boolean(m.hadImage || m.imagePreview),
        error: m.error,
        incomplete: m.incomplete,
        savedToVault: m.savedToVault,
      }));
    window.localStorage.setItem(COPILOT_STORAGE_KEY, JSON.stringify(sanitized));
  } catch {
    // Ignore localStorage quota issues safely
  }
}

export function clearCopilotHistory(): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(COPILOT_STORAGE_KEY);
  } catch {
    // Ignore
  }
}

export async function compressImageFileToBase64(file: Blob): Promise<string> {
  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') resolve(reader.result);
      else reject(new Error('Could not read image file.'));
    };
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.readAsDataURL(file);
  });

  // Downscale via offscreen canvas to keep screenshots crisp yet compact (< 600KB)
  return new Promise<string>((resolve) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 1400;
      let width = img.naturalWidth || img.width;
      let height = img.naturalHeight || img.height;
      if (width > maxDim || height > maxDim) {
        const scale = Math.min(maxDim / width, maxDim / height);
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve(dataUrl);
        return;
      }
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      const compressed = canvas.toDataURL('image/jpeg', 0.84);
      resolve(compressed.length < dataUrl.length ? compressed : dataUrl);
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

const SUBJECT_KEYWORDS: Array<{ id: SubjectId; regex: RegExp }> = [
  { id: 'os', regex: /\b(paging|tlb|thrashing|deadlock|semaphore|mutex|banker|inode|scheduling|srtf|round robin|fork|virtual memory|page fault)\b/i },
  { id: 'dbms', regex: /\b(b\+?\s*tree|bcnf|3nf|2nf|normalization|functional dependency|serializability|2pl|timestamp|sql|relational algebra|acid|mvcc|join)\b/i },
  { id: 'cn', regex: /\b(tcp|udp|cidr|subnet|ipv4|ip fragmentation|csma|sliding window|go-back-n|selective repeat|congestion|distance vector|link state|ospf|ethernet|arp)\b/i },
  { id: 'coa', regex: /\b(cache|direct mapped|set associative|pipeline|hazard|forwarding|alu|microprogrammed|dma|interrupt|hit ratio|tag bits|memory interleaving)\b/i },
  { id: 'toc', regex: /\b(dfa|nfa|pda|cfl|dcfl|turing|undecidable|halting|pumping lemma|myhill|nerode|regular language|context-free|closure property|rice'?s theorem)\b/i },
  { id: 'cd', regex: /\b(ll\(1\)|lr\(0\)|slr|lalr|clr|first\(|follow\(|shift-reduce|three-address|ssa|liveness|syntax directed|lexical|parser|dag)\b/i },
  { id: 'algo', regex: /\b(master theorem|recurrence|dijkstra|bellman|floyd|kruskal|prim|dynamic programming|knapsack|np-complete|amortized|quicksort|mergesort|asymptotic)\b/i },
  { id: 'ds', regex: /\b(avl|bst|binary heap|min heap|max heap|hashing|linked list|stack|queue|trie|b-tree|preorder|postorder|inorder|dfs|bfs)\b/i },
  { id: 'cprog', regex: /\b(pointer|sizeof|malloc|static variable|recursion|printf|scanf|struct|union|lvalue|short-circuit|array decay|c code)\b/i },
  { id: 'dl', regex: /\b(k-map|karnaugh|flip-flop|jk|mux|demux|decoder|ieee-?754|2'?s complement|boolean|minterm|prime implicant|ripple counter|fsm)\b/i },
  { id: 'em', regex: /\b(eigenvalue|eigenvector|determinant|rank|bayes|poisson|binomial|generating function|poset|lattice|graph chromatic|planar|euler|propositional|predicate)\b/i },
  { id: 'ga', regex: /\b(aptitude|percentage|ratio|profit|permutation|combination|syllogism|spatial|verbal|average speed|clock|work and time)\b/i },
];

export function inferSubjectIdFromText(text: string, fallback?: SubjectId): SubjectId {
  if (fallback && GATE_2027_SYLLABUS.some((s) => s.id === fallback)) {
    return fallback;
  }
  for (const entry of SUBJECT_KEYWORDS) {
    if (entry.regex.test(text)) {
      return entry.id;
    }
  }
  return 'algo';
}

export function buildVaultCardFromCopilotReply(
  replyText: string,
  promptText: string,
  context?: CopilotPageContext | null
): Omit<VaultCard, 'id' | 'source' | 'createdAt' | 'packId' | 'packName'> {
  const combined = `${context?.label || ''} ${promptText} ${replyText}`;
  const subject = inferSubjectIdFromText(combined, context?.subjectId);

  const lines = replyText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const firstCleanLine = (lines[0] || promptText || 'GATE 2027 Tutor Note')
    .replace(/^#+\s*/, '')
    .replace(/\*\*/g, '')
    .replace(/^Answer\s*\/?\s*Verdict\s*:\s*/i, '')
    .trim();

  const title = (
    promptText.trim().length >= 8 && promptText.trim().length <= 72
      ? promptText.trim()
      : firstCleanLine
  ).slice(0, 96);

  const displayFormulaMatch = /\$\$([\s\S]+?)\$\$/.exec(replyText);
  const inlineFormulaMatch = /\$([^$\n]{3,110})\$/.exec(replyText);
  const formula = displayFormulaMatch
    ? displayFormulaMatch[1].trim().slice(0, 260)
    : inlineFormulaMatch
    ? inlineFormulaMatch[1].trim().slice(0, 260)
    : undefined;

  const codeMatch = /```[a-zA-Z0-9_+-]*\n([\s\S]+?)```/.exec(replyText);
  const codeSnippet = codeMatch ? codeMatch[1].trim().slice(0, 1200) : undefined;

  const trapMatch = /\*\*GATE Trap:\*\*\s*(.+)/i.exec(replyText);
  const shortcutMatch = /\*\*Exam Shortcut:\*\*\s*(.+)/i.exec(replyText);

  let kind: VaultKind = 'TIP';
  if (trapMatch) kind = 'TRAP';
  else if (shortcutMatch) kind = 'SHORTCUT';
  else if (formula) kind = 'FORMULA';

  const keywordSet = new Set<string>([subject, 'tutor-note']);
  const rawTokens = `${context?.topic || ''} ${title}`
    .toLowerCase()
    .replace(/[^a-z0-9+\-\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !['the', 'and', 'for', 'with', 'how', 'what', 'gate'].includes(w));
  for (const tok of rawTokens.slice(0, 5)) {
    keywordSet.add(tok);
  }

  return {
    subject,
    subtopic: (context?.topic || context?.label || 'GATE Tutor Notes').slice(0, 64),
    tagMatchKeywords: [...keywordSet],
    kind,
    highYield: true,
    title: title || 'GATE Tutor Note',
    formulaLatex: formula,
    codeSnippet,
    commonTrap: trapMatch?.[1]?.trim().slice(0, 280),
    gateTruth: replyText.slice(0, 2200),
    quickExample: shortcutMatch?.[1]?.trim().slice(0, 280),
  };
}
