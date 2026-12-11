/**
 * The model behind the provider: any server that speaks the OpenAI chat
 * completions API (OpenRouter, a hosted API, a local Ollama or vLLM), or
 * Claude through the Anthropic API.
 */
import Anthropic from "@anthropic-ai/sdk";
import { mockDecision } from "./decision.js";

export interface UpstreamMessage {
  role: string;
  content: string;
}

/**
 * Who pays for a call, as the handler verified it before the model is asked:
 * a pooled Budget (its address and which opening of it), a session lock or a
 * single-call lock (the escrow and the slot it was locked in).
 */
export interface UpstreamCaller {
  payment: "budget" | "session" | "lock";
  /** The Budget's address, or the lock's escrow. */
  account: string;
  /** The Budget's or the lock's `created_slot`: an address can be used again later. */
  createdSlot: string;
  payer: string;
}

export interface UpstreamRequest {
  model: string;
  messages: UpstreamMessage[];
  temperature?: number;
  max_tokens: number;
  /** Set by the handler on every paid call. A chat model ignores it; media jobs are kept per caller. */
  caller?: UpstreamCaller;
  /** Constrained output for a decision call (`{ type: "json_schema", ... }`). Sent to OpenAI-compatible servers; Claude is checked by the kit instead. */
  response_format?: Record<string, unknown>;
}

export interface Upstream {
  /** Resolves with the upstream's JSON answer. Rejects when there is no usable answer. */
  createChatCompletion(request: UpstreamRequest): Promise<Record<string, unknown>>;
  /**
   * True for a call that does no model work (a media job's status or collect).
   * Such a Budget call is not turned away by `capacity.busyCheck`: the GPU is
   * busy with the very job the buyer is asking about.
   */
  light?(messages: UpstreamMessage[]): boolean;
}

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class UpstreamError extends Error {
  /** The model's HTTP status, when it answered with one. 429 means it is rate limited. */
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "UpstreamError";
    if (status !== undefined) this.status = status;
  }
}

/**
 * OpenAI's own API refuses `max_tokens` on its current models (400) and takes
 * `max_completion_tokens`; other OpenAI-compatible servers keep `max_tokens`.
 */
export function openAiBody(baseUrl: string, request: UpstreamRequest): Record<string, unknown> {
  let host = "";
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    // Not a URL: send the request as it is.
  }
  // Who pays is the kit's business, not the model server's.
  const { caller: _caller, ...sent } = request;
  if (host !== "api.openai.com") return { ...sent, stream: false };
  const { max_tokens, ...rest } = sent;
  return { ...rest, max_completion_tokens: max_tokens, stream: false };
}

/**
 * The provider itself turns the request down (a job over its limits, a task
 * that is not ready), as opposed to a model that failed. The handler passes
 * `code` and the message on to the buyer with `status`, charges nothing, and
 * does not count it against the model.
 */
export class UpstreamRefusal extends UpstreamError {
  readonly code: string;
  readonly retryAfterSeconds?: number;
  constructor(status: number, code: string, message: string, retryAfterSeconds?: number) {
    super(message, status);
    this.name = "UpstreamRefusal";
    this.code = code;
    if (retryAfterSeconds !== undefined) this.retryAfterSeconds = retryAfterSeconds;
  }
}

