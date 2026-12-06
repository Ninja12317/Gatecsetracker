import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSubqPayload,
  calculateSubqSpendUsd,
  callSubqSavant,
  enforceStrictJsonSchema,
  extractImageUrlsFromHtml,
  isPrivateOrReservedIp,
  parseSubqSseDataLine,
  resolveSubqModel,
  streamSubqSavant,
  testSubqConnection,
  validateInlineImageDataUri,
  validateInlinePdfDataUri,
  validateSafePublicImageUrl,
} from './subqClient.ts';

test('resolveSubqModel defaults to subq-savant-1.4 and rejects subq-snap-* and sk-* API keys', () => {
  assert.equal(resolveSubqModel({}), 'subq-savant-1.4');
  assert.equal(resolveSubqModel({ SUBQ_MODEL: 'subq-snap-1.0' }), 'subq-savant-1.4');
  assert.equal(resolveSubqModel({ SUBQ_MODEL: 'sk-proj-abc123456789' }), 'subq-savant-1.4');
  assert.equal(resolveSubqModel({ SUBQ_MODEL: 'sk-subq-secret' }), 'subq-savant-1.4');
  assert.equal(resolveSubqModel({ SUBQ_MODEL: 'SK-PROJ-UPPER' }), 'subq-savant-1.4');
  assert.equal(resolveSubqModel({ SUBQ_MODEL: 'Bearer sk-proj-xyz' }), 'subq-savant-1.4');
  assert.equal(resolveSubqModel({ SUBQ_MODEL: 'subq-savant-1.4' }), 'subq-savant-1.4');

  const payload = buildSubqPayload({
    model: 'sk-proj-leaked-into-model',
    messages: [{ role: 'user', content: 'ping' }],
  });
  assert.equal(payload.model, 'subq-savant-1.4');
});

