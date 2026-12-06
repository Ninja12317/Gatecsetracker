import dns from 'node:dns/promises';
import net from 'node:net';
import { GoogleGenAI } from '@google/genai';

export type SubqReasoningEffort = 'low' | 'high';

export interface SubqUsageMetrics {
  promptTokens: number;
  cachedTokens: number;
  uncachedPromptTokens: number;
  imageInputTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface SubqJsonSchemaSpec {
  name: string;
  schema: Record<string, unknown>;
}

export type SubqContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }
  | { type: 'file'; file: { filename: string; file_data: string } };

export interface SubqChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | SubqContentPart[];
}

export interface SubqCompletionOptions {
  messages: SubqChatMessage[];
  reasoningEffort?: SubqReasoningEffort;
  jsonSchema?: SubqJsonSchemaSpec;
  timeoutMs?: number;
  /** Optional custom fetch override (used in unit tests). */
  fetchImpl?: typeof fetch;
  /** Optional env override (used in unit tests). */
  env?: Record<string, string | undefined>;
  /** Optional Gemini fallback override (used in unit tests). */
  geminiFallbackImpl?: (opts: {
    messages: SubqChatMessage[];
    jsonSchema?: SubqJsonSchemaSpec;
    apiKey: string;
  }) => Promise<{ content: string; modelUsed: string; usage: SubqUsageMetrics }>;
}

export interface SubqCompletionResult<T = unknown> {
  ok: boolean;
  engine: 'subq' | 'gemini_fallback' | 'none';
  modelUsed: string;
  statusCode: number;
  latencyMs: number;
  content: string;
  parsed?: T;
  usage: SubqUsageMetrics;
  fallbackUsed: boolean;
  fallbackReason?: string;
  errorMessage?: string;
}

export interface SubqTestConnectionResult {
  ok: boolean;
  engine: 'subq';
  model: string;
  statusCode: number;
  latencyMs: number;
  replyPreview: string;
  errorMessage?: string;
  fallbackAvailable: boolean;
}

export const SUBQ_ENDPOINT = 'https://api.subq.ai/v1/chat/completions';
export const DEFAULT_SUBQ_MODEL = 'subq-savant-1.4';
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_PDF_BYTES = 12 * 1024 * 1024; // 12 MB raw (~16 MB base64)

// SubQ Savant published pricing (USD per 1M tokens)
const PRICE_UNCACHED_INPUT_PER_M = 0.10;
const PRICE_CACHED_INPUT_PER_M = 0.01;
const PRICE_IMAGE_INPUT_PER_M = 0.20;
const PRICE_OUTPUT_PER_M = 0.50;

export function emptyUsage(): SubqUsageMetrics {
  return {
    promptTokens: 0,
    cachedTokens: 0,
    uncachedPromptTokens: 0,
    imageInputTokens: 0,
    completionTokens: 0,
    reasoningTokens: 0,
    totalTokens: 0,
    estimatedCostUsd: 0,
  };
}

export function sanitizeSubqModel(raw?: string): string {
  const rawModel = (raw || '').trim();
  // Hard safeguard: never send an API key (e.g. sk-proj-..., sk-..., AIza..., Bearer ...),
  // a subq-snap-* model, whitespace, or malformed value as the SubQ model name.
  if (
    !rawModel ||
    /^sk-/i.test(rawModel) ||
    /^bearer\b/i.test(rawModel) ||
    /^AIza/i.test(rawModel) ||
    /^subq-snap/i.test(rawModel) ||
    /\s/.test(rawModel) ||
    rawModel.length > 64 ||
    !/^[a-z0-9][a-z0-9._-]*$/i.test(rawModel)
  ) {
    return DEFAULT_SUBQ_MODEL;
  }
  return rawModel;
}

export function resolveSubqModel(env: Record<string, string | undefined> = process.env): string {
  const rawModel = (env.SUBQ_MODEL || '').trim();
  const model = rawModel && !rawModel.startsWith('sk-') ? sanitizeSubqModel(rawModel) : DEFAULT_SUBQ_MODEL;
  return model;
}

export function sanitizeReasoningEffort(effort?: string): SubqReasoningEffort {
  return effort === 'high' ? 'high' : 'low';
}