export function createOpenAiCompatibleUpstream(options: { baseUrl: string; apiKey?: string; timeoutMs?: number; fetchImpl?: FetchLike }): Upstream {
  const fetchImpl = options.fetchImpl ?? (fetch as unknown as FetchLike);
  return {
    async createChatCompletion(request) {
      let response: Awaited<ReturnType<FetchLike>>;
      try {
        response = await fetchImpl(`${options.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", ...(options.apiKey ? { authorization: `Bearer ${options.apiKey}` } : {}) },
          body: JSON.stringify(openAiBody(options.baseUrl, request)),
          signal: AbortSignal.timeout(options.timeoutMs ?? 120_000),
        });
      } catch {
        // The cause is not passed on: it can carry the request, key included.
        throw new UpstreamError("the model could not be reached");
      }
      if (!response.ok) throw new UpstreamError(`the model answered with status ${response.status}`, response.status);
      let body: unknown;
      try {
        body = await response.json();
      } catch {
        throw new UpstreamError("the model's answer was not JSON");
      }
      const choices = (body as { choices?: unknown } | null)?.choices;
      if (!body || typeof body !== "object" || !Array.isArray(choices) || choices.length === 0) throw new UpstreamError("the model returned no answer");
      return body as Record<string, unknown>;
    },
  };
}

/** A canned answer with a usage report, for trying the payment flow without a model. */
export function createMockUpstream(): Upstream {
  return {
    async createChatCompletion(request) {
      const last = [...request.messages].reverse().find((m) => m.role === "user")?.content ?? "";
      // A decision call gets a valid answer (the first label, false, the range's low end), so the whole flow can be tried.
      const schema = (request.response_format?.json_schema as { schema?: unknown } | undefined)?.schema;
      const content = schema !== undefined ? JSON.stringify(mockDecision(schema)) : `Mock answer from ${request.model}. You said: ${last.slice(0, 200)}`;
      const promptTokens = request.messages.reduce((total, m) => total + Math.ceil(m.content.length / 4), 0);
      return {
        id: "chatcmpl-mock",
        object: "chat.completion",
        model: request.model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: promptTokens, completion_tokens: Math.min(request.max_tokens, Math.ceil(content.length / 4)), total_tokens: 0 },
      };
    },
  };
}

/** How much thinking a Claude model does before it answers. "off" maps to what the model accepts. */
export type ClaudeThinking = "adaptive" | "off";
export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

/** The part of the Anthropic client this upstream uses, so tests can stand in for it. */
export interface AnthropicMessagesLike {
  messages: { create(body: Anthropic.MessageCreateParamsNonStreaming, options?: { timeout?: number }): Promise<Anthropic.Message> };
}

/** Web search for a Claude provider: at most `maxUses` searches a call, each billed as `outputTokensPerSearch` output tokens. */
export interface WebSearchConfig {
  maxUses: number;
  outputTokensPerSearch: number;
  /** Input tokens the quote counts for each search's results (the upstream itself bills what the API reports). */
  inputTokensPerSearch: number;
}

/** The fewest output tokens left for the answer itself once searches are reserved. */
export const MIN_ANSWER_TOKENS = 256;
/** A search turn the API pauses is continued at most this many times. */
const MAX_CONTINUATIONS = 3;

/**
 * Claude through the Anthropic Messages API. The answer comes back in the
 * chat completions shape the handler reads, with usage counting every input
 * token (cache reads and writes included) and every output token (thinking
 * included), so the buyer is charged for what the model was paid for.
 *
 * With `webSearch` the model may search the web. Each search's price is
 * reserved out of the call's output limit before the model is asked (fewer
 * searches are offered when the limit is small), and the searches it made are
 * added to the output tokens, so the bill stays within the buyer's maximum.
 * The sources it cited are listed after the answer.
 */
export function createAnthropicUpstream(options: { apiKey?: string; timeoutMs?: number; effort?: ClaudeEffort; thinking?: ClaudeThinking; webSearch?: WebSearchConfig; client?: AnthropicMessagesLike }): Upstream {
  const client: AnthropicMessagesLike = options.client ?? new Anthropic({ ...(options.apiKey ? { apiKey: options.apiKey } : {}), maxRetries: 1 });
  return {
    async createChatCompletion(request) {
      const system = request.messages.filter((m) => m.role === "system").map((m) => m.content).join("\n\n");
      const messages: Anthropic.MessageParam[] = request.messages
        .filter((m) => m.role !== "system")
        .map((m) => ({ role: m.role === "assistant" ? "assistant" : "user", content: m.content }));
      const thinking = claudeThinking(request.model, options.thinking);
      const search = options.webSearch;
      const perSearch = search?.outputTokensPerSearch ?? 0;
      const searchesOffered = !search ? 0 : perSearch === 0 ? search.maxUses : Math.max(0, Math.min(search.maxUses, Math.floor((request.max_tokens - MIN_ANSWER_TOKENS) / perSearch)));
      const answerTokens = request.max_tokens - searchesOffered * perSearch;
      const call = async (turns: Anthropic.MessageParam[], maxTokens: number, maxUses: number) => {
        try {
          return await client.messages.create(
            {
              model: request.model,
              max_tokens: maxTokens,
              ...(system ? { system } : {}),
              messages: turns,
              ...(thinking ? { thinking } : {}),
              ...(options.effort ? { output_config: { effort: options.effort } } : {}),
              ...(maxUses > 0 ? { tools: [{ type: "web_search_20260318", name: "web_search", max_uses: maxUses }] } : {}),
            },
            { timeout: options.timeoutMs ?? 120_000 },
          );
        } catch (error) {
          // Only the status is passed on: the error can carry the request, key included.
          if (error instanceof Anthropic.APIError && typeof error.status === "number") throw new UpstreamError(`the model answered with status ${error.status}`, error.status);
          throw new UpstreamError("the model could not be reached");
        }
      };

      let message = await call(messages, answerTokens, searchesOffered);
      const parts: Anthropic.ContentBlock[] = [...message.content];
      let input = promptTokensOf(message.usage);
      let output = message.usage.output_tokens;
      let searches = searchesOf(message.usage);
      // A long search turn can come back paused; it is continued with what is left of the limits.
      for (let n = 0; message.stop_reason === "pause_turn" && n < MAX_CONTINUATIONS; n++) {
        const tokensLeft = answerTokens - output;
        const searchesLeft = searchesOffered - searches;
        if (tokensLeft < 1 || searchesLeft < 1) break;
        message = await call([...messages, { role: "assistant", content: parts as Anthropic.ContentBlockParam[] }], tokensLeft, searchesLeft);
        parts.push(...message.content);
        input += promptTokensOf(message.usage);
        output += message.usage.output_tokens;
        searches += searchesOf(message.usage);
      }
      if (message.stop_reason === "refusal") throw new UpstreamError("the model declined to answer");
      let content = parts.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");
      if (!content) throw new UpstreamError("the model returned no answer");
      const sources = citedSources(parts);
      if (sources.length > 0) content += `\n\nSources:\n${sources.map((s) => `- ${s.title ? `${s.title}: ` : ""}${s.url}`).join("\n")}`;
      // Never bill more searches than were offered, whatever the API reports.
      const completion = output + Math.min(searches, searchesOffered) * perSearch;
      return {
        id: message.id,
        object: "chat.completion",
        model: message.model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: message.stop_reason === "max_tokens" || message.stop_reason === "pause_turn" ? "length" : "stop" }],
        usage: { prompt_tokens: input, completion_tokens: completion, total_tokens: input + completion, ...(search ? { web_search_requests: searches } : {}) },
      };
    },
  };
}

function promptTokensOf(usage: Anthropic.Usage): number {
  return usage.input_tokens + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0);
}

function searchesOf(usage: Anthropic.Usage): number {
  const n = usage.server_tool_use?.web_search_requests;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
}

/** The web pages the answer cites, once each, in the order first cited. */
function citedSources(blocks: Anthropic.ContentBlock[]): Array<{ url: string; title: string | null }> {
  const seen = new Map<string, string | null>();
  for (const block of blocks) {
    if (block.type !== "text" || !block.citations) continue;
    for (const c of block.citations) {
      if (c.type !== "web_search_result_location" || !/^https?:\/\//.test(c.url) || seen.has(c.url)) continue;
      seen.set(c.url, c.title ? c.title.replace(/\s+/g, " ").trim().slice(0, 200) : null);
    }
  }
  return [...seen].map(([url, title]) => ({ url, title }));
}

/** Thinking off is spelled differently per model, and Opus 5.5 cannot turn it off (lower the effort instead). */
function claudeThinking(model: string, thinking: ClaudeThinking | undefined): Anthropic.ThinkingConfigParam | undefined {
  if (thinking !== "off") return undefined;
  if (model.startsWith("claude-opus-5-5")) return undefined;
  if (model.startsWith("claude-sonnet-5-5")) return { type: "between_tools" };
  return { type: "disabled" };
}
