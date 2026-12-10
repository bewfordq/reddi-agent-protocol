import { disconnectAll } from "@/lib/mcp-connector/oauth";
import { backToConnect } from "@/lib/mcp-connector/form";
import { connectLimited, connectorRuntime, readFields } from "@/lib/mcp-connector/runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const seeOther = (location: string) => new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } });

/** The person ends every chat-app connection to their Budget key (#1378, scenario S7). */
export async function POST(request: Request) {
  const rt = connectorRuntime(request);
  if (!rt.ok) return rt.response;
  const { origin } = rt.deps;
  const site = request.headers.get("sec-fetch-site");
  const from = request.headers.get("origin");
  if ((site && site !== "same-origin") || (from && from !== origin)) return seeOther(backToConnect(origin, {}, { error: "cross_site" }));
  if (await connectLimited(request, "form")) return seeOther(backToConnect(origin, {}, { error: "rate_limited" }));
  const fields = (await readFields(request)) ?? {};
  const result = await disconnectAll({ key: fields.key }, rt.deps);
  return seeOther(backToConnect(origin, {}, result.ok ? { disconnected: String(result.ended) } : { error: result.code }));
}