/**
 * Recursively guarantees strict OpenAI/SubQ JSON Schema compliance:
 * - every object sets `additionalProperties: false`
 * - every object lists every key of `properties` in `required`
 */
export function enforceStrictJsonSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const clone: Record<string, unknown> = { ...schema };

  if (clone.type === 'object' && clone.properties && typeof clone.properties === 'object') {
    const props = clone.properties as Record<string, Record<string, unknown>>;
    const normalizedProps: Record<string, unknown> = {};
    const keys = Object.keys(props);
    for (const k of keys) {
      normalizedProps[k] = enforceStrictJsonSchema(props[k]);
    }
    clone.properties = normalizedProps;
    clone.required = keys;
    clone.additionalProperties = false;
  } else if (clone.type === 'array' && clone.items && typeof clone.items === 'object') {
    clone.items = enforceStrictJsonSchema(clone.items as Record<string, unknown>);
  }

  return clone;
}

export function buildSubqPayload(options: {
  model: string;
  messages: SubqChatMessage[];
  reasoningEffort?: SubqReasoningEffort;
  jsonSchema?: SubqJsonSchemaSpec;
}): Record<string, unknown> {
  // STRICT SUBQ SAVANT COMPLIANCE:
  // 1. Omit `temperature` completely (never pass temperature !== 1)
  // 2. Omit `max_completion_tokens` and `max_tokens` completely
  // 3. `reasoning_effort` is strictly "low" or "high" (never "none")
  const safeModel = sanitizeSubqModel(options.model);
  const payload: Record<string, unknown> = {
    model: safeModel,
    messages: options.messages,
    reasoning_effort: sanitizeReasoningEffort(options.reasoningEffort),
  };

  if (options.jsonSchema) {
    payload.response_format = {
      type: 'json_schema',
      json_schema: {
        name: options.jsonSchema.name,
        strict: true,
        schema: enforceStrictJsonSchema(options.jsonSchema.schema),
      },
    };
  }

  return payload;
}

export function calculateSubqSpendUsd(
  rawUsage: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: {
      cached_tokens?: number;
      image_tokens?: number;
    };
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  } | null | undefined,
  imageCount = 0
): SubqUsageMetrics {
  if (!rawUsage || typeof rawUsage !== 'object') {
    return emptyUsage();
  }

  const promptTokens = Math.max(0, Number(rawUsage.prompt_tokens || 0));
  const cachedTokens = Math.min(
    promptTokens,
    Math.max(0, Number(rawUsage.prompt_tokens_details?.cached_tokens || 0))
  );
  // If API reports image_tokens explicitly use that; otherwise estimate ~1024 tokens per image (capped at uncached prompt tokens)
  const reportedImageTokens = Math.max(0, Number(rawUsage.prompt_tokens_details?.image_tokens || 0));
  const nonCachedPrompt = Math.max(0, promptTokens - cachedTokens);
  const imageInputTokens =
    reportedImageTokens > 0
      ? Math.min(nonCachedPrompt, reportedImageTokens)
      : imageCount > 0
      ? Math.min(nonCachedPrompt, imageCount * 1024)
      : 0;
  const uncachedPromptTokens = Math.max(0, nonCachedPrompt - imageInputTokens);
  const completionTokens = Math.max(0, Number(rawUsage.completion_tokens || 0));
  const reasoningTokens = Math.max(0, Number(rawUsage.completion_tokens_details?.reasoning_tokens || 0));
  const totalTokens = Math.max(promptTokens + completionTokens, Number(rawUsage.total_tokens || 0));

  const cost =
    (uncachedPromptTokens / 1_000_000) * PRICE_UNCACHED_INPUT_PER_M +
    (cachedTokens / 1_000_000) * PRICE_CACHED_INPUT_PER_M +
    (imageInputTokens / 1_000_000) * PRICE_IMAGE_INPUT_PER_M +
    (completionTokens / 1_000_000) * PRICE_OUTPUT_PER_M;

  return {
    promptTokens,
    cachedTokens,
    uncachedPromptTokens,
    imageInputTokens,
    completionTokens,
    reasoningTokens,
    totalTokens,
    estimatedCostUsd: Number(cost.toFixed(6)),
  };
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const normalized = ip.trim().toLowerCase();
  if (!normalized) return true;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (normalized.startsWith('::ffff:')) {
    return isPrivateOrReservedIp(normalized.slice(7));
  }

  const version = net.isIP(normalized);
  if (version === 4) {
    const parts = normalized.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a >= 224) return true; // multicast / reserved
    return false;
  }

  if (version === 6) {
    if (normalized === '::1' || normalized === '::') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // ULA fc00::/7
    if (normalized.startsWith('fe8') || normalized.startsWith('fe9') || normalized.startsWith('fea') || normalized.startsWith('feb')) {
      return true; // link-local fe80::/10
    }
    if (normalized.startsWith('ff')) return true; // multicast
    return false;
  }

  return true;
}

