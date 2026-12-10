# RAP Assurance public claim boundary

This repository's public and contributor-facing claims should use this boundary unless a later audited release note supersedes it.

## Central message

> Payments prove transfer; RAP Assurance proves paid work.

RAP Assurance (Reddi Agent Protocol Assurance) is an open, integration-first receipt and conformance layer for paid MCP/API and agent work. It binds work terms, buyer policy, payment-proof references, evidence references, attestation outcomes, replay metadata, and reputation inputs so builders can verify what happened around a paid workflow.

## What the current repository can claim

- Local/offline SDK and package primitives for receipt envelopes, policy decisions, payment-reference handling, evidence binding, replay fixtures, and conformance checks.
- x402/Solana helpers that parse, gate, and verify explicit proof material; the AUDD/SPL path is currently proof/payment-plan/read-only observation metadata unless a separately approved live rail lands.
- A local-first MCP bridge and demos that disclose dry-run, Surfpool/local, or recorded devnet boundaries before any spend or invocation claim.
- Source-level Solana/Quasar/Anchor reference material and tests, with the recorded Quasar devnet deployment blocked by `config/quasar/deployments.json` and no mainnet readiness claim.

## What public copy must not claim yet

- Do not claim RAP Assurance is a broad agent marketplace, app store, generic agent runtime, hosted runtime, wallet/action toolkit, payment facilitator, custody product, or escrow provider.
- Production readiness, mainnet readiness, live AUDD/Solana settlement, unreviewed deployment, legal/compliance approval, or security audit completion.
- Protocol transaction take-rate or collected treasury fees. The 5% (500 bps) fee, with a 2.5% (250 bps) launch rate until 31 March 2027 and capped at 0.1 SOL on SOL payments, has been paid on Solana mainnet since the V1 launch in December 2026; copy may state the rate, and still may not claim a treasury total. It replaces the earlier 0.05% / 5 bps plan.
- That payment evidence proves work quality, trust, reputation, settlement finality, or dispute outcome by itself.
- That hosted Reddi/Redditech services are required for the OSS core or are live production services unless a separately approved release says so.

## Executable checks

The boundary is enforced in two halves that share one pattern list (`lib/public-claims/public-claim-boundary-terms.ts`):

| Surface | Check |
|---|---|
| Owned prose, package metadata, and the served `public/` artifacts listed below | `npm run check:claims:public` (`.github/workflows/public-claim-boundary.yml`) |
| First-party rendered copy on 17 gated routes | `e2e/public-claim-boundary.spec.ts` (blocking Playwright funnel lane) |

The static half scans a file whenever its literal text is the published artifact. That is repository prose (README/`docs/`) and package manifests, plus two kinds of file served verbatim out of `public/`: every repository-authored Markdown artifact under `public/docs/` and `public/downloads/`, and each caption track a shipped onboarding guide declares. The `/testers` route links `public/docs/team-usability-testing-scripts-devnet.md` as `/docs/team-usability-testing-scripts-devnet.md`; that tester guide is the only copy — `docs/TEAM-USABILITY-TESTING-SCRIPTS-DEVNET.md` is a pointer to it, not a second maintained version — so editing it is editing published prose. The `/spec` route links `public/downloads/ADL-v0.2.md` as `/downloads/ADL-v0.2.md` the same way. The scan discovers the `public/docs/**/*.md` and `public/downloads/**/*.md` sets from the filesystem, so a Markdown artifact newly served from either directory enters the boundary without a hand-maintained allowlist change. Markdown elsewhere under `public/` is not scanned.

The DOM half gates exactly these 23 routes: `/`, `/adl`, `/agent-setup`, `/budget`, `/customize`, `/docs`, `/dogfood`, `/faq`, `/feedback`, `/judge-replication`, `/mcp-bridge-demo`, `/pass`, `/playbook`, `/privacy`, `/sandbox`, `/spec`, `/start`, `/terms`, `/testers`, `/tour`, `/try`, `/updates`, `/whitepaper`. On each it scans the rendered DOM with every `data-claim-scope="external"` subtree removed. That marker is applied per field, and only where the value really is text this repository did not author. On a specialist card that is the devnet registrant's `name`, `model`, and task types; both call sites resolve their own fallback before passing those props, so a repository-authored stand-in (`Specialist endpoint`, `Ollama`, the shortened wallet) rides inside the marked span and is not scanned. The card's unmarked copy is, including the `Resource`/`Media type` line and its defaults. The marker is never applied to a whole card, so every source and freshness badge, `Resource`/`Media type` label, `Attested`/`Unverified` badge, and progress readout is scanned. `SpecialistCard` is the only component that carries the marker; no other gated route renders one.

