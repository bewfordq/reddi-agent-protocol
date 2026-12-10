import { token } from "@/lib/mcp-connector/oauth";
import { connectLimited, connectorRuntime, OAUTH_JSON_HEADERS, readFields } from "@/lib/mcp-connector/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The connector's token endpoint (#1378): authorization_code with PKCE, and rotating refresh tokens. */
export async function POST(request: Request) {
  const limited = await connectLimited(request, "server");
  if (limited) return limited;
  const rt = connectorRuntime(request);
  if (!rt.ok) return rt.response;
  const form = await readFields(request);
  if (!form) return Response.json({ error: "invalid_request", error_description: "Send the token request as a form." }, { status: 400, headers: OAUTH_JSON_HEADERS });
  const result = await token(form, rt.deps);
  return Response.json(result.body, { status: result.ok ? 200 : result.status, headers: OAUTH_JSON_HEADERS });
}