export function validateSafePublicImageUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      !host ||
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'metadata.google.internal' ||
      host === 'metadata'
    ) {
      return null;
    }
    if (net.isIP(host) && isPrivateOrReservedIp(host)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function extractImageUrlsFromHtml(html: string, maxImages = 3): string[] {
  if (!html) return [];
  const urls: string[] = [];
  const regex = /<img[^>]+src=["']([^"']+)["']/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(html)) !== null) {
    const candidate = match[1]?.trim();
    if (!candidate) continue;
    if (candidate.startsWith('data:image/')) {
      urls.push(candidate);
    } else if (validateSafePublicImageUrl(candidate)) {
      urls.push(candidate);
    }
    if (urls.length >= maxImages) break;
  }
  return Array.from(new Set(urls));
}

export async function fetchPublicImageAsDataUri(
  rawUrl: string,
  fetchImpl: typeof fetch = fetch,
  skipDnsLookup = false
): Promise<string | null> {
  if (rawUrl.startsWith('data:image/')) {
    // Allow already-inline base64 images up to ~7MB text
    if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(rawUrl) && rawUrl.length <= 7_000_000) {
      return rawUrl;
    }
    return null;
  }

  const parsed = validateSafePublicImageUrl(rawUrl);
  if (!parsed) return null;

  if (!skipDnsLookup && !net.isIP(parsed.hostname)) {
    try {
      const addresses = await dns.lookup(parsed.hostname, { all: true });
      if (!addresses.length || addresses.some((a) => isPrivateOrReservedIp(a.address))) {
        return null;
      }
    } catch {
      return null;
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const resp = await fetchImpl(parsed.toString(), {
      method: 'GET',
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        Accept: 'image/png,image/jpeg,image/webp,image/*;q=0.8',
        'User-Agent': 'gate27-warroom-image-proxy/1.0',
      },
    });
    if (!resp.ok) return null;

    // Re-check final URL after redirects
    if (resp.url && !validateSafePublicImageUrl(resp.url)) {
      return null;
    }

    const rawCt = (resp.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const mime =
      rawCt === 'image/png' || rawCt === 'image/jpeg' || rawCt === 'image/jpg' || rawCt === 'image/webp'
        ? rawCt === 'image/jpg'
          ? 'image/jpeg'
          : rawCt
        : parsed.pathname.toLowerCase().endsWith('.png')
        ? 'image/png'
        : parsed.pathname.toLowerCase().endsWith('.webp')
        ? 'image/webp'
        : rawCt.startsWith('image/')
        ? 'image/png'
        : '';

    if (!mime) return null;

    const ab = await resp.arrayBuffer();
    if (ab.byteLength === 0 || ab.byteLength > MAX_IMAGE_BYTES) {
      return null;
    }

    const base64 = Buffer.from(ab).toString('base64');
    return `data:${mime};base64,${base64}`;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function validateInlineImageDataUri(dataUri: string): { ok: boolean; mimeType?: string; error?: string } {
  const trimmed = (dataUri || '').trim();
  const match = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) {
    return { ok: false, error: 'Image must be an inline base64 PNG, JPEG, or WebP data URI.' };
  }
  const approxBytes = Math.floor((match[2].replace(/\s+/g, '').length * 3) / 4);
  if (approxBytes === 0 || approxBytes > MAX_IMAGE_BYTES) {
    return { ok: false, error: 'Image size must be between 1 byte and 5 MB.' };
  }
  return { ok: true, mimeType: match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase() };
}

export function validateInlinePdfDataUri(dataUri: string): { ok: boolean; error?: string } {
  const trimmed = (dataUri || '').trim();
  const match = /^data:application\/pdf;base64,([A-Za-z0-9+/=\s]+)$/i.exec(trimmed);
  if (!match) {
    return { ok: false, error: 'File must be an inline base64 PDF (data:application/pdf;base64,...).' };
  }
  const approxBytes = Math.floor((match[1].replace(/\s+/g, '').length * 3) / 4);
  if (approxBytes === 0 || approxBytes > MAX_PDF_BYTES) {
    return { ok: false, error: 'PDF size must be under 12 MB.' };
  }
  return { ok: true };
}

function countImageParts(messages: SubqChatMessage[]): number {
  let count = 0;
  for (const msg of messages) {
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === 'image_url') count += 1;
      }
    }
  }
  return count;
}

