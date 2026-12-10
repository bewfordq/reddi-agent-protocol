/**
 * Public address checks for `rap-provider doctor` (#1371).
 *
 * A home provider sits behind a router and gets a public https address from
 * Tailscale Funnel (or a Cloudflare named tunnel). Two things can go wrong that
 * a plain "does the address answer" check misses:
 *
 * - The address answers, but it is not this provider: a stale address, another
 *   machine, or a different network. So the check reads
 *   `/.well-known/reddi-agent.json` and compares the wallet and network.
 * - On a machine in the tailnet, MagicDNS answers the machine's own `ts.net`
 *   name with its private tailnet address, so a check from the machine itself
 *   never goes through Funnel. So for a `ts.net` name the address is looked up
 *   in public DNS and the request is sent to that public address, the way a
 *   buyer outside the tailnet reaches it.
 *
 * And one thing must never happen: Funnel serving the model itself (Ollama,
 * LM Studio, OpenClaw) to the internet. When the Tailscale CLI is installed,
 * what Funnel serves is read and anything public that does not point at the
 * kit's own port fails the check.
 *
 * Read-only: nothing here changes the Tailscale settings.
 */
import { execFile } from "node:child_process";
import { Resolver } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import type { ProviderConfig } from "./config.js";
import type { DoctorCheck } from "./doctor.js";

/** Public resolvers asked for a `ts.net` name, so the tailnet's own DNS is skipped. */
export const PUBLIC_RESOLVERS = ["1.1.1.1", "8.8.8.8"];
export const WELL_KNOWN_PATH = "/.well-known/reddi-agent.json";
/** Funnel serves only these public ports. */
export const FUNNEL_PORTS = [443, 8443, 10000];

export interface PublicJsonResult {
  status: number;
  body: unknown;
}

export interface ReachabilityDeps {
  /** Public DNS addresses of a host name; empty when it has none. Throws when no resolver answered. */
  publicLookup?: (hostname: string) => Promise<string[]>;
  /** GET a URL and parse its JSON body. With `address`, connect to that address (keeping the name for TLS). */
  getJson?: (url: string, address?: string) => Promise<PublicJsonResult>;
  /** The parsed `tailscale funnel status --json`, or null when the Tailscale CLI is not installed or answers nothing. */
  funnelStatus?: () => Promise<unknown | null>;
}

export const isTailnetName = (hostname: string) => hostname.toLowerCase().endsWith(".ts.net");

export function funnelCommand(port: number): string {
  return `tailscale funnel --bg ${port}`;
}

async function defaultPublicLookup(hostname: string): Promise<string[]> {
  const resolver = new Resolver({ timeout: 4_000, tries: 2 });
  resolver.setServers(PUBLIC_RESOLVERS);
  const settle = async (query: Promise<string[]>) => {
    try {
      return { ok: true as const, addresses: await query };
    } catch (error) {
      const code = (error as { code?: string }).code;
      // No record is an answer; anything else means the resolvers could not be asked.
      return code === "ENOTFOUND" || code === "ENODATA" ? { ok: true as const, addresses: [] } : { ok: false as const, addresses: [] };
    }
  };
  const [v4, v6] = await Promise.all([settle(resolver.resolve4(hostname)), settle(resolver.resolve6(hostname))]);
  if (!v4.ok && !v6.ok) throw new Error("public DNS could not be reached");
  return [...v4.addresses, ...v6.addresses];
}

const MAX_JSON_BYTES = 256_000;

