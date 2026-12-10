import { consent, formTokenValid, readAuthorizeRequest } from "@/lib/mcp-connector/oauth";
import { authorizeParams, backToConnect } from "@/lib/mcp-connector/form";
import { connectLimited, connectorRuntime, readFields } from "@/lib/mcp-connector/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const seeOther = (location: string) => new Response(null, { status: 303, headers: { location, "cache-control": "no-store", "referrer-policy": "no-referrer" } });

/**
 * The connect page's form (#1378): the person's Budget key and cap for the
 * chat app the page named. On success, back to the chat app with a code;
 * otherwise back to the page with a result code. The key is never put in
 * an address or a log.
 */
export async function POST(request: Request) {
  const rt = connectorRuntime(request);
  if (!rt.ok) return rt.response;
  const { origin } = rt.deps;
  const fields = (await readFields(request)) ?? {};
  const params = authorizeParams(fields);
  // The form must come from our own page (defence in depth beside the signed form token).
  const site = request.headers.get("sec-fetch-site");
  const from = request.headers.get("origin");
  if ((site && site !== "same-origin") || (from && from !== origin)) return seeOther(backToConnect(origin, params, { error: "cross_site" }));
  if (await connectLimited(request, "form")) return seeOther(backToConnect(origin, params, { error: "rate_limited" }));
  const read = readAuthorizeRequest(params, { serverSecret: rt.deps.serverSecret, resource: rt.deps.resource });
  if (!read.ok) return seeOther(read.kind === "redirect" ? read.redirect : backToConnect(origin, params, {}));
  if (!formTokenValid(fields.form_token, read.request, rt.deps.serverSecret, Math.floor(Date.now() / 1000))) return seeOther(backToConnect(origin, params, { error: "form_expired" }));
  const result = await consent({ request: read.request, key: fields.key, cap: fields.cap }, rt.deps);
  if (!result.ok) return seeOther(backToConnect(origin, params, { error: result.code }));
  return seeOther(result.redirect);
}