function stripJsonCodeFences(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return fenced ? fenced[1].trim() : trimmed;
}

async function runGeminiFallback(opts: {
  messages: SubqChatMessage[];
  jsonSchema?: SubqJsonSchemaSpec;
  apiKey: string;
}): Promise<{ content: string; modelUsed: string; usage: SubqUsageMetrics }> {
  const ai = new GoogleGenAI({
    apiKey: opts.apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  const systemChunks: string[] = [];
  const geminiParts: Array<Record<string, unknown>> = [];

  for (const msg of opts.messages) {
    if (msg.role === 'system') {
      if (typeof msg.content === 'string') systemChunks.push(msg.content);
      continue;
    }
    const prefix = msg.role === 'assistant' ? '[Assistant]: ' : '';
    if (typeof msg.content === 'string') {
      geminiParts.push({ text: `${prefix}${msg.content}` });
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part.type === 'text') {
          geminiParts.push({ text: `${prefix}${part.text}` });
        } else if (part.type === 'image_url') {
          const m = /^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/s.exec(part.image_url.url);
          if (m) {
            geminiParts.push({
              inlineData: { mimeType: m[1], data: m[2] },
            });
          }
        } else if (part.type === 'file') {
          const m = /^data:(application\/pdf);base64,(.+)$/s.exec(part.file.file_data);
          if (m) {
            geminiParts.push({
              inlineData: { mimeType: m[1], data: m[2] },
            });
          }
        }
      }
    }
  }

  const candidateModels = ['gemini-2.5-flash', 'gemini-2.5-flash-lite'];
  let lastErr: unknown = null;

  for (const model of candidateModels) {
    try {
      const schemaInstruction = opts.jsonSchema
        ? `\nReturn ONLY valid JSON strictly matching this JSON Schema:\n${JSON.stringify(
            enforceStrictJsonSchema(opts.jsonSchema.schema)
          )}`
        : '';

      const response = await ai.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: geminiParts.length > 0 ? (geminiParts as never[]) : [{ text: 'Respond.' }],
          },
        ],
        config: {
          systemInstruction: (systemChunks.join('\n\n') + schemaInstruction).trim() || undefined,
          ...(opts.jsonSchema ? { responseMimeType: 'application/json' } : {}),
        },
      });

      const text = (response.text || '').trim();
      const meta = response.usageMetadata;
      const promptTokens = Number(meta?.promptTokenCount || 0);
      const completionTokens = Number(meta?.candidatesTokenCount || 0);
      const usage: SubqUsageMetrics = {
        promptTokens,
        cachedTokens: Number(meta?.cachedContentTokenCount || 0),
        uncachedPromptTokens: Math.max(0, promptTokens - Number(meta?.cachedContentTokenCount || 0)),
        imageInputTokens: 0,
        completionTokens,
        reasoningTokens: Number(meta?.thoughtsTokenCount || 0),
        totalTokens: Number(meta?.totalTokenCount || promptTokens + completionTokens),
        estimatedCostUsd: 0, // Free-tier Gemini fallback
      };
      return { content: text, modelUsed: model, usage };
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Gemini fallback failed');
}

function shouldFallbackStatus(status: number): boolean {
  return status === 402 || status === 429 || status >= 500;
}

