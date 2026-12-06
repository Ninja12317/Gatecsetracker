import test from 'node:test';
import assert from 'node:assert/strict';
import {
  accumulateAiUsage,
  createEmptyAiUsage,
  sanitizeAiUsageSnapshot,
} from './aiUsageTracker.ts';

test('accumulateAiUsage accurately sums requests, cached tokens, and estimated USD spend', () => {
  const init = createEmptyAiUsage();
  const after1 = accumulateAiUsage(
    init,
    {
      promptTokens: 2000,
      cachedTokens: 500,
      uncachedPromptTokens: 1500,
      imageInputTokens: 0,
      completionTokens: 800,
      reasoningTokens: 400,
      totalTokens: 2800,
      estimatedCostUsd: 0.000555,
    },
    { engine: 'subq', modelUsed: 'subq-savant-1.4', nowMs: 1000 }
  );

  assert.equal(after1.totalRequests, 1);
  assert.equal(after1.promptTokens, 2000);
  assert.equal(after1.cachedTokens, 500);
  assert.equal(after1.completionTokens, 800);
  assert.equal(after1.estimatedCostUsd, 0.000555);

  const after2 = accumulateAiUsage(
    after1,
    {
      promptTokens: 3000,
      cachedTokens: 1000,
      uncachedPromptTokens: 1000,
      imageInputTokens: 1000,
      completionTokens: 1200,
      reasoningTokens: 600,
      totalTokens: 4200,
      estimatedCostUsd: 0.00091,
    },
    { engine: 'subq', modelUsed: 'subq-savant-1.4', nowMs: 2000 }
  );

  assert.equal(after2.totalRequests, 2);
  assert.equal(after2.promptTokens, 5000);
  assert.equal(after2.cachedTokens, 1500);
  assert.equal(after2.imageInputTokens, 1000);
  assert.equal(after2.completionTokens, 2000);
  assert.equal(after2.totalTokens, 7000);
  assert.equal(after2.estimatedCostUsd, 0.001465);
  assert.equal(after2.budgetUsd, 15);
});

test('sanitizeAiUsageSnapshot clamps negative or invalid numbers cleanly', () => {
  const cleaned = sanitizeAiUsageSnapshot({
    totalRequests: -5,
    promptTokens: 'NaN',
    estimatedCostUsd: -10,
    budgetUsd: 0,
  });
  assert.equal(cleaned.totalRequests, 0);
  assert.equal(cleaned.promptTokens, 0);
  assert.equal(cleaned.estimatedCostUsd, 0);
  assert.equal(cleaned.budgetUsd, 15);
});
