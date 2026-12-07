/**
 * The Solana Agent Registry (solana.com/agent-registry): ERC-8004 "Trustless
 * Agents" on Solana, run as the 8004-solana program. Each agent there is a
 * Metaplex Core asset whose URI points at an ERC-8004 registration-v1 file.
 *
 * This module links a Reddi Agent Protocol (RAP) provider to that registry
 * without trusting it: it makes the registration file from the provider's
 * ADL, records the registry asset in the ADL, and checks that the two point
 * at each other. A link holds only when the registry record's agent wallet is
 * the ADL's `payTo` AND the ADL names that asset, so a look-alike registration
 * by anyone else never links to a RAP listing.
 *
 * Pure functions over local documents: no RPC, no signing, no network. RAP's
 * own on-chain registry stays the source of truth, and nothing here reads a
 * registry score into RAP trust or routing.
 */
import { ADL_V03_API_VERSION, providerTermsFromAdl, type AdlDocument, type AdlNetwork } from "./adl.js";

export const AGENT_REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
/** Where a RAP provider serves its registration file. */
export const AGENT_REGISTRATION_PATH = "/.well-known/agent-registration.json";

/** Service names a RAP provider's registration file uses. */
export const AGENT_REGISTRATION_SERVICES = Object.freeze({
  /** The provider's page in the RAP app. */
  listing: "web",
  /** The provider's ADL v0.3 document. */
  adl: "RAP-ADL",
  /** The paid endpoint buyers call. */
  provider: "RAP-provider",
  /** The wallet that is paid, as a CAIP-10 account. */
  wallet: "agentWallet",
});

/**
 * The registry program per network, as `8004-solana` 0.8.5 ships it, and the
 * network's CAIP-2 chain id. The provider kit tests that these equal the SDK's.
 */