One control in `e2e/public-claim-boundary.spec.ts` covers the exclusion *mechanism*, not the marker's placement: on `/` it appends a node carrying the attribute and shows its text is not scanned, then appends the identical text without the attribute and shows it is. Both nodes are synthesized by the test.

Nothing asserts that `SpecialistCard` marks the right fields. Widening the marker there — wrapping the whole card body, or the `Resource`/`Media type` block — would take repository-authored copy out of the `/` scan on a blocking lane without turning anything red. `/` also fills its specialist list from a client `fetch("/api/registry")` devnet read, so a funnel-lane run often renders no specialist card at all and exercises the marker zero times. Review edits to `components/SpecialistCard.tsx` against the field list above by hand.

`/sandbox` is gated as it first renders. The copy that appears only after a visitor runs a scenario (the challenge, the receipt, the refusal notices) is scanned by `e2e/sandbox.spec.ts`, which walks the simulated-payment lane and applies the same pattern list at each stage in the same blocking funnel lane. The wallet lane's copy sits behind a wallet connection and is covered by review. `/try` is gated as it first renders; its payment, answer and agent hand-off copy appears only after a devnet payment and is covered by review (#925).

`/tour` renders one carousel step at a time. The gate does not scan only the first: it clicks each step control in turn, scans after every step, and then asserts the step counter reads the last step, so all of the tour captions are covered without autoplay, timers, or a network call.

`app/` has 48 page routes. The 25 that are not DOM-gated are covered by review rather than by this gate, for these reasons:

