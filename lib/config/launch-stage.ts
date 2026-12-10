/**
 * Which network each part of the app runs on, and the copy that says so (#1151).
 *
 * Owner decision, 26 November 2026: the app's own per-call pages (Try it, the Planner and the Agent
 * pass) pay on devnet with test funds, so they are practice pages and a mainnet build sends them to
 * the devnet app. Owner correction, 10 December 2026: Reddi Agent Protocol is live on mainnet for
 * Budgets AND per-call payments (a buyer pays a mainnet provider directly), so public copy never
 * calls per-call payments devnet-only and never calls RAP itself devnet or a test network.
 *
 * Two inputs, both fixed at build time:
 * - the build's network profile (`NEXT_PUBLIC_BUILD_NETWORK_PROFILE`, emitted by next.config.ts);
 * - the launch switch `NEXT_PUBLIC_RAP_MAINNET_LIVE=true`, set on the production project only
 *   after runbook section 6 has verified a collected fee on mainnet. It changes copy only (footer,
 *   home stage line, fee wording); it never enables a payment path, and it is ignored on a devnet
 *   or local build.
 */
import { resolveNetworkProfileNameFromEnv, type NetworkProfileName } from "@/lib/config/network-profile-name";

export const MAINNET_LIVE_ENV = "NEXT_PUBLIC_RAP_MAINNET_LIVE";

type Env = Record<string, string | undefined>;

function buildEnv(): Env {
  // Spelled out so Next.js inlines each NEXT_PUBLIC_ value into the browser bundle.
  return {
    NETWORK_PROFILE: process.env.NETWORK_PROFILE,
    NEXT_PUBLIC_BUILD_NETWORK_PROFILE: process.env.NEXT_PUBLIC_BUILD_NETWORK_PROFILE,
    NEXT_PUBLIC_NETWORK_PROFILE: process.env.NEXT_PUBLIC_NETWORK_PROFILE,
    NEXT_PUBLIC_RAP_MAINNET_LIVE: process.env.NEXT_PUBLIC_RAP_MAINNET_LIVE,
  };
}

export function appNetwork(env: Env = buildEnv()): NetworkProfileName {
  return resolveNetworkProfileNameFromEnv(env);
}

/** The launch copy switch: true only on a mainnet build with the switch set to exactly "true". */
export function mainnetLaunchLive(env: Env = buildEnv()): boolean {
  return appNetwork(env) === "mainnet" && env.NEXT_PUBLIC_RAP_MAINNET_LIVE?.trim() === "true";
}

/**
 * Single paid calls that follow the build's profile (the Planner's wallet payment) are refused on
 * a mainnet build. Kept in code, not in an env variable, so a setting cannot open per-call
 * payments on mainnet: that takes a reviewed change to this line.
 */
export function perCallPaymentsRefusedOnThisBuild(env: Env = buildEnv()): boolean {
  return appNetwork(env) === "mainnet";
}

export const PER_CALL_MAINNET_REFUSAL =
  "The Planner pays on devnet with test funds, as practice. On mainnet, pay through a Budget or pay a provider directly. Nothing was signed.";

/** Routes whose payments always run on devnet, whatever the build's profile. */
export const DEVNET_ONLY_ROUTES = ["/try", "/pass", "/planner", "/sandbox"] as const;

export function isDevnetOnlyRoute(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  return DEVNET_ONLY_ROUTES.some((route) => pathname === route || pathname.startsWith(`${route}/`));
}

export type StageCopy = {
  /** One line for the footer and the home page's top bar. */
  stage: string;
  /** Label for the protocol fee row. */
  feeLabel: string;
  /** Sentence for pages that run single paid calls on devnet. */
  perCallNetwork: string;
};

export function stageCopy(env: Env = buildEnv()): StageCopy {
  if (mainnetLaunchLive(env)) {
    return {
      stage: "Live on Solana mainnet: Budgets and per-call payments. Try it, the Agent pass and the Planner are practice pages on devnet.",
      feeLabel: "fee",
      perCallNetwork:
        "This page is for practice, with devnet test funds. Real per-call payments go straight to providers on Solana mainnet, and Budgets run on the mainnet app.",
    };
  }
  return {
    stage: "This is the devnet practice app: test funds only. Reddi Agent Protocol is live on Solana mainnet at app.agent-protocol.reddi.tech.",
    feeLabel: "fee (planned)",
    perCallNetwork: "This page is for practice: test SOL has no monetary value. Real per-call payments and Budgets run on Solana mainnet.",
  };
}
