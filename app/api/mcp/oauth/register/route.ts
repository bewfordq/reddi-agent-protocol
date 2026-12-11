import { registerClient } from "@/lib/mcp-connector/clients";
import { connectLimited, connectorRuntime, OAUTH_JSON_HEADERS } from "@/lib/mcp-connector/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** RFC 7591 Dynamic Client Registration for chat apps adding the connector (#1378). */
export async function POST(request: Request) {
  const limited = await connectLimited(request, "server");
  if (limited) return limited;
  const rt = connectorRuntime(request);
  if (!rt.ok) return rt.response;
  let metadata: unknown;
  try {
    const text = await request.text();
    if (text.length > 8192) return Response.json({ error: "invalid_client_metadata", error_description: "The registration is too large." }, { status: 400, headers: OAUTH_JSON_HEADERS });
    metadata = JSON.parse(text);
  } catch {
    return Response.json({ error: "invalid_client_metadata", error_description: "Send the client metadata as JSON." }, { status: 400, headers: OAUTH_JSON_HEADERS });
  }
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
    return Response.json({ error: "invalid_client_metadata", error_description: "Send the client metadata as a JSON object." }, { status: 400, headers: OAUTH_JSON_HEADERS });
  }
  const result = registerClient(metadata as Record<string, unknown>, { serverSecret: rt.deps.serverSecret, env: process.env, nowSeconds: Math.floor(Date.now() / 1000) });
  if (!result.ok) {
    // Logged so an unknown chat app's callback can be added (MCP_EXTRA_REDIRECT_URIS); scheme, host and path only.
    if (result.refusedRedirect) console.warn(`[mcp-connector] refused redirect ${result.refusedRedirect}`);
    return Response.json({ error: result.error, error_description: result.description }, { status: 400, headers: OAUTH_JSON_HEADERS });
  }
  return Response.json(result.response, { status: 201, headers: OAUTH_JSON_HEADERS });
}
