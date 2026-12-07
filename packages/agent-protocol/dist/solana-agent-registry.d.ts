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
import { type AdlDocument, type AdlNetwork } from "./adl.js";
export declare const AGENT_REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
/** Where a RAP provider serves its registration file. */
export declare const AGENT_REGISTRATION_PATH = "/.well-known/agent-registration.json";
/** Service names a RAP provider's registration file uses. */
export declare const AGENT_REGISTRATION_SERVICES: Readonly<{
    /** The provider's page in the RAP app. */
    listing: "web";
    /** The provider's ADL v0.3 document. */
    adl: "RAP-ADL";
    /** The paid endpoint buyers call. */
    provider: "RAP-provider";
    /** The wallet that is paid, as a CAIP-10 account. */
    wallet: "agentWallet";
}>;
/**
 * The registry program per network, as `8004-solana` 0.8.5 ships it, and the
 * network's CAIP-2 chain id. The provider kit tests that these equal the SDK's.
 */
export declare const SOLANA_AGENT_REGISTRY: Readonly<Record<AdlNetwork, {
    chain: string;
    program: string;
}>>;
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
export declare function agentRegistryId(network: AdlNetwork): string;
/** The registry entries an ADL names under `extensions.identity.registrations`; malformed entries are left out. */
export declare function adlAgentRegistrations(doc: AdlDocument): AgentRegistration[];
/**
 * A copy of the ADL that names `asset` on the network's registry. The input is
 * not changed. Naming an asset that is already listed changes nothing.
 */
export declare function withAdlAgentRegistration(doc: AdlDocument, network: AdlNetwork, asset: string): AdlDocument;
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
export declare function buildAgentRegistrationFile(doc: AdlDocument, options: AgentRegistrationFileOptions): {
    ok: true;
    file: AgentRegistrationFile;
} | {
    ok: false;
    problems: string[];
};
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
export declare function checkAgentRegistryLink(doc: AdlDocument, record: AgentRegistryRecord): AgentRegistryLink;