test('callSubqSavant and testSubqConnection send Bearer SUBQ_API_KEY and subq-savant-1.4 even when SUBQ_MODEL starts with sk-', async () => {
  const captured: Array<{ auth: string; model: string }> = [];
  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers || {}) as Record<string, string>;
    const body = JSON.parse(String(init?.body || '{}')) as { model?: string };
    captured.push({ auth: headers.Authorization || '', model: body.model || '' });
    return new Response(
      JSON.stringify({
        model: 'subq-savant-1.4',
        choices: [{ message: { content: 'Online' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const poisonedEnv = {
    SUBQ_API_KEY: 'sk-proj-real-subq-key',
    SUBQ_MODEL: 'sk-proj-accidentally-pasted-here',
  };

  const completionRes = await callSubqSavant({
    messages: [{ role: 'user', content: 'Hello' }],
    env: poisonedEnv,
    fetchImpl: mockFetch,
  });
  const pingRes = await testSubqConnection({
    env: poisonedEnv,
    fetchImpl: mockFetch,
  });

  assert.equal(completionRes.ok, true);
  assert.equal(pingRes.ok, true);
  assert.equal(captured.length, 2);
  for (const call of captured) {
    assert.equal(call.auth, 'Bearer sk-proj-real-subq-key');
    assert.equal(call.model, 'subq-savant-1.4');
  }
});

test('buildSubqPayload omits temperature & max_completion_tokens and enforces strict json_schema', () => {
  const payload = buildSubqPayload({
    model: 'subq-savant-1.4',
    reasoningEffort: 'high',
    messages: [{ role: 'user', content: 'Solve GATE PYQ' }],
    jsonSchema: {
      name: 'pyq_solution',
      schema: {
        type: 'object',
        properties: {
          answer: { type: 'string' },
          nested: {
            type: 'object',
            properties: {
              tip: { type: 'string' },
            },
          },
        },
      },
    },
  });

  assert.equal('temperature' in payload, false);
  assert.equal('max_completion_tokens' in payload, false);
  assert.equal('max_tokens' in payload, false);
  assert.equal(payload.reasoning_effort, 'high');

  const rf = payload.response_format as {
    type: string;
    json_schema: {
      name: string;
      strict: boolean;
      schema: {
        additionalProperties: boolean;
        required: string[];
        properties: { nested: { additionalProperties: boolean; required: string[] } };
      };
    };
  };
  assert.equal(rf.type, 'json_schema');
  assert.equal(rf.json_schema.strict, true);
  assert.equal(rf.json_schema.schema.additionalProperties, false);
  assert.deepEqual(rf.json_schema.schema.required, ['answer', 'nested']);
  assert.equal(rf.json_schema.schema.properties.nested.additionalProperties, false);
  assert.deepEqual(rf.json_schema.schema.properties.nested.required, ['tip']);
});

test('calculateSubqSpendUsd computes exact SubQ Savant rates', () => {
  // 1M uncached input ($0.10) + 1M cached ($0.01) + 1M image ($0.20) + 1M output ($0.50) = $0.81
  const usage = calculateSubqSpendUsd({
    prompt_tokens: 3_000_000,
    completion_tokens: 1_000_000,
    prompt_tokens_details: {
      cached_tokens: 1_000_000,
      image_tokens: 1_000_000,
    },
    completion_tokens_details: {
      reasoning_tokens: 400_000,
    },
  });

  assert.equal(usage.uncachedPromptTokens, 1_000_000);
  assert.equal(usage.cachedTokens, 1_000_000);
  assert.equal(usage.imageInputTokens, 1_000_000);
  assert.equal(usage.completionTokens, 1_000_000);
  assert.equal(usage.reasoningTokens, 400_000);
  assert.equal(usage.estimatedCostUsd, 0.81);
});

test('SSRF guard blocks private/loopback/metadata hosts and permits public https images', () => {
  assert.equal(isPrivateOrReservedIp('127.0.0.1'), true);
  assert.equal(isPrivateOrReservedIp('10.0.0.5'), true);
  assert.equal(isPrivateOrReservedIp('169.254.169.254'), true);
  assert.equal(isPrivateOrReservedIp('192.168.1.10'), true);
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(isPrivateOrReservedIp('8.8.8.8'), false);

  assert.equal(validateSafePublicImageUrl('http://localhost:3000/img.png'), null);
  assert.equal(validateSafePublicImageUrl('http://169.254.169.254/latest/meta-data'), null);
  assert.equal(validateSafePublicImageUrl('file:///etc/passwd'), null);
  assert.notEqual(validateSafePublicImageUrl('https://gateoverflow.in/images/q1.png'), null);
});

test('extractImageUrlsFromHtml extracts public URLs and skips private URLs', () => {
  const html = `
    <p>Consider the circuit:</p>
    <img src="https://gateoverflow.in/a.png" />
    <img src="http://127.0.0.1/secret.png" />
    <img src="data:image/png;base64,iVBORw0KGgo=" />
  `;
  const urls = extractImageUrlsFromHtml(html);
  assert.deepEqual(urls, ['https://gateoverflow.in/a.png', 'data:image/png;base64,iVBORw0KGgo=']);
});

test('callSubqSavant reads ONLY message.content, ignores reasoning, and parses strict JSON', async () => {
  let capturedBody: Record<string, unknown> | null = null;
  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    capturedBody = JSON.parse(String(init?.body || '{}'));
    return new Response(
      JSON.stringify({
        model: 'subq-savant-1.4',
        choices: [
          {
            message: {
              content: '{"correctAnswer":"B"}',
              reasoning: 'encrypted_blob_must_never_be_parsed',
            },
          },
        ],
        usage: {
          prompt_tokens: 1000,
          completion_tokens: 500,
          prompt_tokens_details: { cached_tokens: 200 },
          completion_tokens_details: { reasoning_tokens: 300 },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const res = await callSubqSavant<{ correctAnswer: string }>({
    messages: [{ role: 'user', content: 'Test' }],
    reasoningEffort: 'low',
    jsonSchema: {
      name: 'ans',
      schema: {
        type: 'object',
        properties: { correctAnswer: { type: 'string' } },
      },
    },
    env: { SUBQ_API_KEY: 'sk-test-subq' },
    fetchImpl: mockFetch,
  });

  assert.equal(res.ok, true);
  assert.equal(res.engine, 'subq');
  assert.equal(res.parsed?.correctAnswer, 'B');
  assert.equal(res.fallbackUsed, false);
  assert.equal(res.usage.promptTokens, 1000);
  assert.equal(res.usage.cachedTokens, 200);
  assert.equal('temperature' in (capturedBody || {}), false);
  assert.equal('max_completion_tokens' in (capturedBody || {}), false);
});

test('callSubqSavant automatically falls back to Gemini on 402/429/5xx or missing SUBQ_API_KEY', async () => {
  const mock429Fetch = (async () =>
    new Response(JSON.stringify({ error: { message: 'Rate limit exceeded' } }), {
      status: 429,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch;

  const res = await callSubqSavant<{ okFlag: boolean }>({
    messages: [{ role: 'user', content: 'Test fallback' }],
    reasoningEffort: 'low',
    jsonSchema: {
      name: 'fb_test',
      schema: { type: 'object', properties: { okFlag: { type: 'boolean' } } },
    },
    env: { SUBQ_API_KEY: 'sk-test', GEMINI_API_KEY: 'gem-test' },
    fetchImpl: mock429Fetch,
    geminiFallbackImpl: async () => ({
      content: '{"okFlag":true}',
      modelUsed: 'gemini-2.5-flash',
      usage: {
        promptTokens: 100,
        cachedTokens: 0,
        uncachedPromptTokens: 100,
        imageInputTokens: 0,
        completionTokens: 20,
        reasoningTokens: 0,
        totalTokens: 120,
        estimatedCostUsd: 0,
      },
    }),
  });

  assert.equal(res.ok, true);
  assert.equal(res.engine, 'gemini_fallback');
  assert.equal(res.fallbackUsed, true);
  assert.equal(res.parsed?.okFlag, true);
});

test('testSubqConnection reports honest error when SUBQ_API_KEY is unset', async () => {
  const res = await testSubqConnection({ env: {} });
  assert.equal(res.ok, false);
  assert.equal(res.statusCode, 503);
  assert.match(res.errorMessage || '', /SUBQ_API_KEY/);
});

test('inline image and PDF data URI validators enforce strict MIME and size rules', () => {
  assert.equal(validateInlineImageDataUri('data:image/jpeg;base64,/9j/4AAQ').ok, true);
  assert.equal(validateInlineImageDataUri('https://example.com/a.jpg').ok, false);
  assert.equal(validateInlinePdfDataUri('data:application/pdf;base64,JVBERi0xLjQ=').ok, true);
  assert.equal(validateInlinePdfDataUri('data:text/plain;base64,SGVsbG8=').ok, false);

  const strict = enforceStrictJsonSchema({
    type: 'object',
    properties: { items: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } } },
  });
  assert.equal(strict.additionalProperties, false);
});

test('parseSubqSseDataLine ignores delta.reasoning and surfaces only delta.content and [DONE]', () => {
  const reasoningOnly = parseSubqSseDataLine(
    'data: {"model":"subq-savant-1.4","choices":[{"delta":{"reasoning":"encrypted_internal_blob","reasoning_content":"hidden"}}]}'
  );
  assert.equal(reasoningOnly.kind, 'meta');

  const contentChunk = parseSubqSseDataLine(
    'data: {"model":"subq-savant-1.4","choices":[{"delta":{"content":"$O(n \\\\log n)$","reasoning":"ignored"}}]}'
  );
  assert.equal(contentChunk.kind, 'delta');
  if (contentChunk.kind === 'delta') {
    assert.equal(contentChunk.text, '$O(n \\log n)$');
  }

  assert.deepEqual(parseSubqSseDataLine('data: [DONE]'), { kind: 'done' });
  assert.deepEqual(parseSubqSseDataLine(': keepalive comment'), { kind: 'ignore' });
});

function makeSseStreamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

test('streamSubqSavant omits temperature/max_tokens, filters reasoning, streams content, and verifies [DONE]', async () => {
  const captured: {
    body: Record<string, unknown> | null;
    doneMeta: { engine: string; modelUsed: string; usage: { cachedTokens: number } } | null;
  } = { body: null, doneMeta: null };

  const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
    captured.body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    return makeSseStreamResponse([
      'data: {"model":"subq-savant-1.4","choices":[{"delta":{"reasoning":"encrypted_thinking_1"}}]}\n\n',
      'data: {"model":"subq-savant-1.4","choices":[{"delta":{"content":"Worst-case "}}]}\n\n',
      'data: {"model":"subq-savant-1.4","choices":[{"delta":{"content":"is $O(n^2)$."}}]}\n\n',
      'data: {"model":"subq-savant-1.4","usage":{"prompt_tokens":400,"completion_tokens":35,"prompt_tokens_details":{"cached_tokens":200}}}\n\n',
      'data: [DONE]\n\n',
    ]);
  }) as typeof fetch;

  const statuses: string[] = [];
  const deltas: string[] = [];
  let errorMsg = '';

  await streamSubqSavant({
    messages: [{ role: 'user', content: 'QuickSort worst case?' }],
    reasoningEffort: 'low',
    env: { SUBQ_API_KEY: 'sk-proj-test', SUBQ_MODEL: 'sk-proj-bad-model' },
    fetchImpl: mockFetch,
    onStatus: (s) => statuses.push(s),
    onDelta: (t) => deltas.push(t),
    onDone: (meta) => {
      captured.doneMeta = meta;
    },
    onError: (msg) => {
      errorMsg = msg;
    },
  });

  assert.equal(errorMsg, '');
  assert.deepEqual(statuses, ['thinking']);
  assert.equal(deltas.join(''), 'Worst-case is $O(n^2)$.');
  assert.equal(captured.doneMeta?.engine, 'subq');
  assert.equal(captured.doneMeta?.modelUsed, 'subq-savant-1.4');
  assert.equal(captured.doneMeta?.usage.cachedTokens, 200);
  assert.equal(captured.body?.stream, true);
  assert.equal(captured.body?.model, 'subq-savant-1.4');
  assert.equal(captured.body?.reasoning_effort, 'low');
  assert.equal('temperature' in (captured.body || {}), false);
  assert.equal('max_tokens' in (captured.body || {}), false);
  assert.equal('max_completion_tokens' in (captured.body || {}), false);
});

test('streamSubqSavant detects premature stream drop without [DONE] and invokes onError', async () => {
  const mockFetch = (async () =>
    makeSseStreamResponse([
      'data: {"model":"subq-savant-1.4","choices":[{"delta":{"content":"Partial answer..."}}]}\n\n',
    ])) as typeof fetch;

  let doneCalled = false;
  let errMessage = '';

  await streamSubqSavant({
    messages: [{ role: 'user', content: 'Explain TLB' }],
    env: { SUBQ_API_KEY: 'sk-proj-test' },
    fetchImpl: mockFetch,
    onDelta: () => {},
    onDone: () => {
      doneCalled = true;
    },
    onError: (msg) => {
      errMessage = msg;
    },
  });

  assert.equal(doneCalled, false);
  assert.match(errMessage, /Retry/i);
});

test('streamSubqSavant falls back cleanly to Gemini when SubQ returns 429', async () => {
  const mock429Fetch = (async () =>
    new Response(JSON.stringify({ error: { message: 'Rate limited' } }), { status: 429 })) as typeof fetch;

  const deltas: string[] = [];
  let doneEngine = '';

  await streamSubqSavant({
    messages: [{ role: 'user', content: 'Belady anomaly?' }],
    env: { SUBQ_API_KEY: 'sk-proj-test', GEMINI_API_KEY: 'gem-key' },
    fetchImpl: mock429Fetch,
    geminiFallbackImpl: async () => ({
      content: 'FIFO suffers from Belady anomaly; LRU and Optimal are stack algorithms.',
      modelUsed: 'gemini-2.5-flash',
      usage: {
        promptTokens: 50,
        cachedTokens: 0,
        uncachedPromptTokens: 50,
        imageInputTokens: 0,
        completionTokens: 20,
        reasoningTokens: 0,
        totalTokens: 70,
        estimatedCostUsd: 0,
      },
    }),
    onDelta: (t) => deltas.push(t),
    onDone: (meta) => {
      doneEngine = meta.engine;
    },
    onError: () => {
      assert.fail('Should not invoke onError when Gemini fallback succeeds');
    },
  });

  assert.equal(doneEngine, 'gemini_fallback');
  assert.match(deltas.join(''), /Belady anomaly/);
});