/** GET a URL and parse its JSON body; with `address`, connect there instead of where DNS points (TLS still checks the name). */
export function getPublicJson(url: string, address?: string): Promise<PublicJsonResult> {
  const target = new URL(url);
  const request = target.protocol === "https:" ? httpsRequest : httpRequest;
  const lookup: LookupFunction | undefined = address
    ? (_hostname, options, callback) => {
        const family = address.includes(":") ? 6 : 4;
        if ((options as { all?: boolean }).all) (callback as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address, family }]);
        else callback(null, address, family);
      }
    : undefined;
  return new Promise((resolvePromise, reject) => {
    const req = request(target, { method: "GET", headers: { accept: "application/json" }, timeout: 10_000, ...(lookup ? { lookup } : {}) }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_JSON_BYTES) {
          req.destroy(new Error("response too large"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => {
        let body: unknown = null;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          body = null;
        }
        resolvePromise({ status: response.statusCode ?? 0, body });
      });
      response.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
}

function defaultFunnelStatus(): Promise<unknown | null> {
  return new Promise((resolvePromise) => {
    execFile("tailscale", ["funnel", "status", "--json"], { timeout: 5_000, windowsHide: true }, (error, stdout) => {
      if (error) return resolvePromise(null);
      try {
        resolvePromise(JSON.parse(stdout));
      } catch {
        resolvePromise(null);
      }
    });
  });
}

/** One thing Funnel serves to the internet, and where it sends it. */
export interface FunnelExposure {
  /** `host:port` as Funnel names it. */
  publicAddress: string;
  path?: string;
  /** The local target: a proxy URL, a TCP forward, or a description of a file or text handler. */
  target: string;
  /** The local port the target points at, when it is a local proxy or forward. */
  localPort?: number;
}

function localPortOf(target: string): number | undefined {
  // "8787", "localhost:8787", "127.0.0.1:8787", "http://127.0.0.1:8787", "https+insecure://localhost:8787/x"
  if (/^\d+$/.test(target)) return Number(target);
  const withScheme = /^[a-z+]+:\/\//i.test(target) ? target.replace(/^https\+insecure:/i, "https:") : `tcp://${target}`;
  try {
    const url = new URL(withScheme);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (host !== "localhost" && host !== "127.0.0.1" && host !== "::1") return undefined;
    if (url.port) return Number(url.port);
    return url.protocol === "https:" ? 443 : url.protocol === "http:" ? 80 : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What Funnel serves publicly, read from `tailscale funnel status --json`
 * (Tailscale's serve config: `AllowFunnel` names the public `host:port`s, `Web`
 * their handlers, `TCP` any raw forwards).
 */
export function funnelExposures(status: unknown): FunnelExposure[] {
  if (!status || typeof status !== "object") return [];
  const config = status as { AllowFunnel?: Record<string, boolean>; Web?: Record<string, { Handlers?: Record<string, { Proxy?: string; Path?: string; Text?: string }> }>; TCP?: Record<string, { TCPForward?: string; HTTPS?: boolean; HTTP?: boolean }> };
  const exposures: FunnelExposure[] = [];
  for (const [hostPort, allowed] of Object.entries(config.AllowFunnel ?? {})) {
    if (!allowed) continue;
    const port = hostPort.slice(hostPort.lastIndexOf(":") + 1);
    const tcp = config.TCP?.[port];
    if (tcp?.TCPForward) {
      exposures.push({ publicAddress: hostPort, target: tcp.TCPForward, localPort: localPortOf(tcp.TCPForward) });
      continue;
    }
    for (const [path, handler] of Object.entries(config.Web?.[hostPort]?.Handlers ?? {})) {
      if (handler.Proxy) exposures.push({ publicAddress: hostPort, path, target: handler.Proxy, localPort: localPortOf(handler.Proxy) });
      else if (handler.Path) exposures.push({ publicAddress: hostPort, path, target: `files in ${handler.Path}` });
      else if (handler.Text !== undefined) exposures.push({ publicAddress: hostPort, path, target: "fixed text" });
    }
  }
  return exposures;
}

/** The checks for the public address: who answers there, and what else Funnel exposes. */
export async function publicAddressChecks(config: ProviderConfig, deps: ReachabilityDeps = {}): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const url = new URL(config.publicUrl);
  const host = url.hostname;
  const local = host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  const tailnet = isTailnetName(host);

  if (tailnet) checks.push(await funnelExposureCheck(config, deps.funnelStatus ?? defaultFunnelStatus));
  const origins = config.cors?.allowOrigins ?? [];
  if (origins.length > 0) checks.push({ name: "Web pages", status: "pass", detail: `browser pages at ${origins.join(", ")} may call this provider (cors.allowOrigins)` });

  if (local) {
    checks.push({ name: "Public address", status: config.network === "solana-mainnet-beta" ? "fail" : "warn", detail: `${config.publicUrl} is only reachable from this machine`, fix: `Give it a public https address before you list. With Tailscale: ${funnelCommand(config.port)}, then set publicUrl to the https://<machine>.<tailnet>.ts.net address it prints. Guide: https://github.com/nissan/reddi-agent-protocol/blob/main/docs/PROVIDER-PUBLIC-ADDRESS.md` });
    return checks;
  }

  const notFunnel = tailnet ? `Turn Funnel on for this port: ${funnelCommand(config.port)} (Funnel must also be allowed for this machine in the Tailscale admin console).` : "Check the tunnel or proxy routes this address to the provider's port.";
  // Only a buyer can tell for sure; before a mainnet listing an address nobody outside can reach is a failure.
  const unlisted = config.network === "solana-mainnet-beta" ? "fail" : "warn";
  let address: string | undefined;
  if (tailnet) {
    let addresses: string[];
    try {
      addresses = await (deps.publicLookup ?? defaultPublicLookup)(host);
    } catch {
      checks.push({ name: "Public address", status: "warn", detail: `public DNS could not be asked about ${host}, so whether buyers outside your tailnet can reach it is unknown`, fix: "Check this machine can reach 1.1.1.1 or 8.8.8.8 on port 53, then run doctor again." });
      return checks;
    }
    if (addresses.length === 0) {
      checks.push({ name: "Public address", status: unlisted, detail: `${host} has no public DNS record, so only machines in your tailnet can reach it`, fix: notFunnel });
      return checks;
    }
    address = addresses[0];
  }

  const wellKnown = `${url.origin}${url.pathname.replace(/\/$/, "")}${WELL_KNOWN_PATH}`;
  const via = tailnet ? " through Funnel's public address, as a buyer outside your tailnet would" : "";
  let result: PublicJsonResult;
  try {
    result = await (deps.getJson ?? getPublicJson)(wellKnown, address);
  } catch (error) {
    // doctor is often run before start, so silence is a warning; a wrong answer below is a failure.
    checks.push({ name: "Public address", status: "warn", detail: `${config.publicUrl} did not answer${via} (${error instanceof Error ? error.message : "no answer"})`, fix: `Start the provider (rap-provider start), then: ${notFunnel}` });
    return checks;
  }
  if (result.status < 200 || result.status >= 300) {
    const gateway = result.status === 502 || result.status === 503 || result.status === 504;
    checks.push({ name: "Public address", status: gateway ? "warn" : "fail", detail: `${wellKnown} answered with status ${result.status}${via}`, fix: gateway ? `The address is up but nothing answers behind it: start the provider (rap-provider start) on port ${config.port}${tailnet ? `, and check Funnel points at it (${funnelCommand(config.port)})` : ""}.` : `Check publicUrl is this provider's address and the address routes to port ${config.port}.` });
    return checks;
  }

  const body = (result.body && typeof result.body === "object" ? result.body : {}) as { protocol?: unknown; walletAddress?: unknown; network?: unknown };
  if (body.protocol !== "reddi-agent-protocol" || typeof body.walletAddress !== "string") {
    checks.push({ name: "Public address", status: "fail", detail: `${config.publicUrl} answers, but not as a Reddi Agent Protocol provider${via}`, fix: `Point the address at this provider's port (${config.port}), not at the model server or another app.` });
    return checks;
  }
  if (body.walletAddress !== config.wallet) {
    checks.push({ name: "Public address", status: "fail", detail: `${config.publicUrl} answers as a different provider: wallet ${body.walletAddress}, not ${config.wallet}${via}`, fix: "The address is stale or belongs to another machine. Set publicUrl to this machine's own address, or restart the provider there with this config." });
    return checks;
  }
  if (body.network !== config.network) {
    checks.push({ name: "Public address", status: "fail", detail: `${config.publicUrl} answers for this wallet on ${String(body.network)}, not ${config.network}${via}`, fix: "Another provider config with this wallet is running at that address. Restart it with this config." });
    return checks;
  }
  checks.push({ name: "Public address", status: "pass", detail: `${config.publicUrl} reaches this provider (wallet ${config.wallet})${via}` });
  return checks;
}

async function funnelExposureCheck(config: ProviderConfig, funnelStatus: () => Promise<unknown | null>): Promise<DoctorCheck> {
  const status = await funnelStatus();
  if (status === null) {
    return { name: "Funnel exposure", status: "warn", detail: "the Tailscale CLI did not answer here, so what Funnel exposes could not be read", fix: "Run doctor on the machine that runs Funnel, or check by hand with: tailscale funnel status. Only the provider's port should be listed." };
  }
  const exposures = funnelExposures(status);
  const other = exposures.filter((e) => e.localPort !== config.port);
  if (other.length > 0) {
    const listed = other.map((e) => `${e.publicAddress}${e.path && e.path !== "/" ? e.path : ""} -> ${e.target}`).join("; ");
    return { name: "Funnel exposure", status: "fail", detail: `Funnel also serves something other than the provider's port ${config.port} to the internet: ${listed}`, fix: `Turn those off (add "off" to the command that turned each on, or run tailscale funnel reset and then ${funnelCommand(config.port)}). Never expose the model server (Ollama, LM Studio, OpenClaw) directly: buyers must go through the provider, which takes payment.` };
  }
  if (exposures.length === 0) {
    return { name: "Funnel exposure", status: "warn", detail: "Funnel serves nothing on this machine", fix: `Turn it on for the provider: ${funnelCommand(config.port)}` };
  }
  return { name: "Funnel exposure", status: "pass", detail: `Funnel serves only the provider's port ${config.port} (${exposures.map((e) => e.publicAddress).join(", ")})` };
}
