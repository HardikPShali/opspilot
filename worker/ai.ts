/**
 * POST /api/ai/postmortem: streams an AI-written, blameless postmortem draft for one incident.
 *
 * The API key lives only in the Worker's environment (a Cloudflare secret), never in the browser.
 * Defaults to Google's free Gemini API tier through its OpenAI-compatible endpoint, and works with
 * any other OpenAI-compatible provider (OpenAI, Azure OpenAI, Groq) by changing AI_BASE_URL.
 */
import { MAX_REQUEST_BYTES, SYSTEM_PROMPT, parseSseChunk, postmortemUserMessage, type PostmortemRequest } from "../lib/ai/postmortem.ts";

export interface AiEnv {
  /** Required. A free Gemini key from Google AI Studio, or any provider's key. `npx wrangler secret put AI_API_KEY` */
  AI_API_KEY?: string;
  /** Optional. Defaults to Gemini's OpenAI-compatible endpoint. */
  AI_BASE_URL?: string;
  /** Optional. Defaults to gemini-flash-latest. */
  AI_MODEL?: string;
  /** Optional, Azure only, e.g. 2024-10-21. */
  AI_API_VERSION?: string;
  /** Older names, still accepted. */
  OPENAI_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_MODEL?: string;
}

export const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } });

function isPostmortemRequest(value: unknown): value is PostmortemRequest {
  const v = value as PostmortemRequest;
  return !!v && typeof v.id === "string" && typeof v.title === "string" && Array.isArray(v.timeline) && Array.isArray(v.actions) && v.timeline.length <= 60 && v.actions.length <= 30;
}

export async function handleAiPostmortem(request: Request, env: AiEnv): Promise<Response> {
  if (request.method !== "POST") return json(405, { error: "Use POST." });
  const apiKey = env.AI_API_KEY || env.OPENAI_API_KEY;
  if (!apiKey) return json(503, { error: "AI drafting is not configured on this deployment." });

  const raw = await request.text();
  if (raw.length > MAX_REQUEST_BYTES) return json(413, { error: "This incident is too large to summarise." });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: "Invalid JSON." });
  }
  if (!isPostmortemRequest(body)) return json(400, { error: "Missing incident details." });
  // Build the prompt up front: a request that passes the shape check but has malformed items
  // must get a clear 400, not crash the function.
  let userMessage: string;
  try {
    userMessage = postmortemUserMessage(body);
  } catch {
    return json(400, { error: "Malformed request." });
  }

  const base = (env.AI_BASE_URL || env.OPENAI_BASE_URL || GEMINI_BASE_URL).replace(/\/$/, "");
  const isAzure = base.includes(".azure.com");
  const isGemini = base.includes("generativelanguage.googleapis.com");
  const url = `${base}/chat/completions${isAzure ? `?api-version=${env.AI_API_VERSION || "2024-10-21"}` : ""}`;
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (isAzure) headers["api-key"] = apiKey;
  else headers.authorization = `Bearer ${apiKey}`;

  const upstream = await fetch(url, {
    method: "POST",
    headers,
    signal: request.signal,
    body: JSON.stringify({
      model: env.AI_MODEL || env.OPENAI_MODEL || "gemini-flash-latest",
      // Gemini models think before answering; keep that short so the token budget goes to the answer.
      ...(isGemini ? { reasoning_effort: "low" } : {}),
      stream: true,
      temperature: 0.2,
      max_tokens: 1100,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: userMessage },
      ],
    }),
  });

  if (!upstream.ok || !upstream.body) {
    // Log the provider's error server-side; never forward it, since it can echo account details.
    console.error("AI postmortem upstream error", upstream.status, await upstream.text().catch(() => ""));
    const status = upstream.status === 429 ? 429 : 502;
    return json(status, { error: status === 429 ? "The AI service is busy. Try again in a minute." : "The AI service did not respond." });
  }

  // Re-stream only the text deltas as plain text, so the client needs no SSE parsing.
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let buffer = "";
  const stream = upstream.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const { text, rest } = parseSseChunk(buffer + decoder.decode(chunk, { stream: true }));
        buffer = rest;
        if (text) controller.enqueue(encoder.encode(text));
      },
      flush(controller) {
        const { text } = parseSseChunk(`${buffer}\n`);
        if (text) controller.enqueue(encoder.encode(text));
      },
    }),
  );

  return new Response(stream, {
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
  });
}
