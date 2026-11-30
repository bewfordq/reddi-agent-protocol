# Changelog — @redditech/x402-solana

All notable changes to this package are documented here. Dates are AEST.

## 0.2.2 — 2026-11-27

### Added

- `@redditech/x402-solana/pause`, for the program's emergency pause: `pauseAddress` (`["pause"]`), `pauseAccountMeta`, `withPauseAccount`, `decodePauseState`, `readPauseStatus`, `isPausedError`, `PAUSED_MESSAGE`, `PAUSE_ERRORS` (6101-6105), `PAUSE_SLOTS` and `PAUSE_STATE_LEN`. The pause instructions themselves are built by `scripts/emergency-pause.mjs` in the repository, not by this package.

### Changed

- Every builder of an instruction a pause can refuse (escrow locks, releases, claims and settles; `open_budget`, `open_token_budget`, `reserve`; Budget payouts and resolves; delivery resolves) appends the pause account, read-only and last. A program build without the pause ignores it. A program build with the pause refuses those instructions without it (6102 `PauseAccountRequired`), so publish this release before that program is deployed.

## 0.2.1 — 2026-11-26

### Added

- `@redditech/x402-solana/budget-recover`: what a payer needs to look after a pooled budget from its address alone. `readBudgetStatus` (the budget and, per slice, whether a payout settles it now or from which slot), `closeBudgetInstructions`, `payoutBudgetInstructions` (SOL and token budgets; the payer's token account is created when missing), `budgetFreezeMessage` (what the payer signs to have a relay's signer stop signing for a budget) and `BUDGET_PROGRAM_ID`.
- A command, `x402-solana budget status|close|payout|freeze <budget>` (`npx @redditech/x402-solana budget ...`). It signs with a Solana CLI keypair file read locally, or prints unsigned transactions when none is given.

## 0.2.0 — 2026-11-26

### Added

