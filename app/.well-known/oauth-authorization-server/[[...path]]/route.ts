import { authorizationServerMetadata, connectorRuntime } from "@/lib/mcp-connector/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** RFC 8414: the chat-app connector's authorization server metadata (#1378). */
export function GET(request: Request) {
  const rt = connectorRuntime(request);
  if (!rt.ok) return rt.response;
  return Response.json(authorizationServerMetadata(rt.deps), { headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } });
}