export const SOLANA_AGENT_REGISTRY: Readonly<Record<AdlNetwork, { chain: string; program: string }>> = Object.freeze({
  "solana-mainnet-beta": Object.freeze({ chain: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", program: "8oo4dC4JvBLwy5tGgiH3WwK4B9PWxL9Z4XjA2jzkQMbQ" }),
  "solana-devnet": Object.freeze({ chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1", program: "8oo4J9tBB3Hna1jRQ3rWvJjojqM5DYTDJo5cejUuJy3C" }),
});

/** One entry of an ERC-8004 `registrations` list. On Solana the agent id is the asset address. */
export interface AgentRegistration {
  agentId: string;
  /** `{namespace}:{chainId}:{identityRegistry}`, e.g. `solana:5eykt4…:8oo4dC4J…`. */
  agentRegistry: string;
}

export interface AgentRegistrationService {
  name: string;
  endpoint: string;
  version?: string;
}

/** An ERC-8004 registration-v1 file. */
export interface AgentRegistrationFile {
  type: typeof AGENT_REGISTRATION_TYPE;
  name: string;
  description: string;
  image?: string;
  services: AgentRegistrationService[];
  x402Support: boolean;
  active: boolean;
  registrations?: AgentRegistration[];
  supportedTrust: string[];
}

/** The registry id for a network: `solana:<genesis>:<program>`. */
export function agentRegistryId(network: AdlNetwork): string {
  const registry = SOLANA_AGENT_REGISTRY[network];
  return `${registry.chain}:${registry.program}`;
}

const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const isObj = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The registry entries an ADL names under `extensions.identity.registrations`; malformed entries are left out. */
export function adlAgentRegistrations(doc: AdlDocument): AgentRegistration[] {
  const identity = isObj(doc.extensions) && isObj(doc.extensions.identity) ? doc.extensions.identity : {};
  const list = Array.isArray(identity.registrations) ? identity.registrations : [];
  return list.filter((r): r is AgentRegistration => isObj(r) && typeof r.agentId === "string" && BASE58.test(r.agentId) && typeof r.agentRegistry === "string");
}

/**
 * A copy of the ADL that names `asset` on the network's registry. The input is
 * not changed. Naming an asset that is already listed changes nothing.
 */
export function withAdlAgentRegistration(doc: AdlDocument, network: AdlNetwork, asset: string): AdlDocument {
  if (!BASE58.test(asset)) throw new Error("the registry asset must be a Solana address");
  const entry: AgentRegistration = { agentId: asset, agentRegistry: agentRegistryId(network) };
  const copy = structuredClone(doc) as AdlDocument;
  const extensions = isObj(copy.extensions) ? copy.extensions : (copy.extensions = {});
  const identity = isObj(extensions.identity) ? extensions.identity : (extensions.identity = {});
  const existing = adlAgentRegistrations(copy);
  if (!existing.some((r) => r.agentId === entry.agentId && r.agentRegistry === entry.agentRegistry)) existing.push(entry);
  identity.registrations = existing;
  return copy;
}

function httpsUrl(value: string | undefined): boolean {
  if (!value) return false;
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export interface AgentRegistrationFileOptions {
  /** Where the ADL is served, normally `<publicUrl>/.well-known/adl.yaml`. */
  adlUrl: string;
  /** The provider's page in the RAP app. */
  listingUrl: string;
  /** The name people see. Defaults to the ADL's `metadata.name`. */
  displayName?: string;
  /** An image URL. */
  image?: string;
}

/**
 * The registration file for a live RAP provider, made from its ADL. Refuses
 * an ADL that does not pass Level 3, is not live, or has no https endpoint.
 */
export function buildAgentRegistrationFile(doc: AdlDocument, options: AgentRegistrationFileOptions): { ok: true; file: AgentRegistrationFile } | { ok: false; problems: string[] } {
  const read = providerTermsFromAdl(doc);
  if (!read.ok) return { ok: false, problems: read.problems };
  const { terms } = read;
  const problems: string[] = [];
  if (terms.mode !== "live") problems.push("the ADL is not live (extensions.x402.mode must be live)");
  if (!httpsUrl(terms.endpointUrl)) problems.push("the ADL has no https endpoint (extensions.identity.endpoint)");
  if (!httpsUrl(options.adlUrl)) problems.push("adlUrl must be an https URL");
  if (!httpsUrl(options.listingUrl)) problems.push("listingUrl must be an https URL");
  if (options.image !== undefined && !httpsUrl(options.image)) problems.push("image must be an https URL");
  if (problems.length) return { ok: false, problems };
  const registrations = adlAgentRegistrations(doc);
  const name = (options.displayName?.trim() || terms.name).replace(/\s+/g, " ");
  return {
    ok: true,
    file: {
      type: AGENT_REGISTRATION_TYPE,
      name,
      description: terms.description,
      ...(options.image ? { image: options.image } : {}),
      services: [
        { name: AGENT_REGISTRATION_SERVICES.listing, endpoint: options.listingUrl },
        { name: AGENT_REGISTRATION_SERVICES.adl, endpoint: options.adlUrl, version: ADL_V03_API_VERSION },
        { name: AGENT_REGISTRATION_SERVICES.provider, endpoint: terms.endpointUrl! },
        { name: AGENT_REGISTRATION_SERVICES.wallet, endpoint: `${SOLANA_AGENT_REGISTRY[terms.network].chain}:${terms.payTo}` },
      ],
      x402Support: true,
      active: true,
      ...(registrations.length ? { registrations } : {}),
      supportedTrust: ["reputation", "crypto-economic"],
    },
  };
}

/** What the registry holds for one agent, read by the caller. */
export interface AgentRegistryRecord {
  /** The agent's asset address. */
  asset: string;
  /** The network the record was read on. */
  network: AdlNetwork;
  /** The record's agent wallet; null or undefined when none is set. */
  agentWallet?: string | null;
}

export interface AgentRegistryLink {
  linked: boolean;
  /** Each side that is missing or wrong; empty when linked. */
  problems: string[];
}

/**
 * Whether a provider's ADL and a registry record point at each other: the
 * ADL pays on the record's network, names the asset on that network's
 * registry, and the record's agent wallet is the ADL's `payTo`.
 */
export function checkAgentRegistryLink(doc: AdlDocument, record: AgentRegistryRecord): AgentRegistryLink {
  const read = providerTermsFromAdl(doc);
  if (!read.ok) return { linked: false, problems: [`the ADL is not a valid provider ADL: ${read.problems.join("; ")}`] };
  const { terms } = read;
  const problems: string[] = [];
  if (terms.network !== record.network) problems.push(`network: the ADL pays on ${terms.network} but the registry record is on ${record.network}`);
  const registry = agentRegistryId(record.network);
  if (!adlAgentRegistrations(doc).some((r) => r.agentId === record.asset && r.agentRegistry === registry)) {
    problems.push(`ADL side: extensions.identity.registrations does not name ${record.asset} on ${registry}`);
  }
  if (!record.agentWallet) problems.push(`registry side: ${record.asset} has no agent wallet; it must be the ADL payTo ${terms.payTo}`);
  else if (record.agentWallet !== terms.payTo) problems.push(`registry side: ${record.asset} has agent wallet ${record.agentWallet}, not the ADL payTo ${terms.payTo}`);
  return { linked: problems.length === 0, problems };
}
