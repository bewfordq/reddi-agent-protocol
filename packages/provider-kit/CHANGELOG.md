# Changelog — @redditech/provider-kit

All notable changes to this package are documented here. Dates are AEST.

## Unreleased

### Added

<<<<<<< HEAD
- Sell speech, images or video without writing a gateway (#1418). A `media` section (`kind`: `speech`, `image` or `video`; `adapter`: `openai-speech`, `openai-images` or `mock`) turns the provider into a media desk. A buyer sends the usual paid chat call with one JSON instruction: `start` and `status` (charged 0), `collect` (charged once, on the length or image count the kit measured in the file), or `run` for a short job in one call, the only one a single lock can pay; the others are paid from a pooled Budget. The buyer's maximum is the start call's `max_tokens`; a collect that allows less than the result costs is refused, not discounted. A task answers only to the Budget that started it. Results stay on the provider's disk and are served at `/v1/media/<task>/<file>` through signed links that expire (24 hours by default, 7 days at most), as downloads only. `price.perSecond` and `price.perImage` set the price and are stated in the ADL as an output unit (1 token = 1 ms or 1 image). Limits bound length, count, file size, job time, jobs and uncollected results per Budget, the queue and disk use. Text prompts only. A page listed in `cors.allowOrigins` may fetch a result file, whole or in ranges, and read its length (the preflight now allows `range` and `HEAD`). `rap-provider init --media <kind>` writes a starter config and `doctor` runs one unpaid test job and checks a signed link. Not for the serverless build, sessions or mainnet mock. Payment, settle and receipt code is unchanged: the handler now tells the upstream which verified lock, session or Budget pays (`UpstreamRequest.caller`), and passes an upstream's own refusal (`UpstreamRefusal`) to the buyer uncharged.
- Test page: try a speech, image or video provider from your wallet (#1419). For a provider with a `media` section, `rap-provider test-page` shows a job form in place of the chat box, runs start, status and collect from the practice Budget, and plays or shows the result after checking each file's size and SHA-256 against the provider's signed answer. A file that does not match is flagged and the result is not marked verified. The page's content policy now lets it show and play results it holds in memory (`blob:`), and still loads nothing from other sites.
=======
- Sell speech, images or video without writing a gateway (#1418). A `media` section (`kind`: `speech`, `image` or `video`; `adapter`: `openai-speech`, `openai-images` or `mock`) turns the provider into a media desk. A buyer sends the usual paid chat call with one JSON instruction: `start` and `status` (charged 0), `collect` (charged once, on the length or image count the kit measured in the file), or `run` for a short job in one call, the only one a single lock can pay; the others are paid from a pooled Budget. The buyer's maximum is the start call's `max_tokens`; a collect that allows less than the result costs is refused, not discounted. A task answers only to the Budget that started it. Results stay on the provider's disk and are served at `/v1/media/<task>/<file>` through signed links that expire (24 hours by default, 7 days at most), as downloads only. `price.perSecond` and `price.perImage` set the price and are stated in the ADL as an output unit (1 token = 1 ms or 1 image). Limits bound length, count, file size, job time, jobs and uncollected results per Budget, the queue and disk use. A media provider's `budgets.reserveCalls` defaults to 2 (10 for chat), so the slice it asks a Budget for fits a job. Text prompts only. A page listed in `cors.allowOrigins` may fetch a result file, whole or in ranges, and read its length (the preflight now allows `range` and `HEAD`). `rap-provider init --media <kind>` writes a starter config and `doctor` runs one unpaid test job and checks a signed link. Not for the serverless build, sessions or mainnet mock. Payment, settle and receipt code is unchanged: the handler now tells the upstream which verified lock, session or Budget pays (`UpstreamRequest.caller`), and passes an upstream's own refusal (`UpstreamRefusal`) to the buyer uncharged.
>>>>>>> 8731eb8a1ad97afdff31715bc23a1af6ca31a872
- Web search for a Claude provider, off unless set. `upstream.webSearch: { maxUses, outputTokensPerSearch, inputTokensPerSearch }` gives the model Anthropic's web search tool (`web_search_20260318`) for up to `maxUses` searches a call (1 to 10), and lists the pages the answer cites under "Sources". Each search the model made is billed as `outputTokensPerSearch` output tokens, held back from the call's output limit before the model is asked (fewer searches are offered when a buyer asks for a small limit, none below 256 tokens of answer), so the bill stays within the lock; a search count above what was offered is never billed. A paused search turn is continued up to three times within what is left. The 402 offer, the least lock and the listing's most a call can cost count `inputTokensPerSearch` (default 8000) input tokens per possible search, and the offer names the search terms under `webSearch`. The config refuses it for other providers and when `price.maxOutputTokens` leaves no room to answer.

### Fixed

- Test page: a question now shows at once with "Waiting for your provider's answer…" until the answer arrives, and the "reserving its slice" note clears once the call is paid. When a thinking model (qwen3 and the like) spends every output token thinking and returns no answer text, the page says so, says what to change, and can show the model's thinking, where it used to show a paid call with a blank answer. The page now asks for up to 800 output tokens (was 400); your `price.maxOutputTokens` still caps it.

## 0.7.0 — 2026-12-11

### Added

- Set up a provider wallet without the Solana CLI (#1369). `rap-provider wallet new [--out <file>]` writes a new keypair file (the same 64-number JSON array `solana-keygen` writes) at `~/.config/rap/provider-wallet.json` by default, readable by its owner only, prints the address and a backup warning, and never prints the secret; it refuses, and overwrites nothing, when a file is already there. `rap-provider init --new-wallet` does that and writes the address and key path into `provider.json`. `rap-provider wallet address` prints the configured key file's address. `rap-provider wallet protect` makes a key file private (mode 600, or on Windows an access list naming only the current user).
- `rap-provider token-account` makes the wallet's associated token account for the price currency (Token or Token-2022), after printing the cost (about 0.002 SOL rent) and asking; `--yes` skips the question. It refuses on mainnet without `--mainnet`, sends nothing when the account already exists, and a SOL-priced provider needs none. `doctor`'s fix line for a missing token account now names this command instead of `spl-token`.
- A provider on a shared home GPU says "busy" before a buyer locks anything (#1374). `capacity.maxConcurrent` caps calls running on the model at once (per process); past it a quote, a lock and a Budget call are refused with `503 provider_busy`, reason `concurrent_limit`, `retry-after: 5`, and the slot is given back when the model answers or fails. `capacity.busyCheck` is asked before every quote: `"ollama"` reads Ollama's `/api/ps` and is busy while another model is loaded on the GPU; `{ "url": ... }` is busy unless the URL answers 2xx. A check that fails or is slow (2 s by default) counts as busy (reason `gpu_busy`, `retry-after: 15`); answers are reused for `busyCheckCacheSeconds` (5). `/healthz` reports both. `upstream.warmUp: { onStart, keepWarmMinutes }` loads the model with one tiny unpaid request, skipped while a call runs or the GPU is busy; off unless set. `rap-provider doctor` reports the busy check, and for a model on the operator's own machine or network times one one-token request and warns when it takes half of `upstream.timeoutMs` or more. All are off by default: a config without them behaves as before.
- Opt-in CORS for browser pages (#1370). New `cors.allowOrigins`: exact origins (up to 16; https, or `http://localhost` on devnet only; no wildcards). A listed origin gets a preflight answer allowing the payment headers (`x402-payment`, `x402-session-sequence`, `x402-budget`, `x402-budget-signature`, `x402-budget-reserve`) and, on every response, `access-control-allow-origin` with the receipt and offer headers exposed. Off by default: no origin is allowed and responses are unchanged.
- `rap-provider test-page` (#1370): serves a starter test page on `http://localhost:5173` (loopback only, strict CSP), built into `dist/page`. A browser wallet (any Wallet Standard wallet, such as Phantom or Solflare) opens a devnet Budget that only the provider may join, the page pays calls from it with a spender key that lives in the tab, checks each receipt (signed by the provider, over this request and answer, naming this Budget), and closes the Budget with one signature. Refuses mainnet providers and offers before signing; explains a missing CORS origin, a missing Budget offer and an unregistered provider in plain words; remembers an open Budget's address (never a key) so it can be closed after a reload. The command reads `provider.json` when present, refuses a mainnet config and says what to add.
- `rap-provider doctor` checks the public address really reaches this provider (#1371). It reads `<publicUrl>/.well-known/reddi-agent.json` and fails when the address answers with another wallet or network, or with something that is not a Reddi Agent Protocol provider (a stale address, another machine, the model server). Before, it only checked that `/healthz` answered. No answer (or a 502 to 504 from the tunnel) stays a warning, since doctor is often run before `start`. For a Tailscale `ts.net` address it looks the name up in public DNS (1.1.1.1, 8.8.8.8) and connects to that address, so the check goes through Funnel the way a buyer outside the tailnet would, and it gives the `tailscale funnel --bg <port>` command when the name has no public record (a warning on devnet, a failure on mainnet, like `localhost`). When the Tailscale CLI is installed it reads `tailscale funnel status --json` and fails if Funnel exposes anything other than the kit's port, such as Ollama. It also lists the web pages `cors.allowOrigins` lets call the provider, so a viewer can see a test page is allowed. New guide: `docs/PROVIDER-PUBLIC-ADDRESS.md` (Funnel on macOS, Windows and Linux; Cloudflare named tunnel alternative).

### Fixed

- The kit runs natively on Windows. A key file's privacy is checked against its Windows access list (by security identifier, read through .NET in Windows PowerShell) instead of Unix mode bits, which Windows reports as 666 for every file, so the kit used to refuse every key on Windows. A key file other accounts can read is refused with `rap-provider wallet protect` as the fix. `~\` paths expand like `~/`. CI now runs the kit's tests and a CLI smoke run on Windows, macOS and Linux.

## 0.6.0 — 2026-12-08

### Added

- The Solana Agent Registry, opt in (#1354). The provider serves its ERC-8004 registration file at `/.well-known/agent-registration.json`, made from its ADL (listing, ADL, endpoint, paid wallet, `x402Support: true`). `rap-provider agent-registry register` registers it on the Solana Agent Registry (the 8004-solana program, through the `8004-solana` 0.8.5 SDK) after checking the provider serves the current file and the wallet holds at least 0.01 SOL, sets the asset's agent wallet to the provider wallet, and records the asset as `solanaAgentRegistry.asset` (or `RAP_SOLANA_AGENT_ASSET`); the provider's ADL then names it under `extensions.identity.registrations`. `update` fixes a drifted URI or agent wallet; `status` checks both sides of the link. `--dry-run` sends nothing. Never sends twice, and adopts an asset the wallet already owns. Needs `@redditech/agent-protocol` 0.5.0.
- A provider can be priced in `SOL`. The escrow has no metered SOL lock for a provider, so a SOL provider is paid only from pooled Budgets locked in SOL: it offers no lock (a 402 offers a Budget slice only), refuses a lock header with `budget_required`, refuses every paid call with `budgets_off` while `budgets.enabled` is off, and takes no session ledger. Its slices are paid out to its wallet with no token account created. Its ADL names SOL with no mint, its listing's price mint is `"SOL"`, `/.well-known/reddi-agent.json` reports `settlement: "budget"` and `mint: null`, and `rap-provider doctor` checks the treasury's SOL account instead of token accounts. The config refuses `mint`, `payoutAccount`, `sessions.enabled`, `refundAccountSubsidy` and `lockBoundDelegations` for SOL. Needs `@redditech/agent-protocol` 0.5.0.

## 0.5.0 — 2026-11-29

### Added

- The provider's ADL now states what it could not before (ADL v0.3 media units and Budget terms, `@redditech/agent-protocol` 0.4.0). With `budgets.enabled`, the ADL's charge intent carries `budget: { acceptedJudges, minReservation }`, so a buyer's agent can tell from the document alone that the provider takes pooled Budgets and which judges it accepts. New optional `price.outputUnit: { unit, tokensPerUnit }` for a provider that sells seconds, images, characters or pages and counts them as output tokens: it goes into the ADL's price, so a buyer reads a price per unit. `/.well-known/reddi-agent.json` carries the same (`pricing.outputUnit`, `budgets`). Neither changes how a call is metered, settled or receipted. Run `rap-provider register` again after upgrading so the listing holds the new document.

### Fixed

- `rap-provider register` (and its dry run) no longer refuses a provider whose input tokens are free (`inputPerMillion: "0"`), such as media desks that charge only for output. The listing sends `priceInputPerMillionBaseUnits: "0"`; the output price must still be above zero.

## 0.4.2 — 2026-11-27

### Added

- Emergency pause. A paid call is refused with `503 protocol_paused` (`charged: false`, `retry-after: 300`) while the program is paused, read from the pause account at most every 30 s once the RPC's cluster is confirmed; a pause that has ended, or a program without the pause account, does not stop calls. Budget reserves answer `protocol_paused`, and the sweep reports a payout refused while paused as `paused` and retries it on the next sweep. Each is logged once per pause (or slice) with `alert: true`. Needs `@redditech/x402-solana` 0.2.2, whose builders add the pause account.

### Breaking

- Breaking for a `LockLease` written outside the kit (the exported interface changed; the kit's own stores and a handler built with them need no change). A lease is released by the token its claim returned. `LockLease.claim` now resolves to a token (a string) or `false`, and `LockLease.release(key, token)` ends the lease only when the token is the one that claimed it. Before, a holder that ran past its lease's time could end the next holder's lease on the same instance when it finished, so the provider-wide rent check of a reserve was not exclusive once a check took longer than 30 s. `MemoryLockLease` and `PostgresLockLease` both follow the new contract; the `provider_kit.leases` table is unchanged. A `LockLease` written outside the kit needs the same two changes.

### Fixed

- A budget reserve above the provider's own offer is taken, up to the budget's per-provider cap (its total when it has none). RAP's relay raises a slice by at least a quarter of that cap, so a provider cannot ask for many tiny raises; the kit refused any reserve above its offer (ten calls' worst case, at least `budgets.minReservation`), so the first call from a RAP Budget failed with `invalid_reserve` whenever ten calls cost less than a quarter of the cap (for a default 5 USDC Budget, a short call to the humaniser or writing-style provider). The app's own sandbox desk has taken such raises since #1140. Found by the layer 2 Surfpool test (`npm run test:surfpool:stack`, #1202).

## 0.4.1 — 2026-11-26

### Added

- Limits on what a pooled budget can cost a provider before it is paid, each checked before anything is signed and each with a default: `budgets.maxReservesPerHour` (6 reserves and raises for one budget in an hour, else `429 budget_reserve_limit`), `budgets.maxPriorityFeeLamports` (600 lamports of priority fee on a reserve, else `invalid_reserve`), `budgets.maxFrontedRent` (0.05 SOL of rent held in reservations at once, else `503 provider_budget_slots_full`; raises go on) and `budgets.maxPayerAccountsPerDay` (3 payers' token accounts created a day; past it the payout is sent without one and `budget_payer_account_missing` is logged as an alert).
- A slice is remembered when its reserve is signed, not when its first call is served. A reservation whose first call failed is now settled by the sweep: nothing is posted, and a payout after the budget's dispute window closes it and returns its rent. A reserve that was signed but did not land leaves the budget usable, and the sweep reads a slice's size from the chain when a reserve's result was not recorded.
- The sweep takes each budget's lease (the one a call holds while it is served) and works from the slice as stored at that moment, so a sweep that runs across a raise or a call cannot write an older copy of the slice back. A budget that is busy is left for the next pass. `BudgetDeskDeps.lease` and `leaseMs` (optional) carry the handler's lease into a desk built in code.
- A budget-paid call's spender signature is checked before the budget's lease is taken, and while the sweep waits for a budget (up to 5 s) new calls of it are answered `409 budget_call_in_progress`, so requests cannot keep the sweep from posting a total. A due slice that stays busy is logged as `budget_sweep_busy`, as an alert once it has stopped taking calls.
- `budgets.maxFrontedRent` counts a reserve that is signed and still on its way, and its check and the record of the reserve are one step for the whole provider, so reserves for several budgets sent at once cannot each see room for itself.
- The slice of an earlier budget at the same address is finished (`onBudgetDone` called, record marked done) before a reserve or call of the next budget there replaces its record; if that fails, the reserve is refused unsigned.
- `ProviderChain.readRentExempt` (optional): the rent of a reservation account, read from the cluster. Without it a fixed estimate is used. `BudgetSliceStore.payerAccountsSince` (optional): the day's count of payers' accounts across instances; the three stores in the kit have it.
- `rap-provider doctor` has a "Pooled budgets" check: with `budgets.enabled`, it warns when the provider's wallet is not a registered agent on its network, because a budget's reserve needs a registered payee. Its suggested `spl-token create-account` command now names the fee payer.
- `examples/budget-call.mjs`: the buyer's side of a budget-paid call from start to finish (open a budget, reserve a slice, numbered calls, receipt checks, close).
- README: the quickstart says to set `sessions.enabled` where it is needed, names the fee payer when creating the token account, and says that taking budgets needs a registered provider.

### Changed

- Pooled budgets are accepted with `network: "solana-mainnet-beta"`, under the same rules as devnet: the budget's token must be the provider's price currency, and a judge it names must be in `budgets.acceptedJudges`. The escrow program on a network must include the budget instructions for budgets to run there.
- Closing a paid slice of an earlier budget no longer creates token accounts: that call moves only the reservation's rent. A payout creates the payer's token account only when it is missing.

## 0.4.0 — 2026-11-26

### Added

- Pooled budgets, devnet only and off by default (`budgets.enabled`; refused on mainnet until the budget instructions are released there). A provider takes calls paid from its slice of a budget in its own price currency: the `402` offers a slice, the kit checks and co-signs the spender's reserve transaction, verifies the spender's signature on every call, meters each call into a signed receipt, and its sweep posts the total, closes an expired budget and pays out. Slices are kept in `budgets.file`, or in Postgres on a serverless host (`provider_kit.budget_slices`, migration `20261124180000_provider_kit_budgets.sql`). Requires `@redditech/x402-solana` 0.2.0.
- `budgetCallPricing`: an optional per-call hook that sets what a budget pays for a call (at most its cost) and may add a `bonus` block to the receipt. A failing hook refuses the call. `budgetCallPricingVoided` reports a priced call refused afterwards, and `onBudgetDone` reports each settled slice from the sweep.
- The sweep's payout and close transactions first create the provider's and the payer's token accounts if either is missing (associated token program `CreateIdempotent`), so a payer who closed their account after locking cannot stall a payout. The provider pays the rent, and only for an account that does not exist yet.
- Follows the budget program's audit round 4 rules through `@redditech/x402-solana`: a reserve the provider co-signs may carry at most one compute-unit limit and one capped compute-unit price, and the `budget_reserved` log shows the most it could cost (`maxFeeLamports`). After a spender closes a budget early (no allowlist), the sweep waits until the end of the open period plus the dispute window before paying out.
- A budget call may carry any call number above the last one served, not only the next one: the spender numbers its calls and signs each number once, so a call that failed on the way leaves a gap instead of a number that would have to be signed again over another body.
- Budgets whose spender is a P-256 key (flag `0x08`, such as a key held in a cloud KMS): the kit checks the reserve's secp256r1 approval, made for this provider's cluster, co-signs as the only signer, and verifies each call's P-256 signature (`x402-budget-signature` carries the 33-byte key and the 64-byte signature).

### Known limits

- Budgets: the provider pays the network fee of every reserve and raise it co-signs and the rent of the accounts its payout needs, and 0.4.0 does not yet limit how often a spender may ask for one or close a reservation whose first call failed before the budget ends. Devnet only for that reason; see README "Pooled budgets". Limits come before budgets are accepted on mainnet.

## 0.3.1 — 2026-11-24

### Changed

- Requires `@redditech/x402-solana` 0.1.3, so a provider refuses, before anything is served or remembered, an escrow opted in to the delivery check (`402 delivery_escrow_declined`) and an escrow carrying flag bits this version does not know (`402 unknown_escrow_flags`). Either could otherwise be served and never settled, leaving the buyer free to refund. Upgrade before an escrow program with the delivery check is in use on your network.

## 0.3.0 — 2026-11-23

### Added

- Serverless hosts: `createServerlessProvider` runs a provider on a host with many short-lived instances (Vercel and similar). It reads the wallet keypair, the private system prompt and the model key from environment variables, mounts the provider under a path, and gives `handle(request)` and `sweep()` for a cron job. It refuses to start without any of them, and refuses sessions and the refund-account subsidy, which still keep their state in one process.
- Postgres stores (`postgresProviderStores`) for everything a provider remembers: accepted locks, a lease per lock, answers waiting for their settle, settles not yet known to land, and the model's limits. Every instance of one provider shares them. The tables and a least-privilege role are in this repository's `provider_kit` migration. The kit has no database driver dependency: pass a `pg` Pool.
- `loadProviderKeyFromEnv`, the provider key from an environment variable; `redactLogEvent`, which takes URLs out of log events.
- Claude models through the Anthropic API (`upstream.provider: "anthropic"`, with `effort` and `thinking`), and a `capacity` setting: when the model is at its per-minute or per-day limit, a call is refused with `503 provider_busy` before any lock is read.
- When the payer's token account cannot receive the unused part of a lock, the settle returns it to a fresh account the provider creates for the payer, so a payer cannot block the settle.

### Changed

- The minimum lock counts one token a UTF-8 byte of input, and the request body limit is enforced while the body streams in. Sessions are offered on devnet only.
- A held answer is given only to the payer of its lock, checked by the escrow address the payer's wallet and nonce derive, and only for the lock instance the payer signed for. Another wallet that names the escrow is refused before any lock is read.
- A pending settle records its payer and lock slot. The sweep declines only the lock it recorded; a record without them is dropped with an alert instead of declining a later lock at the same address.

### Upgrading

- The replay key now names the lock instance, so keys stored by 0.2.x do not match. Deploy 0.3.0 when the sweep shows no pending settles.

## 0.2.1 and earlier

First public releases were 0.2.0 and 0.2.1 (2026-11-22).
