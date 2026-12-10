import { revokeToken } from "@/lib/mcp-connector/oauth";
import { connectLimited, connectorRuntime, OAUTH_JSON_HEADERS, readFields } from "@/lib/mcp-connector/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** RFC 7009: a chat app ends its connection. Answers 200 whether or not the token was known. */
export async function POST(request: Request) {
  const limited = await connectLimited(request, "server");
  if (limited) return limited;
  const rt = connectorRuntime(request);
  if (!rt.ok) return rt.response;
  const form = await readFields(request);
  if (form) await revokeToken(form, rt.deps);
  return new Response(null, { status: 200, headers: OAUTH_JSON_HEADERS });
}