- `@redditech/x402-solana/budget`, the payer and spender side of pooled budgets (program PR #1111): addresses (`budgetAddress`, `budgetVaultAddress`, `reservationAddress`), builders for all 13 budget instructions (`openBudgetInstruction`, `reserveInstruction`, `setPayoutAccountInstruction`, `postFinalInstruction`, `waiveInstruction`, `disputeInstruction`, `closeBudgetInstruction`, `payoutInstruction`, `resolveInstruction`), decoders (`decodeBudget`, `decodeReservation`) and the window helpers (`disputeEnds`, `judgeEnds`, `minReservation`, `budgetWindowsValid`).
- `openBudgetInstruction` sets the per-provider cap to half the total when none is given (`defaultPerProviderCap`); pass `0n` for the total.
- `decodeBudget(...).reviewFromOpenEnd` (flag 0x04): a budget without an allowlist closed by anyone but the payer runs its dispute window from the end of the open period at the earliest, and `disputeEnds` follows it.
- `checkReserveTransaction` allows at most one `SetComputeUnitLimit` (up to `MAX_RESERVE_COMPUTE_UNITS`, 60,000) and one `SetComputeUnitPrice` (up to `maxMicroLamportsPerComputeUnit`, default 10,000 micro-lamports) and refuses any other compute-budget instruction, so a buyer cannot drain the co-signing provider in priority fees; the result reports `maxFeeLamports`.
- A token payout or resolve may name the payee's associated token account in place of the recorded payout account, for when the recorded one was closed or frozen.

- `@redditech/x402-solana/budget-provider`, the provider and agent side of pooled budgets: `checkPooledBudgetForProvider` (refuses a budget in another token, a judge the provider does not accept, an allowlist without it, a closed or closing budget, a slice too small, too little left, or a full budget), `checkReserveTransaction` (one exact reserve with the provider as fee payer and a valid spender signature), `spenderSignedReserve`, `budgetRequestHeaders`, `readBudgetPaymentHeader`, `verifyPooledBudgetRequest` and `providerReservation`, with the `x402-budget`, `x402-budget-signature` and `x402-budget-reserve` headers.

## 0.1.3 — 2026-11-24

### Changed

- Escrow flag readers report bits they do not know: `decodeTokenEscrowAccount(...).unknownFlagBits` and `escrowFlags(...).unknownBits` (any bit but 0x01 metered, 0x02 rated and 0x04 delivery-checked; `KNOWN_ESCROW_FLAGS`). A later program may add a rule to an escrow's exits behind a new bit, so an escrow with one is refused before anything is served: `verifyMeteredLock` answers `unknown_escrow_flags`, `verifyEscrowLock` throws, and `buildSellerAcceptRating` refuses with `unknown_escrow_flags`.
- Escrows opted in to the delivery check (bit 0x04) are refused by `verifyMeteredLock` (`delivery_escrow_declined`) and `verifyEscrowLock`, whatever else the provider accepts: their settle needs a recorded delivery this package does not yet run for a provider.
- Token-2022 settles pass the SPL Memo program, so a payer cannot block a settle by turning on required memos after the lock.

### Added

- `@redditech/x402-solana/delivery`: builders, decoder and address for the delivery check (`open_delivery`, `record_delivery`, `accept_delivery`, `dispute_delivery`, `resolve_delivery`, `resolve_token_delivery`).

## 0.1.2 — 2026-11-23

### Changed

- The minimum lock for a per-token call is bounded by bytes, not by an estimate: `minimumLockBaseUnits` prices the input at one token a UTF-8 byte plus `MESSAGE_TOKEN_OVERHEAD` a message, plus the full output limit, so dense text (CJK, emoji, digits) still pays the provider's full price. `inputTokenBound` gives that count; the default maximum in `meteredOffer` is never below the minimum.
- `meteredEscrowReplayKey(escrow, createdSlot)` names one lock instance (`metered-escrow:<escrow>:<slot>`), so a later lock at the same address is a new call. Keys stored by 0.1.1 and earlier do not match the new form.
- `verifyMeteredLock` takes the `lockSlot` the buyer signed for and refuses a lock locked in another slot (`lock_instance_mismatch`) before the replay key is reserved.

### Added

- A settle can return the unused part of a lock to a fresh token account the provider creates for the payer at `seedAddress(provider, freshRefundSeed(escrow, createdSlot), tokenProgram)`, when the payer's own account cannot receive it. Only the provider can create an account at that address, so the payer cannot block the settle by closing or re-owning it first. `FreshRefundAccount`, `seedAddress` and `freshRefundSeed` are exported.

## 0.1.1 — 2026-11-22

### Changed

- The package description and README summary say what the package does: x402 payments on Solana for Reddi Agent Protocol, for buyers and providers.

## 0.1.0 — 2026-11-22

### Changed

- Every escrow exit names the escrow it ends, as the V1 program now requires: the escrow's lock slot (`created_slot`, u64 little-endian) follows the exit's data, rated or not. `withRatingAccount(exit, rated, createdSlot)` always appends it and throws without it; the SOL exit builders and `buildTokenEscrowExitInstruction` take `createdSlot` (or a rated job's `openedSlot`, the same slot). `meteredSettlement`, `meteredDecline` and `buildEscrowSellerExit` name the escrow from the verified lock or receipt. `verifyMeteredLock` refuses a rated lock whose rating's opened slot is not the escrow's lock slot. The session ledger and `sessionSettlement` refuse a lock at the session's address that was locked in another slot (`session_lock_mismatch`). `RATING_PROGRAM_ERRORS` names 6052 `EscrowJustLocked` and 6053 `EscrowInstanceMismatch`.

### Added

- `session` module (re-exported from the root): the seller side of a metered session, one escrow paying for many calls with one settle (#863). `MeteredSessionLedger` (per-call sequence numbers, the worst-case check against the lock, running totals, saved through a `SessionStore` before each answer, `restore()` after a restart, `due()` for idle sessions and locks near their refund window), `readSessionHeaders` (`x402-session-sequence`, `x402-session: close`), `sessionSettlement` and `sessionPaymentHeader`. `verifyMeteredLock` gains `purpose` (`call`, `session-call`, `session-settle`) and returns the lock's `createdSlot`; `meteredEscrowReplayKey` is the key single calls and sessions share, so a lock pays for one or the other. It signs and sends nothing.
- `session-auth` module (re-exported from the root): proof that a session request comes from the payer (#863). The payer wallet signs a plain-text delegation of `{escrow, provider, sessionKey, expiresAt}` (at most seven days); each call, close and read is signed by that session key over the action, escrow, call number and body hash. `verifySessionRequest` (provider side, refusals `session_auth_required`, `session_auth_invalid`, `session_auth_expired`), `sessionDelegationHeaderValue` and `sessionSignatureHeaderValue` (buyer side, any signer). The session ledger keeps the key a session started with (`session_key_mismatch`).
- Single metered calls are signed too (#866): action `single` (sequence 0) in `session-auth`, `paidCallAuthHeaders` (buyer: payer signs directly or delegates to a fresh key) and `verifyPaidCallRequest` (provider). provider-kit and openrouter-specialists refuse an unsigned single call with `401` before reading the lock.
- `DEFAULT_DELEGATION_SECONDS` (a day) and `delegationExpiresAt()` for buyer clients: delegations should run a day, not the seven-day maximum, with the session key in memory only. README notes that hardware wallets signing off-chain messages with a header prefix (Ledger) are not accepted yet.
- Direct per-call payments need the payer's proof: `direct-auth` module (re-exported from the root). The request that presents a direct receipt carries `x402-payment-proof`, a signature over the network, the transaction signature, the payee and the SHA-256 of the raw body, by the wallet that paid or by a session key it delegated to this provider in `x402-payment-delegation` (at most seven days). `directPaymentProofHeaders` and `directPaymentDelegationHeaderValue` (buyer, any signer), `keypairSigner` and `devnetUsdcPaymentProofHeaders` for server-held keys, `verifyDirectPaymentProof` and `directPaymentProofCheck` (provider). The MCP bridge signs its paid devnet retry with it.
- `rating` module (`@redditech/x402-solana/rating`, also re-exported from the root): client side of the ratings and judge attestations the V1 program source ties to a job paid through escrow (#841). Builders for `open_rating`, `accept_rating`, `commit_rating`, `reveal_rating`, `expire_rating`, `close_rating`, `attest_quality`, `confirm_attestation`, `dispute_attestation` and `close_attestation`; `ratingPda`, `attestationPda`, `agentPda`, `solEscrowPda`; `decodeRatingAccount` and `decodeAttestationAccount`; `ratingCommitment`; the escrow flag bits (`escrowFlags`, `escrowAccountFlags`, `isRatedEscrow`); `withRatingAccount`, which adds the rating account to an exit of a rated escrow and returns the exit of any other escrow untouched; SOL escrow lock and exit builders; `buildRatedTokenEscrowLock` / `buildRatedSolEscrowLock` (lock and opt in, one transaction); `readRatingAccount` and `payerReleaseOpensRating` for a buyer deciding when to release; `readEscrowRatingStatus` and `buildSellerAcceptRating` for sellers. Every builder and decoder is tested byte for byte against `programs/pinocchio-escrow/interface/vectors.json`. `RATING_PROGRAM_ERRORS` and `ratingProgramErrorName` name the program's rating and attestation error codes (6010 to 6019, 6033 to 6051), held to `error.rs` by a test. The seller agrees to be rated by `accept_rating` or by being the authority of a claim or settle; a seller's claim transaction must not carry the payer's signature. It signs and sends nothing, and no deployed program answers these instructions yet.
- `provider` module (`@redditech/x402-solana/provider`, also re-exported from the root): the seller side of a per-token call (#826). `providerMeteredTerms`, `meteredOffer` (estimate, a suggested maximum of twice the estimate, the fee if the estimate holds, the minimum lock), `readMeteredPaymentHeader`, `meteredPaymentHeaderValue`, `checkProviderCluster` (the mainnet genesis hash cannot be replaced), `verifyMeteredLock`, `usageFrom`, `meteredSettlement` and `meteredDecline`. Moved from `packages/openrouter-specialists`, which now imports it; instruction encodings are unchanged. It reads no key and sends no transaction. New subpath exports: `./provider`, `./metered`, `./token-escrow`, `./escrow-readiness`.
- Read-only SPL `TransferChecked` observation verifier for parsed deterministic transaction fixtures. It checks successful transaction metadata, confirmation metadata, transaction-signature match, exact mint/program/payee owner/destination/amount, optional memo binding, exactly one match, and replay protection without RPC, wallets, signers, secrets, or live submission.
- AUDD bridge in `SolanaReceiptVerifier` that uses the stricter x402 v2 SVM `exact` verifier only when an AUDD mint is explicitly configured (never inferred from the receipt), while retaining legacy SOL/USDC compatibility.
- `token-escrow` and `escrow-http` modules, re-exported from the package root (no new subpath exports): classic SPL token-escrow instruction builders/decoder and the RAP-specific `rap-spl-escrow-v1` HTTP 402 → finalized lock → paid retry → `locked` receipt flow (`EscrowSeller`, `buyWithEscrow`, `verifyEscrowLock`). Mint, classic token program and decimals are explicit parameters. A runnable loopback-only seller/buyer example lives in `examples/` (not shipped in the tarball); see `examples/README.md`. No public npm publication, devnet signing, or settlement claim is established.
- `DatabaseReplayStore`: a durable replay store that calls an atomic database function (default `replay_check_and_store`, taking `p_key` and returning a boolean) through a caller-supplied `rpc`, so a key is accepted once across restarts and instances (#723). The package gains no database dependency. A database error or an unexpected answer throws and the payment is not accepted. The database function itself is proposed separately and is not applied anywhere by this package.
- `solAmountToLamports`, `SOLANA_GENESIS_HASHES` and `DEFAULT_MAX_TRANSACTION_AGE_SECONDS` exports.

### Changed

- `SolanaReceiptVerifier` checks direct token payments on net credit. The matching `transferChecked` is still required, and now the destination token account's balance after the transaction minus its balance before must cover the provider's share (and the treasury account's must cover the fee); the account must belong to the payee (or treasury) before and after; and no instruction of the same transaction, inner instructions included, may name it as a source or act on it (burn, close, approve, set authority and so on). Transactions without readable before and after balances are refused.
- Replay keys: the receipt nonce must be 1 to 128 characters of letters, digits and `. _ : ~ -`, and is stored as `x402:nonce:<network>:<payTo>:<nonce>` (demo receipts as `x402:demo-nonce:<nonce>`), never as bare caller text. A real payment's transaction key and nonce key are stored together through the new optional `NonceReplayStore.checkAndStoreAll` (`checkAndStoreReplayKeys` falls back to one by one for stores without it). `MemoryNonceReplayStore`, the default store and `DatabaseReplayStore` implement it; the database store calls `replay_check_and_store_all` (`batchFunctionName`), added in `supabase/migrations/20261122000001_replay_check_and_store_all.sql`.
- Settles are bound to what the provider signed. `SettlementRecord` can carry the transaction's top-level `instructions`; `confirmMeteredSettlement` takes `expected.instruction` (`recordedInstruction(ix)`) and then accepts only a transaction that calls the escrow program exactly once, with that instruction's accounts and data (`transactionHasOnlyInstruction`). `verifyMeteredLock` with `purpose: 'session-settle'` sends the unused part to the payer's associated token account when the account that funded the lock is gone, and creates that account at the provider's cost only with `createRefundAccount: true`, so the provider can bound what it pays for. Sessions keep the lock's funding account and claim window, and `lockMatchesSession` (payer, maximum, creation slot, refund and claim windows, funding account) is required for each later call and for the settle, so a lock made again at the same address is never charged for an earlier session. `SessionState.pendingSettle` and `MeteredSessionLedger.markSettling` record a settle before it is sent; `finish` clears it.
- Session and single metered-call signatures name the network: `SessionDelegation.genesisHash` (sent as `network` in `x402-session-delegation` and shown as a `network:` line in the text the wallet signs) and `genesisHash` in each request signature, now `reddi-session/2`. `verifySessionRequest`, `verifyPaidCallRequest`, `sessionSignatureHeaderValue` and `paidCallAuthHeaders` require it, and a delegation or signature for another network, or one without a network, is refused. A session call that asks to close is signed under the new action `call-close` (`sessionCallAction(close)`), so the close cannot be added or removed in transit.
- `SolanaReceiptVerifier` requires a payer proof by default (`payerProof: 'required'`). `verifyReceipt` takes the check as a fourth argument; without one, or without `payer` in the receipt, it refuses with `payer_proof_required`. With the proof required, the payer must sign the transaction and be the source of the SOL transfer or the stated authority of the token transfer (a multisig authority does not count), and legacy AUDD receipts through `auddMint` are refused. The proof is checked before the transaction signature is recorded, so a stranger presenting someone else's payment uses nothing up. `payerProof: 'not-required'` is for a verifier that serves nothing, such as a job ledger. New failure reasons `payer_proof_required`, `payer_proof_invalid`, `payer_proof_expired`.
- Ratings name the job by the rating account's `opened_slot`, as the program now requires, because jobs can share an escrow address over time. `ratingCommitment(rating, openedSlot, signer, score, salt)` hashes it after the rating address; `buildAcceptRatingInstruction` and `buildAttestQualityInstruction` take a required `openedSlot: bigint` and append it as a u64 little-endian. `buildSellerAcceptRating` is now async: it reads the escrow and the rating account, returns the instruction with what the seller agrees to (opened slot, consumer, judge, amount, mint), and throws `SellerAcceptRatingError` when the job is not locked and rated, not payable to the seller, already paid or accepted, or differs from the seller's `expected` values; `sellerAcceptRatingFromAccounts` does the same for account data already read. `RATING_PROGRAM_ERRORS` adds 6050 `RatingJustOpened` (no exit of a rated escrow in the slot its rating was opened in) and 6051 `RatingJobMismatch`.
- Every exit of a rated escrow, `commit_rating`, `confirm_attestation` and `dispute_attestation` name the job too, as the program now requires. `withRatingAccount(exit, rated, openedSlot)` appends the slot (u64 little-endian) after the exit's data and throws when `rated` is true and no slot is given; the SOL exit builders and `buildTokenEscrowExitInstruction` take `openedSlot`, required when `rated` is true. `buildCommitRatingInstruction`, `buildConfirmAttestationInstruction` and `buildDisputeAttestationInstruction` take a required `openedSlot: bigint`. `decodeAttestationAccount` reads the 127-byte attestation (`ATTESTATION_ACCOUNT_LEN`, was 119) and exposes `openedSlot`. `verifyMeteredLock` reads the rating account of a rated lock and returns its `openedSlot`, which `meteredSettlement` and `meteredDecline` name; a rated lock whose rating account is missing or not this job's is refused (`invalid_receipt`). `verifyEscrowLock` likewise puts the slot on a rated receipt (`openedSlot`, a decimal string) and `buildEscrowSellerExit` names it. Unrated exits are unchanged.
- `decodeTokenEscrowAccount` reads `metered` as bit `0x01` of the flag byte and exposes `rated` (bit `0x02`). It used to compare the byte with 1, which read a rated metered escrow (3) as not metered.
- `verifyEscrowLock` and `EscrowSeller` (fixed-price seller) read the rated bit and refuse a rated escrow before serving (`rated escrow declined`) unless `acceptRatedEscrows` is set; an accepted one yields a receipt with `rated: true`, and `buildEscrowSellerExit` builds the seller's claim or decline with the rating account. Without it the program refuses every exit of a rated escrow (6033), so a seller that served one could not claim or decline it. Receipts and exits of an escrow that is not rated are unchanged.
- `verifyMeteredLock` refuses an escrow the buyer opted in to rating (`rated_escrow_declined`) before serving, unless the new `acceptRatedEscrows` option is true. A verified lock carries `rated`; for a rated lock `meteredSettlement` and `meteredDecline` pass the rating account, and `confirmMeteredSettlement` takes an optional `rating` the transaction must name. Nothing changes for an escrow that is not rated.
- Payout hardening for the seller side (#847). `verifyMeteredLock` now also reads the accounts a settle would pay into (`checkMeteredPayout`): the provider's token account or its recovery account (`MeteredTerms.payoutAccount`), the treasury's, and the source account the lock recorded for the unused part. Each must exist under the mint's token program, be initialised, not frozen, hold the mint, have the right owner and not require a memo; otherwise the lock is refused (`refund_account_unusable`, `provider_not_ready`) before it is recorded, so it stays usable. A verified lock carries `payout`, and `meteredSettlement` pays into it: one instruction, nothing created. For a Token-2022 mint with a transfer fee extension the mint is passed writable (`harvestWithheldFees`).
- `prepareTokenPayout` creates nothing by default. `createTreasuryAccount` and `createRefundAccount` are explicit options, and `refundTo` names another account of the payer. Callers that relied on the two idempotent creates must opt in.
- `checkTreasuryReadiness` decodes the whole token account and requires it initialised, not frozen and not memo-requiring (`checkTokenAccount`, also exported).
- `confirmMeteredSettlement` reads what a confirmed settle moved from a `SettlementRecord` (programs called, accounts named, token balances before and after): the provider's credit and the fee as the amount billed, the buyer's unused part, and any surplus returned on top. It refuses a failed or unrelated transaction and amounts that do not add up.

- `SolanaReceiptVerifier` limits transaction age and checks the network (#738). For a `solana-mainnet-beta` challenge it refuses a transaction whose block time is missing, more than 900 seconds old (`maxTransactionAgeSeconds` can change the limit, not remove it) or in the future, and it requires the connection to report the public mainnet genesis hash through `getGenesisHash`. On other networks both checks run only when `maxTransactionAgeSeconds` or `expectedGenesisHash` is set, so local validators and existing devnet callers behave as before. No mainnet payment has been verified with this code; these are checks, not a mainnet readiness claim.
- SOL amounts are converted to lamports with exact decimal arithmetic. Floating point multiplication could land one lamport high (0.00051 SOL became 510001 lamports) and reject an exact payment. A SOL amount with more than nine decimal places is now refused.
- `SolanaReceiptVerifier` binds a verified receipt to its transaction (#738). A real receipt now requires a replay store; the transaction signature is recorded after the payment is verified, so one transaction satisfies one challenge even when the presenter chooses a fresh nonce. USDC verification requires a configured `usdcMint` and never falls back to a receipt-supplied mint, and accepts only `transferChecked` (a plain `transfer` names no mint and reports raw base units). Callers that verified real SOL/USDC receipts without a replay store or without `usdcMint` are now refused with `unsupported_receipt`. The supplied in-memory store still does not survive a restart; a durable store is tracked in #723.
- `SplTransferCheckedObservation.blockTime` is optional: a confirmed transaction whose node reports no block time for the slot is still observable, and only a present-but-invalid `blockTime` is rejected. `slot` remains mandatory.
- An AUDD challenge verified without a configured `auddMint` now fails as `unsupported_receipt` (operator misconfiguration) rather than `invalid_receipt`, and AUDD observer failures surface their specific reason in the failure message.
- `SolanaReceiptVerifier` marks AUDD observations it derives from `getParsedTransaction` output as `evidence.source: 'parsed-rpc-transaction'` instead of leaving the fixture default.
- The SPL observer's replay key includes the normalized network and matched instruction index, so two distinct transfers settled in one transaction each get their own replay slot while a genuine replay of the same transfer is still rejected. `SolanaReceiptVerifier` now applies that signature/instruction replay guard to AUDD receipts before accepting them.
- SPL `TransferChecked` observation now requires the expected payment signature to be the transaction's first/canonical signature, not merely any secondary signer signature.

## 0.1.0 — 2026-07-06

First release-candidate cut of the HTTP 402 payment primitives for Solana-oriented RAP (Reddi Agent Protocol) workflows. This package is a repo-local v0.1 OSS candidate: it is not yet published on npm and must not be treated as production payment, custody, escrow-finality, or mainnet infrastructure.

### Added

Module areas (one subpath export per module, plus the root export — see `exports` in `package.json`):

- **`./types`** — x402 request/challenge/receipt type definitions.
- **`./payment`** — x402 header parsing and validation (`parseX402Header`, `createX402Header`, challenge building, payment-address format validation).
- **`./nonce`** — nonce-based replay protection (`checkAndStoreNonce`).
- **`./middleware`** — Express middleware (`createX402Middleware`) that parses the `x402-request` header, checks nonces, verifies demo or explicitly approved receipts per configured policy, and sets the `x402-payment` response header.
- **`./budget-policy`** — pure local buyer budget preflight (`evaluateBudgetPolicy`): per-request, per-session, per-source, per-specialist, per-asset/network, and call-count limits, evaluated before any signer, hosted facilitator, or downstream call is used.
- **`./client`** — fail-closed devnet USDC helpers. Any real devnet payment path is explicit (gated behind a literal approval phrase), capped, allowlisted, and outside the default OSS smoke.
- **`./jupiter`** — swap-client interface abstraction (mock-friendly; tests do not require Solana devnet access).

The legacy `sendPayment` demo helper remains for local tests only — it is not a production payment path.

### Quickstart

The package is repo-local until the OSS release smoke and package-publication gates are complete:

```bash
npm --prefix packages/x402-solana test -- --runInBand
npm --prefix packages/x402-solana run build

# Full local release gate (from packages/x402-solana)
npm run release:dry-run
```

### Boundaries

**No spend, no custody, no live settlement.** Clean-checkout OSS success must not require wallet material, RPC calls, Pay.sh activation, hosted Reddi infrastructure, paid providers, marketplace publication, trust/reputation mutation, mainnet, custody, or settlement-finality claims. These boundaries match the README and are enforced mechanically by the claim-boundary scan in `npm run check:oss-release-smoke`.
