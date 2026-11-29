import "server-only";

/**
 * Server-observed health for database listings (#740). The server calls each
 * listed endpoint's `/healthz` and records what it saw. Owners cannot write
 * these fields, so a listing is only ever "pass" because the server reached it.
 *
 * A provider that answers but reports `acceptingPayments: false` (the provider
 * kit's per-currency pause) is recorded as "fail" too: it refuses paid calls,
 * so the planner, which routes only to listings that passed, does not offer it
 * (#852). The next sweep after the pause is lifted records "pass" again. A
 * provider that does not report the field is judged on reachability alone.
 *
 * A provider that listed with its own ADL document also serves it at
 * `/.well-known/adl.yaml`. The sweep reads that live document and records
 * whether it still says what the stored one says (`adl_live_check`), so a
 * provider that changed its terms without listing again shows. This is a
 * record only: it does not change the health status or the routing.
 */

import { resolveNetworkProfileName } from "@/lib/config/network";
import { supabasePublicConfig } from "@/lib/supabase/config";
import { ADL_MAX_DOCUMENT_BYTES, parseAdlDocument } from "@redditech/agent-protocol/adl";
import { listingNetworkForProfile, readPublicListing, readPublicListings, recordListingAdlCheck, recordListingHealth, type ListingAdlLiveCheck, type ListingNetwork, type ListingStoreDeps } from "@/lib/listings/listing-store";
import { fetchOutbound } from "@/lib/http/outbound";

type ProbeResponse = { ok: boolean; status: number; text?: () => Promise<string> };
type ProbeFetch = (input: string, init: { method: string; redirect: "manual"; signal?: AbortSignal }) => Promise<ProbeResponse>;

/** A health body larger than this is not read for the pause flag. */
const MAX_HEALTH_BODY_CHARS = 16_384;

export type HealthSweep =
  | { source: "files" }
  | { source: "database"; available: boolean; checked: number; passed: number; failed: number; unrecorded: number; adl?: { checked: number; match: number; differs: number; unreadable: number } };

const BATCH = 10;

/** False only when the health body is JSON with `acceptingPayments: false`; anything else (no body, other JSON, not JSON) is undefined. */
async function reportedAcceptingPayments(response: ProbeResponse): Promise<boolean | undefined> {
  if (typeof response.text !== "function") return undefined;
  try {
    const body = await response.text();
    if (body.length > MAX_HEALTH_BODY_CHARS) return undefined;
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === "object" && (parsed as { acceptingPayments?: unknown }).acceptingPayments === false) return false;
    return undefined;
  } catch {
    return undefined;
  }
}

/**
 * True only for a direct 2xx answer that does not report a payment pause. A
 * redirect is not followed, so a listing cannot point the server somewhere else.
 */
export async function probeEndpoint(endpointUrl: string, probe?: ProbeFetch): Promise<boolean> {
  try {
    const target = `${endpointUrl.replace(/\/+$/, "")}/healthz`;
    const init = { method: "GET", redirect: "manual" as const, signal: AbortSignal.timeout(5000) };
    // The real probe reaches public addresses only, pinned to the checked ones (audit S2-claude-02).
    const response = probe ? await probe(target, init) : await fetchOutbound(target, init);
    if (!response.ok) return false;
    return (await reportedAcceptingPayments(response)) !== false;
  } catch {
    return false;
  }
}

/** JSON with object keys in order, so two documents that say the same compare equal. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>).sort().map((k) => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Compares the provider's live `/.well-known/adl.yaml` with the stored ADL
 * document. `unreadable`: no direct 2xx answer, too large, or not an ADL
 * document. A redirect is not followed.
 */
export async function checkLiveAdl(endpointUrl: string, stored: unknown, probe?: ProbeFetch): Promise<ListingAdlLiveCheck> {
  try {
    const target = `${endpointUrl.replace(/\/+$/, "")}/.well-known/adl.yaml`;
    const init = { method: "GET", redirect: "manual" as const, signal: AbortSignal.timeout(5000) };
    const response = probe ? await probe(target, init) : await fetchOutbound(target, init);
    if (!response.ok || typeof response.text !== "function") return "unreadable";
    const text = await response.text();
    if (text.length > ADL_MAX_DOCUMENT_BYTES) return "unreadable";
    const parsed = parseAdlDocument(text);
    if (!parsed.ok) return "unreadable";
    return canonical(parsed.document) === canonical(stored) ? "match" : "differs";
  } catch {
    return "unreadable";
  }
}

async function observeLiveAdl(network: ListingNetwork, wallet: string, endpointUrl: string, deps: ListingStoreDeps & { probe?: ProbeFetch; now?: () => Date }): Promise<ListingAdlLiveCheck | undefined> {
  const one = await readPublicListing(network, wallet, deps);
  if (!one.ok || !one.listing?.adl || one.listing.adlSource !== "provider") return undefined;
  const check = await checkLiveAdl(endpointUrl, one.listing.adl, deps.probe);
  const written = await recordListingAdlCheck(wallet, check, deps);
  return written.ok ? check : undefined;
}

export async function observeListedHealth(deps: ListingStoreDeps & { probe?: ProbeFetch; now?: () => Date } = {}): Promise<HealthSweep> {
  if (!(deps.publicConfig ?? supabasePublicConfig())) return { source: "files" };
  const network = listingNetworkForProfile(resolveNetworkProfileName());
  if (!network) return { source: "files" };
  const listed = await readPublicListings(network, deps);
  if (!listed.ok) return { source: "database", available: false, checked: 0, passed: 0, failed: 0, unrecorded: 0 };

  let passed = 0;
  let failed = 0;
  let unrecorded = 0;
  const adl = { match: 0, differs: 0, unreadable: 0 };
  for (let i = 0; i < listed.listings.length; i += BATCH) {
    await Promise.all(
      listed.listings.slice(i, i + BATCH).map(async (listing) => {
        const healthy = await probeEndpoint(listing.endpointUrl, deps.probe);
        const written = await recordListingHealth(listing.wallet, healthy ? "pass" : "fail", deps);
        if (!written.ok) unrecorded += 1;
        else if (healthy) passed += 1;
        else failed += 1;
        // Only a provider that sent its own document serves one, and only a reachable one is asked.
        if (healthy && listing.adlSource === "provider") {
          const check = await observeLiveAdl(network, listing.wallet, listing.endpointUrl, deps).catch(() => undefined);
          if (check) adl[check] += 1;
        }
      }),
    );
  }
  const adlChecked = adl.match + adl.differs + adl.unreadable;
  return { source: "database", available: unrecorded === 0, checked: listed.listings.length, passed, failed, unrecorded, ...(adlChecked > 0 ? { adl: { checked: adlChecked, ...adl } } : {}) };
}
