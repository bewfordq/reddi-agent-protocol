import { connectorRuntime, protectedResourceMetadata } from "@/lib/mcp-connector/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** RFC 9728: the chat-app connector's protected resource metadata (#1378), also at its path-suffixed form. */
export function GET(request: Request) {
  const rt = connectorRuntime(request);
  if (!rt.ok) return rt.response;
  return Response.json(protectedResourceMetadata(rt.deps), { headers: { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" } });
}
