import { judgeStore } from "@/lib/budget/judge/store";
import { ensureListedProviders } from "@/lib/budget/listed-runtime";
import { budgetStatus } from "@/lib/budget/page";
import { budgetProviderDirectory } from "@/lib/budget/providers";
import { budgetRateLimited, supabaseCounter } from "@/lib/budget/rate-limit";
import { relayBudgetCall } from "@/lib/budget/relay";
import { appRelayDeps } from "@/lib/budget/relay-runtime";
import { budgetTokenForMint } from "@/lib/budget/network";
import { BUDGET_NETWORK, BUDGET_PROGRAM_ID, budgetChain, budgetGate } from "@/lib/budget/runtime";
import type { SpenderRecord } from "@/lib/budget/store";
import { handleMcp } from "@/lib/mcp-connector/mcp";
import { resolveAccess, splitBudgetKey } from "@/lib/mcp-connector/oauth";
import { connectorRuntime } from "@/lib/mcp-connector/runtime";
import type { ToolDeps } from "@/lib/mcp-connector/tools";
import { rateLimited } from "@/lib/try/http";
import { createHash, timingSafeEqual } from "crypto";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const counter = supabaseCounter(BUDGET_NETWORK);
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };

function unauthorized(origin: string, error?: "invalid_token"): Response {
  const challenge = [`Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"`, `scope="budget"`, ...(error ? [`error="${error}"`] : [])].join(", ");
  return new Response(JSON.stringify({ error: { code: error ?? "connector_token_required", message: "Connect RAP in your chat app first; it signs in through the Budget connect page." } }), {
    status: 401,
    headers: { ...JSON_HEADERS, "www-authenticate": challenge },
  });
}

function secretMatches(record: SpenderRecord, secret: string): boolean {
  if (!record.agentSecretSha256) return false;
  const a = createHash("sha256").update(secret).digest();
  const b = Buffer.from(record.agentSecretSha256, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The chat-app connector's MCP endpoint (#1378): Streamable HTTP, stateless,
 * JSON answers. A chat app sends its RAP access token (from the connect
 * page's OAuth sign-in); a command-line agent may send its Budget key itself,
 * as it would to the relay. Either way the key reaches only the relay, in
 * memory, for one call.
 */
export async function POST(request: Request) {
  const rt = connectorRuntime(request);
  if (!rt.ok) return rt.response;
  const { deps } = rt;
  const limited = rateLimited(request, "call");
  if (limited) return limited;

  const auth = request.headers.get("authorization")?.trim() ?? "";
  const bearer = auth.replace(/^Bearer\s+/i, "");
  if (!bearer || bearer === auth) return unauthorized(deps.origin);

  let budgetKey: string;
  let connection: ToolDeps["connection"];
  if (bearer.startsWith("rapc_at_")) {
    const access = await resolveAccess(bearer, deps);
    if (!access.ok) return access.code === "store_unavailable" ? Response.json({ error: { code: access.code, message: access.message } }, { status: 503, headers: JSON_HEADERS }) : unauthorized(deps.origin, "invalid_token");
    budgetKey = access.budgetKey;
    connection = { record: access.connection, accessToken: bearer, store: deps.store, serverSecret: deps.serverSecret };
  } else if (splitBudgetKey(bearer)) {
    budgetKey = bearer;
  } else {
    return unauthorized(deps.origin, "invalid_token");
  }
  const key = splitBudgetKey(budgetKey)!;
  // The Budget directory below may name independent providers (#1373): read them first.
  await ensureListedProviders();

  let message: unknown;
  try {
    const text = await request.text();
    if (Buffer.byteLength(text, "utf8") > 64_000) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "The message is too large." } }, { status: 413, headers: JSON_HEADERS });
    message = JSON.parse(text);
  } catch {
    return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Send a JSON-RPC message." } }, { status: 400, headers: JSON_HEADERS });
  }

  let spender: Promise<SpenderRecord | undefined> | undefined;
  const readSpender = () =>
    (spender ??= deps.custody.byId(key.id).then((r) => (r && r.network === BUDGET_NETWORK && secretMatches(r, key.agentSecret) ? r : undefined)));
  const origin = new URL(request.url).origin;
  const tools = (): ToolDeps => ({
    ...(connection ? { connection } : {}),
    budgetKey,
    spender: readSpender,
    providers: (record) => {
      const token = budgetTokenForMint(record.network, record.mint ?? null);
      return token ? budgetProviderDirectory(process.env).filter((p) => record.expectedPayees.includes(p.payee) && p.token === token) : [];
    },
    status: (budget) => budgetStatus(budget, BUDGET_PROGRAM_ID, budgetChain()),
    relay: async (bodyText) => {
      const receipts = judgeStore(process.env, BUDGET_NETWORK);
      if (!receipts && BUDGET_NETWORK === "solana-mainnet-beta") {
        return { status: 503, headers: { "x-rap-budget-charged": "false" }, bodyText: JSON.stringify({ error: { code: "judge_store_not_configured", message: "Budget calls are paused on this server while its receipt store is set up. Nothing was spent." } }) };
      }
      return relayBudgetCall({ key: budgetKey, bodyText, caller: `mcp:${connection ? connection.record.clientName.slice(0, 60) : "key"}` }, appRelayDeps(origin, deps.custody, receipts));
    },
  });

  const reply = await handleMcp(message, tools, {
    beforeCall: async () => {
      // The relay's own gate (rate limits per key and address, the cluster check), then the connection's slower limit.
      const gated = await budgetGate(request, "chat", { key: key.id });
      if (gated) {
        const body = (await gated.json().catch(() => ({}))) as { error?: { code?: string; message?: string } };
        return { code: body.error?.code ?? "rate_limited", message: body.error?.message ?? "Try again shortly. Nothing was charged." };
      }
      if (connection) {
        const slow = await budgetRateLimited(request, "mcp_call", { network: BUDGET_NETWORK, counter, key: connection.record.id });
        if (slow) return { code: "rate_limited", message: "This app has made 20 paid calls in 10 minutes, the most it may. Nothing was charged; try again in a few minutes." };
      }
      return undefined;
    },
  });
  if (reply.status === 202) return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
  return new Response(JSON.stringify(reply.body), { status: reply.status, headers: JSON_HEADERS });
}

const notAllowed = () => new Response(JSON.stringify({ error: { code: "method_not_allowed", message: "This MCP endpoint answers POST only; it keeps no event stream or session." } }), { status: 405, headers: { ...JSON_HEADERS, allow: "POST" } });
export const GET = notAllowed;
export const DELETE = notAllowed;