export async function callSubqSavant<T = unknown>(
  options: SubqCompletionOptions
): Promise<SubqCompletionResult<T>> {
  const startedAt = Date.now();
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const subqKey = (env.SUBQ_API_KEY || '').trim();
  const geminiKey = (env.GEMINI_API_KEY || '').trim();
  const model = resolveSubqModel(env);
  const imageCount = countImageParts(options.messages);

  let fallbackReason: string | undefined;
  let subqStatusCode = 0;

  if (subqKey) {
    const payload = buildSubqPayload({
      model,
      messages: options.messages,
      reasoningEffort: options.reasoningEffort,
      jsonSchema: options.jsonSchema,
    });

    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? (options.reasoningEffort === 'high' ? 120_000 : 60_000);
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const resp = await fetchImpl(SUBQ_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${subqKey}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      subqStatusCode = resp.status;

      if (resp.ok) {
        const data = (await resp.json()) as {
          model?: string;
          choices?: Array<{
            message?: {
              content?: string | null;
              reasoning?: unknown; // Explicitly ignored!
            };
          }>;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
            total_tokens?: number;
            prompt_tokens_details?: { cached_tokens?: number; image_tokens?: number };
            completion_tokens_details?: { reasoning_tokens?: number };
          };
        };

        // STRICT RULE: Read ONLY choices[0].message.content (never .reasoning)
        const rawContent = data?.choices?.[0]?.message?.content;
        const content = typeof rawContent === 'string' ? rawContent.trim() : '';
        const usage = calculateSubqSpendUsd(data?.usage, imageCount);
        const latencyMs = Date.now() - startedAt;

        const responseModel = sanitizeSubqModel(data?.model || model);

        if (!content) {
          return {
            ok: false,
            engine: 'subq',
            modelUsed: responseModel,
            statusCode: resp.status,
            latencyMs,
            content: '',
            usage,
            fallbackUsed: false,
            errorMessage: 'SubQ Savant returned an empty response content.',
          };
        }

        if (options.jsonSchema) {
          try {
            const parsed = JSON.parse(stripJsonCodeFences(content)) as T;
            return {
              ok: true,
              engine: 'subq',
              modelUsed: responseModel,
              statusCode: resp.status,
              latencyMs,
              content,
              parsed,
              usage,
              fallbackUsed: false,
            };
          } catch (parseErr) {
            return {
              ok: false,
              engine: 'subq',
              modelUsed: responseModel,
              statusCode: 502,
              latencyMs,
              content,
              usage,
              fallbackUsed: false,
              errorMessage: `SubQ Savant returned malformed JSON: ${
                parseErr instanceof Error ? parseErr.message : 'parse error'
              }`,
            };
          }
        }

        return {
          ok: true,
          engine: 'subq',
          modelUsed: responseModel,
          statusCode: resp.status,
          latencyMs,
          content,
          usage,
          fallbackUsed: false,
        };
      }

      // Non-2xx from SubQ
      let upstreamMsg = `SubQ HTTP ${resp.status}`;
      try {
        const errBody = (await resp.json()) as { error?: { message?: string }; message?: string };
        if (errBody?.error?.message) upstreamMsg = errBody.error.message;
        else if (errBody?.message) upstreamMsg = errBody.message;
      } catch {
        // ignore JSON parse failure on error body
      }

      if (!shouldFallbackStatus(resp.status)) {
        return {
          ok: false,
          engine: 'subq',
          modelUsed: model,
          statusCode: resp.status,
          latencyMs: Date.now() - startedAt,
          content: '',
          usage: emptyUsage(),
          fallbackUsed: false,
          errorMessage: upstreamMsg,
        };
      }

      fallbackReason = `SubQ returned ${resp.status}: ${upstreamMsg}`;
    } catch (err) {
      fallbackReason =
        err instanceof Error && err.name === 'AbortError'
          ? 'SubQ request timed out'
          : `SubQ network error: ${err instanceof Error ? err.message : 'unknown'}`;
      subqStatusCode = 504;
    } finally {
      clearTimeout(timer);
    }
  } else {
    fallbackReason = 'SUBQ_API_KEY is not configured on the server.';
    subqStatusCode = 503;
  }

  // Automatic fallback ONLY when SUBQ_API_KEY is missing or SubQ returned 402/429/5xx/network error
  if (geminiKey) {
    try {
      const fb = options.geminiFallbackImpl || runGeminiFallback;
      const result = await fb({
        messages: options.messages,
        jsonSchema: options.jsonSchema,
        apiKey: geminiKey,
      });
      const latencyMs = Date.now() - startedAt;

      if (options.jsonSchema) {
        try {
          const parsed = JSON.parse(stripJsonCodeFences(result.content)) as T;
          return {
            ok: true,
            engine: 'gemini_fallback',
            modelUsed: result.modelUsed,
            statusCode: 200,
            latencyMs,
            content: result.content,
            parsed,
            usage: result.usage,
            fallbackUsed: true,
            fallbackReason,
          };
        } catch (parseErr) {
          return {
            ok: false,
            engine: 'gemini_fallback',
            modelUsed: result.modelUsed,
            statusCode: 502,
            latencyMs,
            content: result.content,
            usage: result.usage,
            fallbackUsed: true,
            fallbackReason,
            errorMessage: `Gemini fallback returned invalid JSON: ${
              parseErr instanceof Error ? parseErr.message : 'parse error'
            }`,
          };
        }
      }

      return {
        ok: true,
        engine: 'gemini_fallback',
        modelUsed: result.modelUsed,
        statusCode: 200,
        latencyMs,
        content: result.content,
        usage: result.usage,
        fallbackUsed: true,
        fallbackReason,
      };
    } catch (fbErr) {
      return {
        ok: false,
        engine: 'none',
        modelUsed: model,
        statusCode: subqStatusCode || 503,
        latencyMs: Date.now() - startedAt,
        content: '',
        usage: emptyUsage(),
        fallbackUsed: true,
        fallbackReason,
        errorMessage: `${fallbackReason} Gemini fallback also failed: ${
          fbErr instanceof Error ? fbErr.message : 'unknown error'
        }`,
      };
    }
  }

  return {
    ok: false,
    engine: 'none',
    modelUsed: model,
    statusCode: subqStatusCode || 503,
    latencyMs: Date.now() - startedAt,
    content: '',
    usage: emptyUsage(),
    fallbackUsed: false,
    fallbackReason,
    errorMessage: subqKey
      ? `${fallbackReason} (No GEMINI_API_KEY fallback configured.)`
      : 'SUBQ_API_KEY is not configured in server environment variables. Set SUBQ_API_KEY to enable SubQ Savant.',
  };
}

