import type { AiUsageDelta, AiUsageSnapshot } from '../types';

export const AI_USAGE_STORAGE_KEY = 'gate27_ai_usage_v1';
export const AI_DEFAULT_BUDGET_USD = 15.0;

type UsageListener = (snapshot: AiUsageSnapshot) => void;
const listeners = new Set<UsageListener>();

export function createEmptyAiUsage(): AiUsageSnapshot {
  return {
    totalRequests: 0,
    promptTokens: 0,
    cachedTokens: 0,
    uncachedPromptTokens: 0,
    imageInputTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
    budgetUsd: AI_DEFAULT_BUDGET_USD,
    lastEngine: 'subq',
    lastModel: 'subq-savant-1.4',
    updatedAtMs: 0,
  };
}

export function sanitizeAiUsageSnapshot(raw: unknown): AiUsageSnapshot {
  const base = createEmptyAiUsage();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Record<string, unknown>;
  const num = (v: unknown) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  return {
    totalRequests: Math.round(num(obj.totalRequests)),
    promptTokens: Math.round(num(obj.promptTokens)),
    cachedTokens: Math.round(num(obj.cachedTokens)),
    uncachedPromptTokens: Math.round(num(obj.uncachedPromptTokens)),
    imageInputTokens: Math.round(num(obj.imageInputTokens)),
    completionTokens: Math.round(num(obj.completionTokens)),
    reasoningTokens: Math.round(num(obj.reasoningTokens)),
    totalTokens: Math.round(num(obj.totalTokens)),
    estimatedCostUsd: Number(num(obj.estimatedCostUsd).toFixed(6)),
    budgetUsd: num(obj.budgetUsd) > 0 ? Number(num(obj.budgetUsd).toFixed(2)) : AI_DEFAULT_BUDGET_USD,
    lastEngine: typeof obj.lastEngine === 'string' && obj.lastEngine ? obj.lastEngine.slice(0, 40) : base.lastEngine,
    lastModel: typeof obj.lastModel === 'string' && obj.lastModel ? obj.lastModel.slice(0, 80) : base.lastModel,
    updatedAtMs: Math.round(num(obj.updatedAtMs)),
  };
}

export function accumulateAiUsage(
  current: AiUsageSnapshot,
  delta: AiUsageDelta | null | undefined,
  meta?: { engine?: string; modelUsed?: string; nowMs?: number }
): AiUsageSnapshot {
  const safeCurrent = sanitizeAiUsageSnapshot(current);
  const d = delta ?? {};
  const promptTokens = Math.max(0, Math.round(Number(d.promptTokens || 0)));
  const cachedTokens = Math.max(0, Math.round(Number(d.cachedTokens || 0)));
  const uncachedPromptTokens = Math.max(
    0,
    Math.round(Number(d.uncachedPromptTokens ?? Math.max(0, promptTokens - cachedTokens)))
  );
  const imageInputTokens = Math.max(0, Math.round(Number(d.imageInputTokens || 0)));
  const completionTokens = Math.max(0, Math.round(Number(d.completionTokens || 0)));
  const reasoningTokens = Math.max(0, Math.round(Number(d.reasoningTokens || 0)));
  const totalTokens = Math.max(
    promptTokens + completionTokens,
    Math.round(Number(d.totalTokens || 0))
  );
  const estimatedCostUsd = Math.max(0, Number(d.estimatedCostUsd || 0));

  return {
    totalRequests: safeCurrent.totalRequests + 1,
    promptTokens: safeCurrent.promptTokens + promptTokens,
    cachedTokens: safeCurrent.cachedTokens + cachedTokens,
    uncachedPromptTokens: safeCurrent.uncachedPromptTokens + uncachedPromptTokens,
    imageInputTokens: safeCurrent.imageInputTokens + imageInputTokens,
    completionTokens: safeCurrent.completionTokens + completionTokens,
    reasoningTokens: safeCurrent.reasoningTokens + reasoningTokens,
    totalTokens: safeCurrent.totalTokens + totalTokens,
    estimatedCostUsd: Number((safeCurrent.estimatedCostUsd + estimatedCostUsd).toFixed(6)),
    budgetUsd: safeCurrent.budgetUsd || AI_DEFAULT_BUDGET_USD,
    lastEngine: meta?.engine || safeCurrent.lastEngine,
    lastModel: meta?.modelUsed || safeCurrent.lastModel,
    updatedAtMs: meta?.nowMs ?? Date.now(),
  };
}

export function readLocalAiUsage(): AiUsageSnapshot {
  try {
    if (typeof localStorage === 'undefined') return createEmptyAiUsage();
    const raw = localStorage.getItem(AI_USAGE_STORAGE_KEY);
    if (!raw) return createEmptyAiUsage();
    return sanitizeAiUsageSnapshot(JSON.parse(raw));
  } catch {
    return createEmptyAiUsage();
  }
}

export function writeLocalAiUsage(snapshot: AiUsageSnapshot): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(AI_USAGE_STORAGE_KEY, JSON.stringify(sanitizeAiUsageSnapshot(snapshot)));
  } catch {
    // ignore storage quota errors
  }
}

function notifyListeners(snapshot: AiUsageSnapshot): void {
  for (const fn of listeners) {
    try {
      fn(snapshot);
    } catch {
      // ignore subscriber errors
    }
  }
}

export function subscribeAiUsage(listener: UsageListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Call this after any /api/ai/* or /api/* AI response carrying `usage` to
 * accumulate real SubQ token & spend metrics immediately across UI + Firestore.
 */
export function recordAiUsageFromResponse(payload: {
  usage?: AiUsageDelta | null;
  engine?: string;
  aiEngine?: string;
  modelUsed?: string;
  model?: string;
}): AiUsageSnapshot {
  if (!payload || !payload.usage) {
    return readLocalAiUsage();
  }
  const hasAnyUsage =
    Number(payload.usage.totalTokens || 0) > 0 ||
    Number(payload.usage.promptTokens || 0) > 0 ||
    Number(payload.usage.completionTokens || 0) > 0 ||
    Number(payload.usage.estimatedCostUsd || 0) > 0;
  if (!hasAnyUsage) {
    return readLocalAiUsage();
  }

  const next = accumulateAiUsage(readLocalAiUsage(), payload.usage, {
    engine: payload.aiEngine || payload.engine,
    modelUsed: payload.modelUsed || payload.model,
  });
  writeLocalAiUsage(next);
  notifyListeners(next);
  return next;
}

export function resetLocalAiUsage(): AiUsageSnapshot {
  const empty: AiUsageSnapshot = {
    ...createEmptyAiUsage(),
    updatedAtMs: Date.now(),
  };
  writeLocalAiUsage(empty);
  notifyListeners(empty);
  return empty;
}

export function applyRemoteAiUsage(remote: AiUsageSnapshot): AiUsageSnapshot {
  const local = readLocalAiUsage();
  const safeRemote = sanitizeAiUsageSnapshot(remote);
  if (safeRemote.updatedAtMs > local.updatedAtMs) {
    writeLocalAiUsage(safeRemote);
    notifyListeners(safeRemote);
    return safeRemote;
  }
  return local;
}