| Not gated | Routes |
|---|---|
| Copy sits behind a wallet connection or multi-step flow state | `/register`, `/planner`, `/onboarding`, `/onboarding/intake`, `/attestation`, `/consumer`, `/dashboard`, `/jobs`, `/connect` (a chat app's OAuth sign-in step) |
| Body depends on a live network or API read, so a gate here would put RPC/route latency on a blocking lane | `/agents`, `/leaderboard`, `/runs`, `/audit`, `/demo`, `/circle-x402`, `/orchestrator`, `/specialist`, `/setup`, `/manager` |
| Primary body is a third-party, imported, or user-entered record this repository does not author | `/agents/[wallet]`, `/agents/candidates/[id]`, `/manager/discovery`, `/manager/listings`, `/onboarding/profile-editor` |
| Redirect only; renders no copy of its own | `/features` |

`/leaderboard` and `/agents` were gated earlier and were removed for the same reason: both render their copy only after a `force-dynamic` devnet `getProgramAccounts` read that carries no `AbortSignal`, so gating them made a live RPC a blocking-lane dependency. On `/agents` the fixture-backed candidate cards are behind the same wait, because the page resolves the registry and candidate reads together before it renders either list. `e2e/agents*.spec.ts` still cover `/agents` on the non-blocking lane.

`e2e/home.spec.ts` runs in the same lane but is a separate literal-copy regression spec: it asserts the hero heading, and that the central message renders in the hero and footer, and does not consume the shared pattern list.

The static gate carries a negative control: `node scripts/check-public-claim-boundaries.mjs --negative-control` injects every forbidden claim's affirmative example and must exit 1, so a gate that has stopped catching overclaims fails CI.

Neither half is complete semantic enforcement. A leading negation qualifies every same-family item in the enumeration it governs ("not a custody provider or a custody service"), but the gate cannot tell which noun a negation governs across independent clauses: a claim joined to an unrelated negation by ", and"/", or" ("custody is not claimed, and AUDD settlement is live today") passes the gate. Prose of that shape is a reviewer's call; see the known limit on `claimIsQualified` in `lib/public-claims/public-claim-boundary-terms.ts`.

## Withheld stale captures

Screenshots and recordings that predate this remediation are withheld rather than deleted. `mediaStale` on an onboarding guide (`lib/onboarding/video-guides.ts`) and `imageStale` on a `/tour` step or a `/whitepaper` capture take the asset off every rendered surface. `hasPlayableRecording` is the single question the card body, the duration badge, and the walkthrough heading all ask, so a withheld guide cannot be played, counted, or linked, and the page renders a boundary notice naming the route that carries the current copy instead. `e2e/judge-replication-onboarding.spec.ts` holds that: it derives the playable and withheld tallies from the shipped guide data, asserts they account for every rendered card, and requires each withheld card's notice to say why the recording is missing and where the current copy is.

Withholding does not delete the file. `public/videos/onboarding/economic-proof.mp4`, `register-agent.mp4`, their posters, and the captures under `public/tour/` and `public/whitepaper/` stay in the repository and stay fetchable at their unchanged paths. They are retained historical captures, not current product evidence. An asset that no page renders and no link reaches makes no rendered-copy claim, but direct-path availability is not proof that its narration or UI reflects the current boundary. Do not cite a withheld capture as current evidence or reintroduce a link, embed, or `videoSrc`/`image` reference without re-recording it against current copy.

One pre-remediation recording is still playable rather than withheld: the "Watch video" modal on `/tour` streams `demo-c-protocol.mp4` from a GitHub release asset this repository does not host. It is qualified instead of removed, the third mode this repository already uses for the historical documents `npm run check:claims:public` requires a disclaimer on. The modal renders the boundary notice above the player and the recording no longer autoplays or preloads, so a visitor reads what the recording predates before any of it runs. The route scan snapshots `/tour` with the modal closed, so a dedicated check in `e2e/public-claim-boundary.spec.ts` opens it: it requires the notice to be visible and to say what the recording predates, requires the player to report `autoplay` false and `preload` `none` and to still be paused at position zero, and scans the modal's own copy for forbidden claims. Any further recording surfaced from the product carries the same obligation: withhold it, or disclose what it predates at the point of playback.

The two pre-remediation volunteer walkthroughs formerly surfaced on `/testers` are withheld: their players and direct public-serving files were removed. The written Ollama and OpenOnion setup guides remain available without presenting unreviewed recordings as current product evidence. What holds that is behavioral, not a search of the page source: the route scan in `e2e/public-claim-boundary.spec.ts` fails any gated route that renders a `<video>` which is not a guide that still plays, under the caption track that guide declares. Both halves read the same declaration in `lib/onboarding/video-guides.ts`, at different widths: `npm run check:claims:public` scans the `captionsSrc` of every guide, including the withheld ones, while the route scan accepts only a `videoSrc`/`captionsSrc` pair from a guide that passes `hasPlayableRecording`, so re-adding a player for a withheld guide is rejected too. The pair is matched as full URLs on the page's own origin, not by path, so a player or caption track on another origin that reuses a reviewed path is rejected as well. A recording returning to `/testers` under any identifier, public path, or added caption file turns the lane red, and a track pointing at a file the static gate does not open cannot satisfy it. The static half backstops the files themselves: `npm run check:claims:public` fails if either withheld walkthrough reappears under `public/video/volunteers/`, so restoring a binary without rendering it is caught too.

Deletion is required, not optional, when the asset's own text is scanned prose. The caption track each shipped guide declares is read by `npm run check:claims:public`; `overview.vtt` carried retired wording, so that recording, its poster, its caption track, and the obsolete recorder that could regenerate them were removed outright, and the guide now carries no `videoSrc` at all. `npm run check:claims:public` fails if any of those four paths reappears. Every caption track that remains — `hire-agent-x402.vtt`, `economic-proof.vtt`, and `register-agent.vtt` — is declared by a guide, so it passes that gate and stays in the scanned set, including the two whose recordings are withheld. Adding a guide adds its caption track to the scan; a guide that declares none renders no player the route scan will accept.

## Evidence artifacts that are not committed

`artifacts/economic-demo-submission-prep/latest/SUBMISSION-PREP.md` does not exist in this repository and was deliberately not created during the RAP Assurance claim remediation. `latest` is a generated convenience symlink produced by a local prep run; only the timestamped run directories under `artifacts/economic-demo-submission-prep/` are committed.

The truthful resolution is to cite the newest committed timestamped run, not to author a stand-in file. Docs that reference the `latest` path are labelled as pointing at a generated artifact. The script that generated those runs and the guard that read them were removed with the economic demo (20 November 2026); the committed runs remain as history. Do not fabricate the missing file to make a guard pass.

## Preferred positioning

Describe RAP Assurance as complementary to payment and agent-discovery standards/products such as x402, MPP/Stripe-style machine payments, AP2, MCP Registry, A2A, AGNTCY/OASF, Pay.sh/PayAI, and Solana/AUDD adapters. Those systems can prove or route payment and discovery; RAP Assurance records the paid-work lifecycle around them.