export async function testSubqConnection(options?: {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
}): Promise<SubqTestConnectionResult> {
  const startedAt = Date.now();
  const env = options?.env || process.env;
  const fetchImpl = options?.fetchImpl || fetch;
  const subqKey = (env.SUBQ_API_KEY || '').trim();
  const fallbackAvailable = Boolean((env.GEMINI_API_KEY || '').trim());
  const model = resolveSubqModel(env);

  if (!subqKey) {
    return {
      ok: false,
      engine: 'subq',
      model,
      statusCode: 503,
      latencyMs: Date.now() - startedAt,
      replyPreview: '',
      errorMessage: 'SUBQ_API_KEY is not set on the server. Add SUBQ_API_KEY in your environment settings.',
      fallbackAvailable,
    };
  }

  const payload = buildSubqPayload({
    model,
    reasoningEffort: 'low',
    messages: [
      { role: 'system', content: 'You are a concise health-check responder. Reply in under 8 words.' },
      { role: 'user', content: 'Confirm GATE 2027 SubQ Savant link is online.' },
    ],
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 20_000);
  try {
    const resp = await fetchImpl(SUBQ_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${subqKey}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;

    if (!resp.ok) {
      let msg = `HTTP ${resp.status}`;
      try {
        const body = (await resp.json()) as { error?: { message?: string }; message?: string };
        if (body?.error?.message) msg = body.error.message;
        else if (body?.message) msg = body.message;
      } catch {
        // ignore
      }
      return {
        ok: false,
        engine: 'subq',
        model,
        statusCode: resp.status,
        latencyMs,
        replyPreview: '',
        errorMessage: msg,
        fallbackAvailable,
      };
    }

    const data = (await resp.json()) as {
      model?: string;
      choices?: Array<{ message?: { content?: string | null } }>;
    };
    const reply = (data?.choices?.[0]?.message?.content || '').trim();
    return {
      ok: true,
      engine: 'subq',
      model: sanitizeSubqModel(data?.model || model),
      statusCode: resp.status,
      latencyMs,
      replyPreview: reply.slice(0, 120) || 'Online',
      fallbackAvailable,
    };
  } catch (err) {
    return {
      ok: false,
      engine: 'subq',
      model,
      statusCode: 504,
      latencyMs: Date.now() - startedAt,
      replyPreview: '',
      errorMessage:
        err instanceof Error && err.name === 'AbortError'
          ? 'Connection timed out after 20s'
          : err instanceof Error
          ? err.message
          : 'Network error',
      fallbackAvailable,
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface SubqRawUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
    image_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
  };
}

export type ParsedSubqSseEvent =
  | { kind: 'done' }
  | { kind: 'delta'; text: string; model?: string; usage?: SubqRawUsage }
  | { kind: 'meta'; model?: string; usage?: SubqRawUsage }
  | { kind: 'ignore' };

/**
 * Pure SSE line parser for SubQ Savant chat completions stream.
 * Strictly ignores `delta.reasoning` / `delta.reasoning_content` and ONLY surfaces `delta.content`.
 */
export function parseSubqSseDataLine(rawLine: string): ParsedSubqSseEvent {
  const line = rawLine.trim();
  if (!line || line.startsWith(':')) return { kind: 'ignore' };
  if (!line.startsWith('data:')) return { kind: 'ignore' };

  const dataStr = line.slice(5).trim();
  if (!dataStr) return { kind: 'ignore' };
  if (dataStr === '[DONE]') return { kind: 'done' };

  try {
    const parsed = JSON.parse(dataStr) as {
      model?: string;
      usage?: SubqRawUsage;
      choices?: Array<{
        delta?: {
          content?: string | null;
          reasoning?: unknown;
          reasoning_content?: unknown;
        };
      }>;
    };

    const deltaContent = parsed?.choices?.[0]?.delta?.content;
    if (typeof deltaContent === 'string' && deltaContent.length > 0) {
      return {
        kind: 'delta',
        text: deltaContent,
        model: parsed.model,
        usage: parsed.usage,
      };
    }

    if (parsed?.usage || parsed?.model) {
      return {
        kind: 'meta',
        model: parsed.model,
        usage: parsed.usage,
      };
    }
  } catch {
    // Ignore malformed or partial keepalive JSON lines
  }

  return { kind: 'ignore' };
}

export interface SubqStreamOptions {
  messages: SubqChatMessage[];
  reasoningEffort?: SubqReasoningEffort;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStatus?: (status: 'thinking') => void;
  onDelta: (text: string) => void;
  onDone: (meta: {
    engine: 'subq' | 'gemini_fallback';
    modelUsed: string;
    latencyMs: number;
    usage: SubqUsageMetrics;
    fallbackUsed: boolean;
  }) => void;
  onError: (message: string, statusCode?: number) => void;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  geminiFallbackImpl?: (opts: {
    messages: SubqChatMessage[];
    apiKey: string;
  }) => Promise<{ content: string; modelUsed: string; usage: SubqUsageMetrics }>;
}

function estimatePromptTokens(messages: SubqChatMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === 'string') {
      chars += m.content.length;
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === 'text') chars += p.text.length;
      }
    }
  }
  return Math.max(1, Math.ceil(chars / 4));
}

