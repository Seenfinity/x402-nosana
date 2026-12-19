// Pay-per-request access to Nosana's OpenAI-compatible inference API.
//
// Validation runs BEFORE the payment step, so a malformed request gets a free
// 400 instead of a 402. After payment is verified, the request is forwarded to
// Nosana. The x402 middleware only settles (charges) when this handler returns
// a 2xx, so if Nosana fails the caller is not charged.

import type { Context, MiddlewareHandler } from "hono";
import type { Config } from "./config.js";

export interface ChatRequest {
  model: string;
  messages: unknown[];
  max_tokens?: number;
  max_completion_tokens?: number;
  stream?: boolean;
  [key: string]: unknown;
}

type ValidationResult = { ok: true; body: ChatRequest } | { ok: false; error: string };

export function validateChatRequest(raw: unknown, maxTokens: number): ValidationResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, error: "Body must be a JSON object." };
  const body = raw as ChatRequest;
  if (typeof body.model !== "string" || !body.model.trim()) return { ok: false, error: '"model" is required.' };
  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { ok: false, error: '"messages" must be a non-empty array.' };
  }
  if (body.stream === true) {
    return { ok: false, error: "Streaming is not supported yet. Send the request without \"stream\": true." };
  }
  const n = typeof body.n === "number" ? body.n : 1;
  if (n !== 1) return { ok: false, error: '"n" must be 1.' };
  for (const field of ["max_tokens", "max_completion_tokens"] as const) {
    const value = body[field];
    if (value === undefined) continue;
    if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
      return { ok: false, error: `"${field}" must be a positive integer.` };
    }
    if (value > maxTokens) return { ok: false, error: `"${field}" can be at most ${maxTokens} on this gateway.` };
  }
  return { ok: true, body };
}

/** Rejects bad requests for free, before the x402 middleware asks for payment. */
export function validateInference(config: Config): MiddlewareHandler {
  return async (c, next) => {
    const length = Number(c.req.header("content-length") ?? "0");
    if (length > config.inferenceMaxBodyBytes) {
      return c.json({ error: `Request body is larger than ${config.inferenceMaxBodyBytes} bytes.` }, 413);
    }
    const text = await c.req.text();
    if (Buffer.byteLength(text) > config.inferenceMaxBodyBytes) {
      return c.json({ error: `Request body is larger than ${config.inferenceMaxBodyBytes} bytes.` }, 413);
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return c.json({ error: "Body must be valid JSON." }, 400);
    }
    const result = validateChatRequest(raw, config.inferenceMaxTokens);
    if (!result.ok) return c.json({ error: result.error }, 400);
    c.set("chatRequest", result.body);
    return next();
  };
}

export function inferenceHandler(config: Config, fetchImpl: typeof fetch = fetch) {
  return async (c: Context) => {
    const request = c.get("chatRequest") as ChatRequest;
    // Cap the output so the flat price always covers the cost.
    const upstreamBody: ChatRequest = { ...request, stream: false };
    if (upstreamBody.max_tokens === undefined && upstreamBody.max_completion_tokens === undefined) {
      upstreamBody.max_tokens = config.inferenceMaxTokens;
    }

    let upstream: Response;
    try {
      upstream = await fetchImpl(`${config.inferenceBaseUrl}/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${config.nosanaApiKey}` },
        body: JSON.stringify(upstreamBody),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      console.error("[inference] upstream request failed:", (error as Error).message);
      return c.json({ error: "Nosana inference is unreachable. You were not charged." }, 502);
    }

    const text = await upstream.text();
    if (!upstream.ok) {
      console.error(`[inference] upstream returned ${upstream.status}`);
      // Pass through 4xx (bad model, etc.); report upstream 5xx as 502. Either way, no charge.
      const status = upstream.status >= 500 ? 502 : upstream.status;
      return c.json({ error: "Nosana inference returned an error. You were not charged.", upstream: safeJson(text) }, status as 400);
    }
    return c.body(text, 200, { "content-type": "application/json" });
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text.slice(0, 500);
  }
}
