/**
 * The connect page's form fields (#1378), shared by the page and the routes
 * it posts to. The authorization request's own parameters travel as hidden
 * fields; the Budget key and the cap never go into any address.
 */

export const AUTHORIZE_PARAMS = ["client_id", "redirect_uri", "response_type", "state", "code_challenge", "code_challenge_method", "resource", "scope"] as const;

/** The authorization request's parameters from a form or a query, strings only. */
export function authorizeParams(source: Record<string, string | string[] | undefined>): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const name of AUTHORIZE_PARAMS) {
    const value = source[name];
    if (typeof value === "string") out[name] = value;
  }
  return out;
}

/** `/connect` again with the same request and a result code to show. */
export function backToConnect(origin: string, params: Record<string, string | undefined>, extra: Record<string, string>): string {
  const url = new URL("/connect", origin);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
  for (const [k, v] of Object.entries(extra)) url.searchParams.set(k, v);
  return url.toString();
}

/** The page's words for each result code (no code echoes what the person typed). */
export const CONNECT_MESSAGES: Record<string, string> = {
  budget_key_invalid: "That Budget key is not valid here. Copy the whole key from your Budget page, and check you are on the right network.",
  budget_not_open: "That Budget is not open. Connect once it is open, or open a new one.",
  budget_terms_unknown: "That Budget was opened before chat-app connections existed. Open a new Budget to connect.",
  cap_invalid: "The most this app may spend must be a number above zero and no more than the whole Budget.",
  too_many_connections: "This Budget already has 10 connected apps. Disconnect them below first.",
  store_unavailable: "RAP could not reach its records just now. Nothing was shared; try again.",
  form_expired: "This page was open too long. Check the details and send it again.",
  cross_site: "That request did not come from this page. Nothing was shared.",
  rate_limited: "Too many tries from here. Wait a while and try again.",
};