export async function streamSubqSavant(options: SubqStreamOptions): Promise<void> {
  const startedAt = Date.now();
  const env = options.env || process.env;
  const fetchImpl = options.fetchImpl || fetch;
  const subqKey = (env.SUBQ_API_KEY || '').trim();
  const geminiKey = (env.GEMINI_API_KEY || '').trim();
  const model = resolveSubqModel(env);
  const imageCount = countImageParts(options.messages);

  options.onStatus?.('thinking');

  let fallbackReason: string | undefined;
  let subqStatusCode = 0;
  let emittedVisibleChars = 0;

  if (subqKey) {
    const payload = {
      ...buildSubqPayload({
        model,
        messages: options.messages,
        reasoningEffort: options.reasoningEffort,
      }),
      stream: true,
    };

    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? (options.reasoningEffort === 'high' ? 150_000 : 90_000);
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onExternalAbort = () => controller.abort();
    options.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const resp = await fetchImpl(SUBQ_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          Authorization: `Bearer ${subqKey}`,
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      subqStatusCode = resp.status;

      if (resp.ok && resp.body) {
        const reader = resp.body.getReader();
        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let sawDone = false;
        let finalModel = model;
        let rawUsage: SubqRawUsage | undefined;

        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() ?? '';

            for (const line of lines) {
              const ev = parseSubqSseDataLine(line);
              if (ev.kind === 'done') {
                sawDone = true;
                break;
              } else if (ev.kind === 'delta') {
                if (ev.model) finalModel = sanitizeSubqModel(ev.model);
                if (ev.usage) rawUsage = ev.usage;
                emittedVisibleChars += ev.text.length;
                options.onDelta(ev.text);
              } else if (ev.kind === 'meta') {
                if (ev.model) finalModel = sanitizeSubqModel(ev.model);
                if (ev.usage) rawUsage = ev.usage;
              }
            }
            if (sawDone) break;
          }

          // Flush any trailing line left in buffer when stream ends
          if (!sawDone && buffer.trim()) {
            const ev = parseSubqSseDataLine(buffer);
            if (ev.kind === 'done') {
              sawDone = true;
            } else if (ev.kind === 'delta') {
              if (ev.model) finalModel = sanitizeSubqModel(ev.model);
              if (ev.usage) rawUsage = ev.usage;
              emittedVisibleChars += ev.text.length;
              options.onDelta(ev.text);
            } else if (ev.kind === 'meta') {
              if (ev.model) finalModel = sanitizeSubqModel(ev.model);
              if (ev.usage) rawUsage = ev.usage;
            }
          }
        } finally {
          reader.releaseLock();
        }

        if (options.signal?.aborted) {
          return;
        }

        if (!sawDone) {
          options.onError(
            'The response stream ended before finishing. Tap Retry to get the complete answer.',
            502
          );
          return;
        }

        if (emittedVisibleChars === 0) {
          options.onError('No answer text was received. Tap Retry to try again.', 502);
          return;
        }

        const usage = rawUsage
          ? calculateSubqSpendUsd(rawUsage, imageCount)
          : calculateSubqSpendUsd(
              {
                prompt_tokens: estimatePromptTokens(options.messages) + imageCount * 1024,
                completion_tokens: Math.max(1, Math.ceil(emittedVisibleChars / 4)),
              },
              imageCount
            );

        options.onDone({
          engine: 'subq',
          modelUsed: finalModel,
          latencyMs: Date.now() - startedAt,
          usage,
          fallbackUsed: false,
        });
        return;
      }

      // Non-2xx from SubQ
      let upstreamMsg = `HTTP ${resp.status}`;
      try {
        const errBody = (await resp.json()) as { error?: { message?: string }; message?: string };
        if (errBody?.error?.message) upstreamMsg = errBody.error.message;
        else if (errBody?.message) upstreamMsg = errBody.message;
      } catch {
        // ignore JSON parse errors
      }

      if (!shouldFallbackStatus(resp.status)) {
        options.onError(upstreamMsg, resp.status);
        return;
      }
      fallbackReason = `Primary engine returned ${resp.status}: ${upstreamMsg}`;
    } catch (err) {
      if (options.signal?.aborted) {
        return;
      }
      if (emittedVisibleChars > 0) {
        options.onError(
          'Connection dropped mid-answer. Tap Retry to generate the complete explanation.',
          502
        );
        return;
      }
      fallbackReason =
        err instanceof Error && err.name === 'AbortError'
          ? 'Request timed out'
          : err instanceof Error
          ? err.message
          : 'Network error';
      subqStatusCode = 504;
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onExternalAbort);
    }
  } else {
    fallbackReason = 'Primary tutor engine is not configured on the server.';
    subqStatusCode = 503;
  }

  // Automatic Gemini fallback ONLY when SUBQ_API_KEY is missing or SubQ returned 402/429/5xx/network error before streaming
  if (geminiKey && emittedVisibleChars === 0 && !options.signal?.aborted) {
    try {
      const fb = options.geminiFallbackImpl || runGeminiFallback;
      const result = await fb({
        messages: options.messages,
        apiKey: geminiKey,
      });
      if (options.signal?.aborted) return;
      if (result.content) {
        options.onDelta(result.content);
        options.onDone({
          engine: 'gemini_fallback',
          modelUsed: result.modelUsed,
          latencyMs: Date.now() - startedAt,
          usage: result.usage,
          fallbackUsed: true,
        });
        return;
      }
    } catch {
      // fall through to clean error below
    }
  }

  options.onError(
    fallbackReason || 'Unable to reach the GATE tutor right now. Please tap Retry.',
    subqStatusCode || 503
  );
}
