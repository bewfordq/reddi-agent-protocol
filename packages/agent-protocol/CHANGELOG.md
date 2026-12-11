# Changelog — @redditech/agent-protocol

All notable changes to this package are documented here. Dates are AEST.

## 0.6.0 — 2026-12-11

### Added

- The `decision` output unit (#1420; ADL v0.3 schema change in nissan/reddiagent-lab). A per-token price may state `outputUnit: { unit: "decision", tokensPerUnit }` for a provider that sells answers from a fixed set (yes or no, a label, a score) at one price an answer. `buildProviderAdl` takes `decision: { answerSchema, latencyBudget? }` and writes it with fields ADL already has: `model.requirements.structuredOutput: true`, a required `output-check` eval gate (`decision-answer-shape`) whose `evidence.schema` is the answer's JSON Schema, and `model.cost.latencyBudget`. `providerTermsFromAdl` returns it as `terms.decision`, so a buyer's agent reads the unit, the price of a decision (`adlPricePerUnit`) and the allowed answers from the document alone. A `reddi.receipt.v2` metered payment may state `unit: "decision"`. Documents and receipts without these check exactly as before.

## 0.5.0 — 2026-12-08

### Added

- `@redditech/agent-protocol/solana-agent-registry` (#1353): links a provider to the Solana Agent Registry (ERC-8004 on Solana, the 8004-solana program) without trusting it. `buildAgentRegistrationFile` makes the ERC-8004 registration-v1 file from a live Level 3 provider ADL (the RAP listing, the ADL, the paid endpoint and the paid wallet as services; `x402Support: true`). `withAdlAgentRegistration` records the registry asset under `extensions.identity.registrations` (no schema change: `identity` is open). `checkAgentRegistryLink` says the two are linked only when the ADL names the asset on that network's registry and the record's agent wallet is the ADL's `payTo`, and names the side that is missing otherwise. Pure and offline; nothing reads registry scores into RAP trust.
- `buildProviderAdl` and `providerTermsFromAdl` take a provider priced in SOL: its charge intent's asset names SOL with no mint (as the ADL v0.3 schema requires), and `ProviderAdlTerms.mint` is undefined for it. A token with no mint is still refused.

## 0.4.0 — 2026-11-29

### Added

- ADL v0.3 media units and pooled Budget terms (nissan/reddiagent-lab#457; owner approval to extend the spec, 29 November 2026). A per-token price may state `outputUnit: { unit, tokensPerUnit }`, so a provider that sells seconds, images, characters or pages says what one unit costs; `adlPricePerUnit` works that price out exactly. A charge intent may state `budget: { acceptedJudges, minReservation? }`, so a provider that takes pooled Budgets names the judges it accepts. `buildProviderAdl` takes both (`price.outputUnit`, `budget`) and `providerTermsFromAdl` returns them. Level 3 refuses `budget` without a per-token price settled by `metered-escrow`, or on a spend or refund intent. Documents without these fields check exactly as before.

### Changed

- The schema copy's `$id` says v0.3 (it said v0.2; nissan/reddiagent-lab#456).

## 0.3.0 — 2026-11-26

### Added

- Receipt v2 media fields, for providers that return a file and bill by what they make rather than by tokens (owner decision, 24 November 2026: price per second, with hosting in the quote). A metered payment may state `metered.unit` (`second`, `image`, `character` or `page`) and `metered.units`, both or neither. A receipt may carry `delivery` `{ name, mediaType, bytes, sha256, expiresAt }`: the file the provider hosts for the buyer and its SHA-256, signed with the rest, hosted past `issuedAt`, never on a session call. `verifyReddiReceiptV2` compares an expected `delivery` (for example the hash of the file the buyer downloaded) and the unit fields of an expected `metered`; new error code `delivery_mismatch`. Receipts without these fields canonicalise and verify exactly as before.

## 0.2.1 — 2026-11-22

### Changed

- The package description and README summary say what the package does, under the Reddi Agent Protocol name.

## 0.2.0 — 2026-11-22

### Added

- Agent Definition Language (ADL) v0.3, `@redditech/agent-protocol/adl`: `parseAdlDocument` (YAML or JSON, YAML 1.1 rules, at most 64 KB), `checkAdlConformance` (JSON Schema plus conformance Levels 0 to 4, the same verdict as the lab's `adl_v03_conformance.py` on every lab example), `buildProviderAdl` (the Level 3 document for a provider priced per token with metered escrow, or per call with escrow: Solana rail, the 5% protocol fee with the 2.5% launch rate to 2027-04-01 UTC and the 0.1 SOL cap, a `reddi.receipt.v2` receipt) and `providerTermsFromAdl` (a listing's terms read back from a document). The schema is a copy of nissan/reddiagent-lab `specs/ADL-v0.3.schema.json`, refreshed with `node scripts/sync-adl-v03.mjs --lab <path>`; `--check` reports a stale copy. New dependencies: `ajv`, `yaml`.

- Receipt v2 `session` block for metered sessions (#863): sequence, this call's tokens, running token totals and cost, the previous receipt's hash, and `closed`. Receipts of a session carry no `payment` block until the closing one, whose metered payment must equal the running cost. `hashReddiReceiptV2` (SHA-256 of the canonical form) and `verifyReddiReceiptV2Session`, which checks a whole chain: one provider and escrow, sequence 1 to n, hash links, running sums, a cost that never goes down, and only the last receipt closed. New error codes `session_mismatch` and `session_chain_broken`.

### Removed

- `reddi.receipt.v1` and the 28 modules built on it (#776, breaking; owner decision, 20 November 2026): `receipts`, `fixtures`, `buyer-seller`, `receipt-evidence-binding`, `rail-neutral-payment-receipts`, `rail-neutral-proof-chain-fixture`, `buyer-authority-policy`, `audd-payment-plan`, `seller-wrapper-config`, `seller-wrapper-rail-fixtures`, `pay-sh-sandbox-evidence`, `attestation-reputation-bridge`, `hosted-attestation-claim`, `offchain-reputation-preview`, `quasar-reputation-intent`, `reputation-credential-export`, `erc8004-export`, `erc8004-export-conformance`, `ap2-mandate-ingestion`, `ap2-mandate-conformance`, `airwallex-hosted-checkout-rail`, `airwallex-webhook-receipt-normalization`, `framework-template-contract`, `framework-template-conformance`, `framework-template-conformance-fixtures`, and the LangGraph, ADK and Strands templates, with their subpath exports and tests. `reddi.receipt.v2` is the only receipt. Nothing had been published, so there is no migration path.
- `examples/buyer-seller-dry-run.mjs` and the `example:buyer-seller:dry-run` script.
- Entries further down this section that describe the AUDD payment plan, the AUDD x402 bridge and receipt/evidence binding describe code that was added and then removed inside this unreleased cycle. The AUDD rail config and payment record entries still apply.

### Changed

- The ARD no-spend quickstart, the interpretation guide scenarios and the public conformance suite are rebuilt on `reddi.receipt.v2` (#776). The quickstart now has a fixture provider sign a receipt and the buyer verify it offline; its receipt names a made-up fixture transaction and no payment is made.

### Added

- Receipt v2 (`@redditech/agent-protocol/receipt-v2`, `reddi.receipt.v2`, #739): a receipt the provider issues and signs, carrying its wallet, the model it declares it served, the request and response hashes and the payment transaction, signed with ed25519 over a fixed-order canonical form. `verifyReddiReceiptV2` checks the signature and any expected fields offline. A valid signature shows what the provider declared; it is not proof of which model ran. v2 is a separate version and rejects any other version string. This replaces the unreleased `reddi.receipt.provider-extension.v1` block (owner decision, 20 November 2026). Source-level helpers only: no deployed provider issues v2 receipts yet.
- Browser-wallet safety preflight contracts and offline validation helpers (`@redditech/agent-protocol/browser-wallet-approval`): single-use Devnet approval schema (`reddi.browser-wallet.single-use-approval.v1`) with future-date refusal, trusted resolved-program binding, the canonical Devnet USDC mint pinned for the gated USDC lane, official Solana mainnet mints rejected on every asset path, and independently trusted partner-confirmed AUDD Devnet mint/rail binding; dormant Tier 1 local browser harness contract; and a complete claim-local rail-identity/copy guard rejecting official AUDD, grant-eligible, observed settlement, and controlled-live claims across safety rows.
- Public AUDD rail config and identity validator for deterministic fixtures, generated local test mints, explicitly blocked/unverified devnet, and gated mainnet. Official Solana mainnet AUDD mint/token-program/decimals provenance is recorded, while mainnet stays disabled by default.
- Rail-neutral canonical payment job/agreement/intent/observation/refund records and deterministic canonical SHA-256 ID helpers, with environment and grant-eligibility labels that reject fixture/devnet evidence as eligible volume.
- AUDD x402 v2 SVM `exact` bridge helpers layered onto the existing `reddi.audd-payment-plan.v1` plan for deliberate legacy compatibility. Models can create draft intents only; non-fixture spend still requires policy and operator approval.
- Optional receipt/evidence binding for confirmed non-live payment observations, preserving no-wallet/no-RPC guardrails and rejecting fixture/devnet observations marked grant eligible or observations that do not exactly match the AUDD plan.

### Changed

- Receipt v2 now states what was paid (#776, breaking for the unreleased v2 shape): `payment` gains `currency` (SOL, USDC, PYUSD, USDG, AUDD), `mint` (every currency except SOL), `amount` and `fee.amount` in smallest units as strings, `fee.treasury`, `settlement` (`direct` or `escrow`) and an optional `payer`; the receipt gains an optional `jobId`. `verifyReddiReceiptV2` compares each payment field the caller supplies. v2 is the receipt for V1 paid calls (owner decision, 20 November 2026).
- Browser-wallet approval/copy contracts now require canonical evaluation instants and query-free persisted RPC identities, validate concrete mint public keys, reject reserved-brand and Unicode ambiguity per positive claim occurrence, use closed dormant Tier 1 identifiers, and qualify parsed fixture x402 exports as `fixture-observed`; these remain offline/default-off checks and do not add durable approval consumption.
- The browser-wallet copy guard now rejects compact/separator-delimited official AUDD branding and direct AUDD endorsement claims across copy fields, preserving direct disclaimers while rejecting mixed affirmative claims and double negation. The deterministic lexical check does not claim complete natural-language detection and leaves all live-action gates unchanged.
- The AUDD mainnet gate now canonicalises the plan network alias and fires on any plan that names mainnet by alias or CAIP-2 network, or that names the official AUDD mainnet mint, whether or not the plan declares `railEnvironment`. `requireX402Exact` additionally rejects network aliases that do not resolve to a known CAIP-2 network.
- `createAuddPaymentIntentDraft` derives the environment label from the plan instead of always defaulting to `deterministic-fixture`: mainnet-targeting plans are labelled `mainnet-gated` (keeping operator approval required), a plan with no derivable environment throws `audd_payment_plan_environment_undeclared`, local test mints throw `audd_payment_plan_local_test_mint_not_exportable`, and supplied labels that do not exactly match the canonical rail throw `audd_payment_plan_label_environment_mismatch`.
- `controlled-live` payment record labels now require `partnerAcceptanceRef` before they can be marked grant eligible, matching the existing `mainnet-gated` rule.
- The AUDD rail environment is derived once from the plan identity (canonical network alias, CAIP-2 network, mint) and reused by `createAuddX402SvmExactPaymentPlan`, preflight rail-identity validation and intent-draft labelling, so a plan is no longer stamped `deterministic-fixture` regardless of the rail it names. An undeclared unverified devnet mint now derives `devnet-unverified` and is denied `devnet_audd_unverified`, and a rail that cannot be derived is denied or throws `audd_payment_plan_environment_undeclared` instead of silently defaulting to fixture.
- A supplied `railEnvironment` is treated only as an assertion: it must exactly equal the identity-derived canonical rail, so a seller cannot understate or overstate the network/CAIP-2/mint identity.
- Environment labels must equal the plan's rail on every AUDD surface: `createAuddPaymentIntentDraft` and `createAuddX402SvmExactPaymentRequired` both throw `audd_payment_plan_label_environment_mismatch` for labels that understate or overstate the rail, and receipt/evidence binding rejects a payment observation whose environment label does not equal the rail its observed mint/network belongs to. `controlled-live` is consequently not a reachable label for an AUDD plan in this non-live foundation. That binding check only applies to AUDD observations, so a non-AUDD SPL payment is not judged against the AUDD rail table.
- A plan whose identity resolves to no configured AUDD rail (for example `solana-testnet`) is rejected with `audd_payment_plan_environment_undeclared` at constructors and `blocked_rail_environment` at buyer preflight, even when it declares a `railEnvironment`, so a seller cannot self-assert a fixture rail on a network this config does not describe.
- The intent draft's `operatorApprovalRequired` is derived from the plan's rail OR-ed with `plan.authority.operatorApprovalRequired` instead of from the environment label, and `createAuddX402SvmExactPaymentRequired` throws `audd_payment_intent_operator_approval_mismatch` when an intent waives operator approval that the plan's rail requires. The 402 can no longer advertise a non-fixture AUDD rail as needing no operator approval.
- Local-test-mint remains a configuration/test-only rail with no public CAIP-2 identity; intent and x402 export boundaries reject it explicitly. AUDD rail provenance now uses public URLs and repository-relative references rather than maintainer-local absolute paths.
- `validateAuddX402SvmExactPaymentRequired` now fail-closes forged AUDD x402 payloads whose CAIP-2 network, RAP alias, mint, environment label, or configured grant-eligibility ceiling do not resolve to one exportable canonical rail.
- AUDD plan construction/preflight and generic payment-observation validation now enforce exact `AUDD` asset casing, the configured rail grant-eligibility ceiling, and canonical network/CAIP-2/mint identity. AUDD observations additionally require the `svm-spl-token-transfer-checked` rail and canonical SPL Token program; buyer budget-policy decisions cannot return lowercase or mixed-case AUDD metadata.

## 0.1.0 — 2026-07-06

First release-candidate cut of the public RAP (Reddi Agent Protocol) primitives package. Everything below runs locally on deterministic fixtures — see Boundaries.

### Added

Module areas (each area maps to one or more declared subpath exports; the full export map lives in `package.json` and every target is verified by the exports guard, `npm run check:exports` — do not treat any list here as exhaustive):

- **Receipts and policy** — receipt envelope validation, policy decisions, buyer-authority policy, and seller wrapper configuration for paid-agent-work workflows.
- **Discovery and catalog ingestion** — AI Catalog ingestion, discovery source candidates, provider trust records, and the static agent-stack fixture corpora. Static ingestion is metadata transformation only: publication stays disabled, payment activation stays disabled, provider trust stays unverified, and imported content stays untrusted until later operator and readiness gates pass.
- **Evidence and proof surfaces** — EvidenceArchive, receipt–evidence binding, rail-neutral payment receipts and the rail-neutral proof-chain fixture, Pay.sh sandbox evidence (fixture refs only), source-aware diagnostics, and the source/trust conformance matrix.
- **Attestation and reputation** — attestation/reputation primitives, off-chain reputation preview (projection only — it does not mutate reputation state), reputation credential export, and the hosted attestation claim shape (fails closed as `publication_gate_pending` without operator approval and publication-gate metadata).
- **Quasar registry compatibility** — metadata-only compatibility surface; no custody or program-execution claims.
- **Buyer client and seller middleware** — local buyer/seller flow helpers, including the buyer–seller dry-run example.
- **AUDD/Solana payment plans** — preflight-only planning helpers. These do not contact Airwallex, invoke providers, call wallets/RPC endpoints, transfer SPL tokens, activate Pay.sh, or settle funds.
- **Framework templates** — the framework template contract, framework-template conformance suite and fixtures, and the LangGraph, ADK, and Strands RAP templates.
- **Interop exports (external-standard status noted below)** — ERC-8004 export + conformance, AP2 mandate ingestion + conformance, Airwallex hosted-checkout rail + webhook receipt normalization, OKF adapter/conformance/instruction-safety, and MPP/Tempo receipt shapes.
- **Onboarding** — onboarding-analyser handoff and onboarding state machine surfaces.
- **Runnable no-spend examples** — `examples/ard-no-spend-demo.mjs`, `examples/buyer-seller-dry-run.mjs`, and the `examples/ard-no-spend-ai-catalog.json` fixture, shipped in the package tarball.

### Draft / unverified labels (honest status)

- The RAP-side ERC-8004 mapping and the RAP-side AP2 adapter contract are promoted specs (#562/#563), but **ERC-8004 and AP2 are external draft standards** — external-standard field references carry inline `(unverified — <standard> draft)` tags in the source and type docs, and promotion of the RAP-side contract does not upgrade confidence in the external drafts.
- The **Airwallex hosted-checkout rail surface is DRAFT v1** (`AIRWALLEX_HOSTED_CHECKOUT_RAIL_DRAFT = true`): draft/unverified external-rail shapes, with the fiat asset kept in a draft namespace outside the frozen buyer-authority asset union.

### Quickstart and conformance

```bash
# ARD No-Spend Quickstart (Discover -> Decide -> Prove on fixtures)
npm run example:ard:no-spend

# Consolidated public conformance suite (from the repo root: npm run check:conformance:public)
npm run conformance

# Full local release gate
npm run release:dry-run
```

### Boundaries

All v0.1.0 surfaces are local-first and fail closed: **no spend, no custody, no live settlement**. The package does not require or perform live payments, does not hold or move funds, and makes no settlement-finality claims. It runs without hosted Reddi infrastructure, ARD registry access, wallet keys, RPC calls, SPL transfers, paid provider calls, secrets, marketplace publication, or trust/reputation mutation. Discovery relevance is never trust, budget, payment, or publication approval. These boundaries are consistent with the README and are enforced mechanically by the claim-boundary scan in `npm run check:oss-release-smoke`.
