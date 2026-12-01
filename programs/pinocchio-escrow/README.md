# V1 program (Pinocchio)

The Reddi Agent Protocol on-chain program: escrow, registry, and ratings and
judge attestations of jobs paid through escrow, built with
[Pinocchio](https://github.com/anza-xyz/pinocchio).

**Status.** This is the V1 program source (owner decision, 21 November 2026).
It replaces the Anchor program, which is archived in `archive/anchor-escrow/`
and kept as the behavioural reference its 13 escrow and registry instructions
are tested against. It has
not been deployed and has not had an independent security review. The program
on devnet today is still the Anchor build (`DEPLOY.md`). Nothing in this
directory deploys, creates keys or signs anything.

## What it is

One program, one mainnet build. The default build has 46 instructions:

| Area | Instructions |
|---|---|
| SOL escrow | `lock_escrow`, `lock_metered_escrow`, `release_escrow`, `settle_escrow`, `cancel_escrow` |
| Token escrow (USDC, AUDD, PYUSD, USDG) | `lock_token_escrow`, `lock_metered_token_escrow`, `release_token_escrow`, `settle_token_escrow`, `cancel_token_escrow` |
| Registry | `register_agent`, `update_agent`, `deregister_agent` |
| Ratings of jobs paid through escrow | `open_rating`, `accept_rating`, `commit_rating`, `reveal_rating`, `expire_rating`, `close_rating` |
| Judge attestations | `attest_quality`, `confirm_attestation`, `dispute_attestation`, `close_attestation` |
| Delivery check | `open_delivery`, `record_delivery`, `accept_delivery`, `dispute_delivery`, `resolve_delivery`, `resolve_token_delivery` |
| Pooled budget | `open_budget`, `open_token_budget`, `reserve`, `set_payout_account`, `post_final`, `waive`, `dispute`, `close_budget`, `close_token_budget`, `payout_budget`, `payout_token_budget`, `resolve_budget`, `resolve_token_budget` |
| Emergency pause | `init_pause`, `pause`, `unpause`, `set_guardian` |

The first 13 are the Anchor program's, with the same interface except that
every exit names the escrow it ends (see [Every exit names its
escrow](#every-exit-names-its-escrow)). The other 29 are this program's own: see [Ratings and attestations](#ratings-and-attestations),
[Interface of the rating and attestation instructions](#interface-of-the-rating-and-attestation-instructions),
[Delivery check](#delivery-check), [Pooled budget](#pooled-budget) and
[Emergency pause](#emergency-pause). Since the pause, the instructions that
move money in or pay a provider also take the pause account.

Not part of V1: MagicBlock PER tracking (`delegate_escrow`,
`release_escrow_per`). It sits behind the `per` Cargo feature, which is off by
default and never used for a mainnet build; the default build answers neither
selector. It is unfinished work for after the launch (issue #839): the PER
release takes no protocol fee and emits no settlement event yet.

Who may end an escrow, for SOL and tokens alike:

| Call | Who | When | Pays |
|---|---|---|---|
| Release | Payer | Any time | The whole locked amount, less the fee |
| Release (claim) | Payee | After the escrow's claim window | The whole locked amount, less the fee |
| Settle | Payee only | Any time, metered escrows only | The amount the payee names, at most the maximum, less the fee; the rest returns to the payer |
| Cancel (decline) | Payee | Any time | Everything back to the payer, no fee |
| Cancel (refund) | Payer | After the escrow's cancel window | Everything back to the payer, no fee |

The payer never chooses a smaller payout: a payer who signs a settle is
refused. A lock is not a payment until one of these calls ends it. An escrow
opted into the [delivery check](#delivery-check) adds a delivery record, a
buyer's verify window and a judge to these rules.

### Windows

Each lock names its two windows, in slots from the lock (a nominal 400 ms
each), after the amount and the nonce: `claim_window_slots` and
`cancel_window_slots`. They are stored on the escrow and nothing else decides
the timing, so a job that takes seconds can use windows of seconds. A lock is
refused with `InvalidWindows` (6031) unless

- the claim window is at least one slot,
- the claim window is no later than the cancel window, so a payee who did the
  work can always claim before, or at the latest when, the payer can refund,
- the cancel window is at most `MAX_ESCROW_WINDOW_SLOTS` (6,480,000 slots,
  about 30 days), so a payer is never kept waiting without limit.

The program has no default. Clients that name none use
`DEFAULT_CLAIM_WINDOW_SLOTS` (1,500, about 10 minutes) and
`DEFAULT_CANCEL_WINDOW_SLOTS` (4,500, about 30 minutes).

Two things follow, and both sides should know them.

For buyers: the claim opens first. On a fixed-price escrow there is no refund
route before the payee can claim, so a payee can claim once the claim window
opens, delivered or not, and a payer who does nothing pays. The lock is the
payer's commitment up to the locked amount. A buyer who wants time to judge the
work before the payee can take the money names a claim window long enough for
that, and releases early when satisfied; a buyer paying per call uses a metered
lock, where the payee is paid for what it reports and the rest returns.

For sellers: once the cancel window has elapsed the payer can refund, so the
seller's settle or claim has to land before then. What counts is the time
left when the request arrives, not the window named at lock: a buyer can lock,
wait out most of the window, and only then make the call. Before doing the
work a seller reads the escrow and the current slot and checks that
`created_slot + cancel_window_slots - current_slot` is at least its own
minimum, and serves nothing when either cannot be read.
`SELLER_MIN_CANCEL_WINDOW_SLOTS` in `packages/x402-solana` (1,500 slots, about
10 minutes left) is the floor the in-repo sellers apply, which is why client
defaults name a longer refund window than that.

### Accounts a payout can reach

A lock is refused when the money could not be paid out of it again:

- **Token escrow.** The lock is refused (`InvalidTokenAccount`) when the
  payer's source account or the payee's recipient account is frozen.
- **SOL escrow.** The runtime refuses a payout that leaves the payee's account
  holding something but less than its rent-exempt minimum. A fixed-price lock
  is refused with `PayeeNotRentExempt` (6032) unless what the payee holds plus
  the amount less the fee reaches that minimum. A metered lock pays whatever
  the payee later reports, so its payee must already hold the minimum. The
  check is made at lock; a payee that empties its wallet afterwards can still
  block its own payout until it is funded again.

Who chooses where a token payout lands:

- The payer's release pays only the recipient token account recorded at lock.
- The payee's own claim or settle may name any token account of the escrow mint
  that the payee owns, so a recorded recipient that was closed or frozen after
  the lock does not keep the payee from its money. Nobody else can redirect a
  payout, and the fee and the refund go where they always do.

Token-2022 only: tokens sent to a vault while the issuer charges a transfer fee
leave withheld fees on the vault, and a vault holding withheld fees cannot be
closed. Every exit takes the mint as a read-only account, and then such a vault
is left open, empty, with its rent. When the caller passes the mint writable,
the program first moves the withheld fees to the mint
(`HarvestWithheldTokensToMint`, which anyone may do), closes the vault and
returns its rent to the payer. Clients pass the mint writable only when a vault
has withheld fees, because a writable mint makes every such transaction contend
for one account (`harvestWithheldFees` in `packages/x402-solana`).

Token-2022 only: the owner of a receiving token account can switch on
required incoming memos (`MemoTransfer`), and then the account takes a
transfer only right after a memo instruction. A payer could do that to its
refund account after the lock and so make every settle with an unused part
fail. When an exit (any of the six token exits, or `resolve_token_delivery`)
is given the SPL Memo program (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`)
anywhere after its rating and delivery accounts, the program writes a memo
right before each transfer into an account that requires one, so the exit
lands either way. Without it such a transfer fails as before.
`meteredSettlement` in `packages/x402-solana` passes it on every Token-2022
settle.

Not changed: a transfer hook the issuer activates after a lock still stops
every exit in that mint until it is removed or the program is upgraded. A lock
while a hook is active already fails, because no hook accounts are passed. The
daily mint watch (`scripts/check-token2022-mint-posture.mjs`) is the control.

### Layouts

The windows changed two account layouts. A SOL escrow is 165 bytes, with the
two windows after `created_slot`; a token escrow is 219 bytes, with them at the
end. An escrow written by an earlier build is shorter (149 and 203 bytes) and
both builds refuse it by its size, before reading a field, with
`AccountDidNotDeserialize` (3003), so open escrows on a program that is upgraded in place should be ended
(the payee can decline at any time) before the upgrade. The decoders in
`lib/sandbox/escrow.ts` and `packages/x402-solana` read both sizes.

Each escrow has one flag byte, the byte that has always held `metered`: at
offset 132 of a SOL escrow (164 when a PER session key is stored, `per` builds
only) and at offset 202 of a token escrow. Bit `0x01` is metered, bit `0x02`
is rated. An escrow that is not rated stores 0 or 1 there, as before, so
nothing changes for it. A client that reads the byte must test the bits: a
rated metered escrow stores 3, and a decoder that compares the byte with 1, or
reads it as a Borsh `bool`, gets it wrong or fails.

It is not a line-by-line port. The goal is the same outcome for every
transaction, built the way a Pinocchio program is built:

- **No framework, no heap.** `no_std`, `no_allocator!`, a single `match` on the
  instruction selector. Nothing allocates, including error reporting and
  events (events are assembled in a stack buffer).
- **Zero-copy account records.** Each record is a `repr(C)`, alignment-1
  struct read and written in place (`program/src/state.rs`), instead of being
  deserialised into an owned value and serialised back.
- **Explicit checks, one place each.** Signer, writable, owner, derived-address
  and token-account checks are small shared functions
  (`program/src/checks.rs`, `program/src/token.rs`). A rating or attestation
  account is only ever read through one loader that checks its owner, its
  discriminator, its size and that it sits at the address derived from the
  escrow it names (`program/src/state.rs`). The settlement
  instructions of the token escrow share one validated `Open` value and one
  `drain` routine, so release, claim, settle, refund and decline differ only
  in who may call them and how the vault is split.
- **One token path for both token programs.** Classic SPL Token and Token-2022
  accounts are parsed by the same reader; transfers go through
  `TransferChecked` to whichever program the escrow's mint belongs to.
- **Overflow checks on, panics impossible by construction** in the instruction
  paths: arithmetic is checked or bounded by an earlier `require`.

## The contract it keeps

For the 13 escrow and registry instructions, on an escrow that is not opted
into rating, the program kept the Anchor one's wire contract until 22 November
2026, when it forked from it in one place (owner decision: the Anchor program
was a starting reference, and V1 need not stay compatible with it). Every exit
now names the escrow it ends: see [Every exit names its
escrow](#every-exit-names-its-escrow). Everything else is as the Anchor
program has it:

- the same 8-byte instruction selectors and argument encoding;
- the same accounts in the same order (accounts after them are ignored);
- the same derived addresses (`escrow`, `token-escrow`, `token-vault`, `agent`);
- the same account layouts, including the 8-byte account discriminators, so
  `program.account.*.fetch` and `lib/program.ts` read them;
- the same events, byte for byte, on the `Program data:` log channel;
- the same error numbers: 6000+ for program errors and Anchor's framework
  numbers (2000s, 3000s) for account failures, each with a log line in the
  shape Anchor clients parse;
- the same program id declaration and fee rules (5% of the amount paid, or the
  2.5% launch rate for a payout before 2027-04-01 00:00 UTC by the cluster
  clock at the payout, rounded down, from the payee's share, capped at 0.1 SOL
  for SOL only, paid to the Squads vault). The rate is read when the escrow
  pays out, not when it was locked, so an escrow locked inside the launch rate
  and paid after it pays 5%. A fixed-price lock's rent check allows for the
  5% fee.

### Every exit names its escrow

An escrow address is free again once its escrow has ended, and the same payer
can lock another escrow for the same payee under the same nonce, so two
escrows can share an address over time. Without more, an exit signed for one
of them (a seller's settle, claim or decline held back, or a payer's release)
would end whichever escrow holds the address when it lands.

So every exit (`release_escrow`, `settle_escrow`, `cancel_escrow`,
`release_token_escrow`, `settle_token_escrow`, `cancel_token_escrow`) carries
the escrow's `created_slot` as 8 more bytes, a little-endian `u64`, after its
own data: after the selector for a release or cancel, after `actual` for a
settle. Read it from the escrow record (offset 105 of a SOL escrow, 193 of a
token escrow) when the escrow is verified, and keep it. The program refuses:

- an exit that lands in the slot its escrow was locked in
  (`EscrowJustLocked`, 6052). A lock and an exit of the same escrow cannot
  share a transaction or a slot, so an escrow locked again at an address is
  always locked in a later slot than the one before it, even when the first
  ended in the same transaction as the second was locked;
- an exit whose 8 bytes are missing or are not the escrow's `created_slot`
  (`EscrowInstanceMismatch`, 6053), before any money moves.

An exit signed for one escrow is therefore refused for any later escrow at the
same address, on both rails and for every authority. A rated escrow's rating
is opened in its lock slot, so its `opened_slot` is the same number and a rated
exit carries it once (see [Exits of a rated
escrow](#exits-of-a-rated-escrow)). The accounts of every exit are unchanged.
The Anchor build ignores the extra bytes, which is how the side-by-side suite
still compares the two. `release_escrow_per` (the `per` build only, not V1)
does not name its escrow yet.

The rating and attestation instructions, and the exits of a rated escrow, are
not in the Anchor IDL. The Anchor program has instructions with some of the
same names (`commit_rating`, `attest_quality` and so on) behind its `extended`
feature, with a different interface; a client built for those does not work
here. This README and `interface/vectors.json` are the interface.

## Ratings and attestations

A rating counts only for a job that was paid through escrow between the two
parties, that the buyer opted in, and that the seller agreed to have rated.
Nothing a payer does alone, with any help from third parties, changes the
reputation, job counts or accuracy of an agent that signed nothing.

1. **Opt in.** In the slot an escrow is locked (normally in the same
   transaction), its payer calls `open_rating`. That creates the rating
   account at `["rating", escrow address]`, which is the job's record: it
   names the escrow, the payer (consumer), the payee (specialist) and an
   optional judge. The escrow's rated bit is set. Opting in later is refused,
   so a seller that reads the escrow before it serves knows whether the job is
   rated, and can decline it. A seller should read the escrow at `confirmed`
   commitment or better, so that it sees the whole slot of the lock.

   An escrow address is free again once its escrow has ended, and the same
   payer can lock another job for the same payee under the same nonce: the
   two jobs then share the escrow and rating addresses. What tells them apart
   is `opened_slot` on the rating account, the slot of `open_rating`. A rated
   escrow cannot end in that slot (`RatingJustOpened`, 6050; so lock, opt in
   and release in one transaction is refused), which means two ratings at one
   address never have the same one. Since a rating opens in its escrow's lock
   slot, `opened_slot` is also the escrow's `created_slot`, which every exit
   names (see [Every exit names its escrow](#every-exit-names-its-escrow)). Every exit of a rated escrow,
   `accept_rating`, `commit_rating`, the commitments themselves,
   `attest_quality` and the consumer's decision on an attestation all name
   it, so what a seller, a party, a judge or a consumer signed for one job is
   refused for a later job at the same address (`RatingJobMismatch`, 6051).
   That includes a seller's settle or claim, which opens the rating: signed
   for a job that has since ended, it cannot pay or open the job that took
   its address.
2. **Agree.** The seller agrees to the rating in one of two ways: it is the
   authority of the paid exit (it settles, or claims after the claim window),
   or it calls `accept_rating` while the escrow is still locked, which lets
   the payer's release open the rating later. Only the specialist named on
   the rating account can accept, once, and the call names the job by its
   `opened_slot`: read the rating account, check the escrow's amount and the
   judge, and pass the slot you read. On a release the payer authorises,
   nothing but `accept_rating` counts: the seller's signature elsewhere in
   that transaction, as fee payer or for another instruction, is not
   agreement. The rule is the same for SOL and token escrows.
3. **Exit.** Every exit of a rated escrow takes the rating account, writable,
   as the account right after the instruction's usual accounts, and names
   the job: the rating's `opened_slot` as 8 more bytes after the
   instruction's data. Without the account the exit is refused
   (`RatingAccountRequired`, 6033), and without the slot, or with another
   one, `RatingJobMismatch` (6051), so a seller that settles a rated escrow
   must pass both. An exit of an escrow that is not rated names it the same
   way, by its lock slot, so no exit signed for one escrow, rated or not,
   ends a later one at the same address.

   | Exit | Rating account |
   |---|---|
   | Settle or claim, with the payee as authority | Records the amount paid, the mint and the slot; the rating opens |
   | Release by the payer, after `accept_rating` | The same |
   | Release by the payer, seller never agreed | The money moves exactly as usual; the rating account is closed, its rent returns to the payer, and the job is never rated or attested |
   | Any paid exit that pays nothing (a Token-2022 vault the issuer emptied) | Closed, rent returns to the payer: there is no paid job to rate |
   | Refund or decline | Closed, rent returns to the payer: a job that was not paid is not rated |
4. **Commit.** Each party commits to
   `sha256(rating address ‖ opened_slot, u64 little-endian ‖ signer address ‖ score byte ‖ 32-byte salt)`
   within `RATING_COMMIT_SLOTS` (1,512,000 slots, about 7 days) of the paid
   settlement. The rating address, its opening slot and the signer are part
   of the hash, so a commitment copied from the other party, from another
   job, or from an earlier job at the same address cannot be opened by
   replaying that reveal.
5. **Reveal.** Once both have committed, each reveals its score (1 to 10) and
   salt within `RATING_REVEAL_SLOTS` (1,512,000 slots) of the second
   commitment. On the second reveal each score is folded into the other
   party's agent record (nine parts the old reputation, one part the score
   scaled to 0..10000) and both job counts rise by one.
6. **Expire.** After the deadline of the phase a rating stopped in, anyone may
   call `expire_rating`, which gives it its final result:

   | Stopped | Result |
   |---|---|
   | Before both committed, nobody committed | Final, no reputation change |
   | Before both committed, one side committed | The silent side loses 5.00 points and gains a failed job |
   | Both committed, one side revealed | The revealed score is folded into the other party, then that party (which withheld) loses 5.00 points; its own score is never counted; both job counts rise by one |
   | Both committed, nobody revealed | Final, no reputation change |

   A deadline includes its last slot: a commit or reveal in slot
   `start + 1,512,000` is accepted, and `expire_rating` is accepted from the
   slot after.
7. **Close.** Once the rating is final (revealed or expired) the consumer
   calls `close_rating` and gets the rent back.

A party that is not a registered agent can rate and be rated: the instruction
takes the agent address derived from each party, and updates only records that
exist at the time. What counts is the registry as it stands when the rating is
finalised.

**Attestations.** The consumer may name one judge in `open_rating`. Once the
job is paid, that judge, and nobody else, records five scores with
`attest_quality`; it must be registered as an attestation agent (type 1 or 2)
and its agent record must be active.
The attestation lives at `["attestation", escrow address]` and takes the job
and the consumer from the rating account, so it must be made before the rating
account is closed. Only that consumer confirms it (the judge's accuracy rises
by 10.00 and a top score is folded into its reputation) or disputes it (the
judge loses 5.00 points), once. If the judge has deregistered by then, the
resolution is still recorded and no record is updated. The judge gets the
attestation's rent back with `close_attestation`, once it is resolved, or,
if the consumer never resolves it, after 1,512,000 slots from the slot it was
made in. A job is attested at most once: the rating account remembers it, so
closing an attestation does not make room for another of the same job. A job
the seller never agreed to have rated has no rating account after its
release, so it cannot be attested either.

Things to know:

- A rating account costs 2,021,840 lamports of rent (270 bytes, at 5,080
  lamports per byte with the 128-byte account overhead), paid by the buyer and
  returned at `close_rating`, on a refund, or on a release the seller never
  agreed to have rated. An attestation costs the judge 1,295,400 lamports
  (127 bytes), returned at `close_attestation`.
- The addresses are derived from the escrow address, which is derived from the
  payer and the nonce. A payer that reuses a nonce gets the same addresses:
  the new job cannot be opted in until the earlier rating is closed
  (`close_rating`), and cannot be attested until the earlier job's
  attestation is closed (`close_attestation`, which only that judge can
  call). Clients use a fresh nonce per job.
- Reputation and judge accuracy are not Sybil-proof. Wallets of one owner can
  pay, rate and attest each other for the cost of transaction fees, and a job
  of under 40 lamports (20 after the launch rate) pays no protocol fee at all
  (the fee rounds down to 0).
  The paid amount and the mint are on the rating account so that rankers can
  weight by them, but only until `close_rating`: the agent record keeps no
  sum, so a ranker has to read ratings before they are closed. An attestation
  carries no amount.
- A party can deregister and register again to shed a pending score or
  penalty. Records are updated only if they exist when the rating is
  finalised or the attestation resolved, so a party that sees a bad score or
  a penalty coming can deregister first and register again afterwards.
  Registering costs 0.01 SOL and starts a new record at zero, which was
  already true of the registry, so this does not help an agent with a good
  record, but it does keep failed jobs off a record. Rankers should treat a
  recently created record as having no history. The owner accepted this
  limit for V1 (21 November 2026): a record's reputation describes that
  registration only, not the wallet's whole history.
- On a fixed-price job the seller can call `accept_rating` at any time while
  the escrow is locked, so it can wait to see how the job went. A buyer who
  wants a rating should release only after the seller accepted (`accepted` is
  1 on the rating account), or not release and leave the seller to claim,
  which opens the rating. Metered jobs are not affected: only the seller
  settles them.
- The payer can release an escrow at any time, so a job can be paid without
  the payee ever acting. That is why a release by the payer opens the rating
  only when the seller agreed: a lock, opt-in and release to an agent that
  signed nothing pays that agent and leaves no rating behind. A seller that
  accepts, or itself settles or claims, a rated job has taken on the rating: it then
  has to commit and reveal within the windows or lose 5.00 points. The program
  does not weight reputation by the amount paid.
- An escrow delegated to a PER session (`per` builds only) cannot be opted in,
  and a rated escrow cannot be delegated (`RatedEscrowNotDelegable`, 6045).

## Interface of the rating and attestation instructions

Selectors are the first eight bytes of `sha256("global:<name>")`. Data follows
the selector; integers are little-endian; trailing data bytes and accounts
after the ones listed are ignored. `w` writable, `s` signer. Examples of every
instruction and account below, as bytes, are in `interface/vectors.json`;
`equivalence/tests/interface_vectors.rs` fails when that file and the program
disagree.

Framework errors any of them can return: `InstructionDidNotDeserialize` (102,
data too short), `ConstraintMut` (2000, an account that must be writable is
not), `ConstraintSeeds` (2006, an account is not at its derived address),
`AccountDiscriminatorMismatch` (3002) and `AccountDidNotDeserialize` (3003,
an account of this program that is not the expected record),
`AccountNotEnoughKeys` (3005), `AccountOwnedByWrongProgram` (3007),
`InvalidProgramId` (3008, not the System program), `AccountNotSigner` (3010),
`AccountNotInitialized` (3012, nothing at the address: for a rating, the job
was never opted in, was refunded, or the rating was closed).

### `open_rating`

Data: `judge: [u8; 32]` (all zero for no judge).

| # | Account | | |
|---|---|---|---|
| 0 | `rating` | w | `["rating", escrow]`, created here |
| 1 | `escrow` | w | A SOL or token escrow of this program |
| 2 | `payer` | w, s | The escrow's payer; pays the rating's rent |
| 3 | `system_program` | | |

Refused with: `UnauthorisedSigner` (6000) when the signer is not the escrow's
payer; `NotLocked` (6002); `RatingOptInClosed` (6036) in any slot but the one
the escrow was locked in; `AlreadyRated` (6037); `RatedEscrowNotDelegable`
(6045) for an escrow delegated to PER; `InvalidPayee` (6007) when the payee is
the payer or the rating address; `InvalidJudge` (6038) when the judge is the
payer or the payee; a System program error when an account already exists at
the rating address.

### `accept_rating`

Data: `opened_slot: u64`, the rating account's `opened_slot` (offset 240) as
the specialist read it.

| # | Account | | |
|---|---|---|---|
| 0 | `rating` | w | In state 0 |
| 1 | `specialist` | s | The rating's specialist (the escrow's payee) |

Sets `accepted` to 1. Refused with `UnauthorisedSigner` (6000) for anyone
else, `RatingJobMismatch` (6051) when `opened_slot` is not that of the rating
now at this address (the job the specialist read has ended and another has
taken its address), `RatingNotAwaitingSettlement` (6035) once the escrow has been paid, and
`RatingAlreadyAccepted` (6046) the second time. After a refund, a decline or
an unaccepted release there is no rating account (`AccountNotInitialized`,
3012).

### Exits of a rated escrow

`release_escrow`, `settle_escrow`, `cancel_escrow`, `release_token_escrow`,
`settle_token_escrow` and `cancel_token_escrow` keep their selectors and
accounts, and every one carries 8 more bytes after its data (see [Every exit
names its escrow](#every-exit-names-its-escrow)). When the escrow's rated bit
is set, one more account is required right after the usual ones, and those 8
bytes are read as `opened_slot: u64`, the rating account's `opened_slot`
(offset 240) as the caller read it, which is also the escrow's
`created_slot`. An extra rating account on an exit of an escrow that is not
rated is ignored.

| Instruction | Usual accounts | Rating account at index |
|---|---|---|
| `release_escrow`, `settle_escrow` | `escrow` w, `payer` w, `payee` w, `treasury` w, `system_program` | 5 |
| `cancel_escrow` | `escrow` w, `authority` s, `payer` w, `system_program` | 4 |
| `release_token_escrow`, `settle_token_escrow` | `escrow` w, `vault` w, `authority` s, `payer` w, `mint`, `destination` w, `treasury_token` w, `refund` w, `token_program` | 9 |
| `cancel_token_escrow` | `escrow` w, `vault` w, `authority` s, `payer` w, `mint`, `destination` w, `token_program` | 7 |

The rating account must be writable, be the rating of this escrow, and be in
state 0, and the exit must come after the slot the rating was opened in and
name that slot. Refused with `RatingAccountRequired` (6033) when it is
missing, `InvalidRatingAccount` (6034) when it is the rating of another
escrow, `RatingNotAwaitingSettlement` (6035) in any other state,
`RatingJustOpened` (6050) in the opening slot, `RatingJobMismatch` (6051)
when `opened_slot` is missing or is not that of the rating now at this
address (an exit prepared for a job that has ended, whose address another
job has taken), all before any money moves, and the framework
errors above when it is not a rating account at all. Everything else about the
exit, including who may call it, the money and the `EscrowSettled` event, is
as for an escrow that is not rated.

A paid exit opens the rating when the payee is its authority or `accepted`
is 1, and something is paid. The payee is the authority of every settle, and
of a release that the payer did not authorise: in `release_escrow`, the
`payee` account is a signer and the `payer` account is not; in
`release_token_escrow`, the `authority` is the payee. When the payer is the
authority, a payee signature on the same transaction does not count. It then sets
on the rating account: `paid` (the amount paid out of the
escrow before the protocol fee; for a token escrow, what left the vault for
the payee and the treasury, which under Token-2022 can be less than the amount
named when the issuer has shrunk the vault), `mint` (the escrow mint; zero for
SOL), `settled_slot`, and state 1. Otherwise (a release the payer authorises
that the payee did not accept beforehand, or an exit that pays nothing) the
exit moves the same amounts and emits the same event, and closes the rating
account. A refund or decline
closes it too. A closed rating account's lamports go to the escrow's payer.

### `commit_rating`

Data: `commitment: [u8; 32]`, then `opened_slot: u64`, the rating account's
`opened_slot`.

| # | Account | | |
|---|---|---|---|
| 0 | `rating` | w | |
| 1 | `signer` | s | The rating's consumer or specialist |

Refused with: `UnauthorisedSigner` (6000) for anyone else;
`RatingJobMismatch` (6051) when `opened_slot` is not that of the rating now at
this address, before anything is stored, so a commitment sent for an earlier
job cannot take this job's place for it; `JobNotPaid` (6039)
in state 0; `AlreadyFinalised` (6015) in state 3 or 4; `AlreadyCommitted`
(6010) when this party has committed; `CommitDeadlinePassed` (6040) after slot
`settled_slot + 1,512,000`; `EmptyCommitment` (6043) for 32 zero bytes. The
second commitment sets state 2 and `committed_slot`.

### `reveal_rating`

Data: `score: u8` (1 to 10), `salt: [u8; 32]`.

| # | Account | | |
|---|---|---|---|
| 0 | `rating` | w | |
| 1 | `signer` | s | The rating's consumer or specialist |
| 2 | `specialist_agent` | w | `["agent", rating.specialist]`, registered or not |
| 3 | `consumer_agent` | w | `["agent", rating.consumer]`, registered or not |

Refused with: `ConstraintDuplicateMutableAccount` (2040) when accounts 2 and 3
are the same; `ConstraintSeeds` (2006) when either is not the agent address of
its party (swapped accounts included); `UnauthorisedSigner` (6000);
`JobNotPaid` (6039) in state 0; `BothMustCommitFirst` (6011) in state 1;
`AlreadyFinalised` (6015) in state 3 or 4; `RevealDeadlinePassed` (6041) after
slot `committed_slot + 1,512,000`; `InvalidScore` (6013); `AlreadyRevealed`
(6042); `CommitmentMismatch` (6012). The second reveal sets state 3 and
updates the agent records that exist.

### `expire_rating`

No data.

| # | Account | | |
|---|---|---|---|
| 0 | `rating` | w | |
| 1 | `caller` | s | Anyone |
| 2 | `specialist_agent` | w | As for `reveal_rating` |
| 3 | `consumer_agent` | w | As for `reveal_rating` |

Refused with the account errors of `reveal_rating`; `JobNotPaid` (6039) in
state 0; `AlreadyFinalised` (6015) in state 3 or 4; `NotExpired` (6014) up to
and including slot `settled_slot + 1,512,000` in state 1, or
`committed_slot + 1,512,000` in state 2. Sets state 4, with the results in the
table above.

### `close_rating`

No data.

| # | Account | | |
|---|---|---|---|
| 0 | `rating` | w | Closed; its lamports go to the consumer |
| 1 | `consumer` | w, s | The rating's consumer |

Refused with `UnauthorisedSigner` (6000) for anyone else and `RatingNotFinal`
(6044) in states 0 to 2.

### `attest_quality`

Data: `scores: [u8; 5]` (accuracy, completeness, relevance, format, latency;
1 to 10 each), then `opened_slot: u64`, the rating account's `opened_slot` as
the judge read it.

| # | Account | | |
|---|---|---|---|
| 0 | `attestation` | w | `["attestation", rating.escrow]`, created here |
| 1 | `rating` | w | The job's rating account; `attested` is set to 1 |
| 2 | `judge_agent` | | `["agent", judge]`, a registered, active agent of type 1 or 2 |
| 3 | `judge` | w, s | The judge the rating names; pays the attestation's rent |
| 4 | `system_program` | | |

Refused with: `UnauthorisedSigner` (6000) when the signer is not the judge the
rating names, or it names none; `RatingJobMismatch` (6051) when `opened_slot`
is not that of the rating now at this address; `JobNotPaid` (6039) in rating state 0;
`AlreadyAttested` (6048) when this job has been attested before, whether or
not that attestation was closed since; `NotAttestationAgent` (6016) when the
judge's record is of type 0; `JudgeNotActive` (6049) when that record has been
switched off with `update_agent`; `AttestationScoreOutOfRange` (6019); a
System program error when an account already exists at the attestation
address (an earlier job under the same escrow address whose attestation was
not closed). Rating states 1 to 4 are all accepted.

### `confirm_attestation`, `dispute_attestation`

Data: `opened_slot: u64`, the job's opening slot, as stored on the attestation
(offset 119).

| # | Account | | |
|---|---|---|---|
| 0 | `attestation` | w | |
| 1 | `judge_agent` | w | `["agent", attestation.judge]`, registered or not |
| 2 | `consumer` | s | The consumer the attestation names |

Refused with `UnauthorisedSigner` (6000) for anyone else,
`RatingJobMismatch` (6051) when `opened_slot` is not that of the attestation
now at this address (a decision prepared for an earlier job's attestation),
`AttestationAlreadyResolved` (6018) the second time and `ConstraintSeeds`
(2006) when account 1 is not the judge's agent address. When no agent is
registered at that address any more, the resolution is recorded and no record
is updated.

### `close_attestation`

No data.

| # | Account | | |
|---|---|---|---|
| 0 | `attestation` | w | Closed; its lamports go to the judge |
| 1 | `judge` | w, s | The judge the attestation names |

Refused with `UnauthorisedSigner` (6000) for anyone else and
`AttestationNotClosable` (6047) while the attestation is unresolved, up to and
including slot `created_slot + 1,512,000`.

### Account layouts

Both are fixed layouts with no padding. Discriminators are the first eight
bytes of `sha256("account:<name>")`.

Rating account, `account:RatingAccount`, 270 bytes, seeds `["rating", escrow]`:

| Offset | Size | Field | |
|---|---|---|---|
| 0 | 8 | discriminator | |
| 8 | 32 | `escrow` | The escrow the rating was opened for |
| 40 | 32 | `consumer` | The escrow's payer |
| 72 | 32 | `specialist` | The escrow's payee |
| 104 | 32 | `judge` | All zero for none |
| 136 | 32 | `mint` | All zero for SOL and until the job is paid |
| 168 | 32 | `consumer_commitment` | All zero until committed |
| 200 | 32 | `specialist_commitment` | All zero until committed |
| 232 | 8 | `paid` | u64 |
| 240 | 8 | `opened_slot` | u64. With the address, names this job: pass it to `accept_rating` and `attest_quality`, and hash it into commitments |
| 248 | 8 | `settled_slot` | u64, slot of the paid exit |
| 256 | 8 | `committed_slot` | u64, slot of the second commitment |
| 264 | 1 | `state` | 0 awaiting settlement, 1 open, 2 both committed, 3 revealed, 4 expired |
| 265 | 1 | `consumer_score` | The consumer's score of the specialist; 0 until revealed |
| 266 | 1 | `specialist_score` | The specialist's score of the consumer; 0 until revealed |
| 267 | 1 | `accepted` | 1 once the specialist called `accept_rating`; 0 otherwise, also when it agreed by signing the paid exit |
| 268 | 1 | `attested` | 1 once the judge has attested the job |
| 269 | 1 | `bump` | |

Attestation account, `account:AttestationAccount`, 127 bytes, seeds
`["attestation", escrow]`:

| Offset | Size | Field | |
|---|---|---|---|
| 0 | 8 | discriminator | |
| 8 | 32 | `escrow` | |
| 40 | 32 | `judge` | |
| 72 | 32 | `consumer` | |
| 104 | 5 | `scores` | |
| 109 | 1 | `resolution` | 0 pending, 1 confirmed, 2 disputed |
| 110 | 8 | `created_slot` | u64 |
| 118 | 1 | `bump` | |
| 119 | 8 | `opened_slot` | u64, the slot the job's rating was opened in |

The Anchor program's `extended` build uses the same two discriminators for
records with other, shorter layouts (175 and 105 bytes). This program refuses
them: an account must be at least the size above.

New error numbers, all after 6032:

| Number | Name |
|---|---|
| 6033 | `RatingAccountRequired` |
| 6034 | `InvalidRatingAccount` |
| 6035 | `RatingNotAwaitingSettlement` |
| 6036 | `RatingOptInClosed` |
| 6037 | `AlreadyRated` |
| 6038 | `InvalidJudge` |
| 6039 | `JobNotPaid` |
| 6040 | `CommitDeadlinePassed` |
| 6041 | `RevealDeadlinePassed` |
| 6042 | `AlreadyRevealed` |
| 6043 | `EmptyCommitment` |
| 6044 | `RatingNotFinal` |
| 6045 | `RatedEscrowNotDelegable` |
| 6046 | `RatingAlreadyAccepted` |
| 6047 | `AttestationNotClosable` |
| 6048 | `AlreadyAttested` |
| 6049 | `JudgeNotActive` |
| 6050 | `RatingJustOpened` |
| 6051 | `RatingJobMismatch` |
| 6052 | `EscrowJustLocked` |
| 6053 | `EscrowInstanceMismatch` |

6010 to 6016, 6018 and 6019 keep the numbers and names the Anchor program
declares for its rating and attestation errors.

## Delivery check

Media jobs take time to make and time to check. An escrow can be opted into
a delivery check so that the payee is paid only after it has put a delivery
on record and the payer has had a set time to check it, and so that a
contested delivery goes to a judge both sides saw before the work started.
The chain cannot fetch a file: the program records what the payee says it
delivered (units, bytes, SHA-256) and enforces the windows. The payer's agent,
or the judge, checks the file itself against the signed receipt's `delivery`
block.

It is opt-in per escrow, like a rating: `open_delivery` in the lock slot sets
bit `0x04` of the escrow's `metered` byte and creates the delivery account.
An escrow without the bit behaves exactly as before.

| Exit | On a delivery-checked escrow |
|---|---|
| Payee settle | Only once the payer accepted the delivery, or once it is recorded and its verify window has ended undisputed |
| Payee claim | The same, and after the claim window as usual |
| Payer release | Unchanged: the payer can always pay in full |
| Payee decline | Unchanged: everything back to the payer |
| Payer refund | Nothing recorded: after the cancel window, as usual. Recorded or accepted: also not before the payee can first collect (the end of the verify window, or the end of the claim window if later on a fixed-price escrow) plus `DELIVERY_COLLECT_SLOTS` (216,000, about a day for the payee to collect). Disputed: not before the judge's resolve window has ended |
| Judge resolve | Disputed only, before the resolve window ends; the judge names what the payee is paid |

Bounds, so nobody's money is stuck: the payee must record before the
escrow's cancel window ends (at most 30 days), the verify window is 150 to
1,512,000 slots (about a minute to 7 days) and the resolve window 1,500 to
3,024,000 slots (about 10 minutes to 14 days). A payer can therefore always
refund within about 38 days of the lock if nothing was disputed, and within
about 51 days if the judge never rules. The payee sees the judge and both
windows on the delivery account before it does any work, and recording a
delivery is its agreement to them; a payee that does not agree declines.

The judge is named by the payer at lock. It must be a registered, active
attestation agent (`agent_type` 1 or 2) and neither party. It can only split
the locked amount between the two parties; it cannot pay itself. A payer and
judge acting together against a payee remain possible, so a seller should
serve delivery-checked escrows only when it accepts the named judge.

A token resolve pays the payee's part into the recipient recorded at lock.
If that account is frozen or closed while the dispute is open, a split that
pays the payee anything fails and the judge can only award 0, so a payee
should keep its recorded recipient open and usable until the escrow ends.

### `open_delivery`

Data: `judge: [u8; 32]`, `verify_window_slots: u64`,
`resolve_window_slots: u64`.

| # | Account | | |
|---|---|---|---|
| 0 | `delivery` | w | `["delivery", escrow]`, created here |
| 1 | `escrow` | w | A SOL or token escrow of this program |
| 2 | `payer` | w, s | The escrow's payer; pays the delivery account's rent |
| 3 | `judge_agent` | | The judge's agent record, `["agent", judge]` |
| 4 | `system_program` | | |

Refused with: `UnauthorisedSigner` (6000) when the signer is not the escrow's
payer; `NotLocked` (6002); `AlreadyDeliveryChecked` (6057); `DeliveryOptInClosed`
(6056) in any slot but the one the escrow was locked in;
`DeliveryEscrowNotDelegable` (6072) for an escrow delegated to PER;
`InvalidDeliveryTerms` (6058) for a window out of range; `ConstraintSeeds`
(2006) for a delivery or agent account not at its address; `InvalidPayee`
(6007); `InvalidJudge` (6038) when the judge is a party or the agent record is
not the judge's; `NotAttestationAgent` (6016) and `JudgeNotActive` (6049).
It can be sent before or after `open_rating` in the same slot.

### `record_delivery`

Data: `opened_slot: u64` (the delivery account's, which is the escrow's
`created_slot`), `units: u64`, `bytes: u64`, `sha256: [u8; 32]`.

| # | Account | | |
|---|---|---|---|
| 0 | `delivery` | w | In state 0 |
| 1 | `escrow` | | |
| 2 | `payee` | s | The escrow's payee |

Once per job. Refused with `UnauthorisedSigner` (6000), `NotLocked` (6002),
`InvalidDeliveryAccount` (6055) when the account is not this escrow's,
`DeliveryJobMismatch` (6059) when `opened_slot` names another job,
`DeliveryAlreadyRecorded` (6060), `InvalidDelivery` (6068) when `units` or
`bytes` is 0, `EscrowJustLocked` (6052) in the lock slot, and
`DeliveryDeadlinePassed` (6067) once the escrow's cancel window has ended.
Emits `DeliveryRecorded`.

### `accept_delivery`, `dispute_delivery`

Data: `opened_slot: u64`. Accounts: `delivery` w, `escrow`, `payer` s.

On a recorded delivery only: accepting sets state 2 and lets the payee be
paid at once; disputing sets state 3 and is possible only before the verify
window ends. Refused with `UnauthorisedSigner` (6000), `DeliveryNotRecorded`
(6061), `DeliveryAlreadyAccepted` (6069), `DeliveryDisputed` (6063),
`VerifyWindowClosed` (6064) for a late dispute, and the job checks of
`record_delivery`. Emits `DeliveryChanged`.

### Exits of a delivery-checked escrow

The six exits keep their selectors, data and accounts, and take the delivery
account right after the rating account when the escrow is rated, or right
after their usual accounts when it is not. It must be writable and be this
escrow's delivery account opened in the escrow's lock slot. Refused with
`DeliveryAccountRequired` (6054) when it is missing, `InvalidDeliveryAccount`
(6055) when it is another escrow's or another job's; a payee's settle or claim
with `DeliveryNotRecorded` (6061), `VerifyWindowOpen` (6062) or
`DeliveryDisputed` (6063); a payer's refund with `DeliveryRefundNotOpen`
(6070). Every exit closes the delivery account to the payer.

### `resolve_delivery`, `resolve_token_delivery`

Data: `payout: u64` (base units, at most the locked amount; 0 refunds
everything), then `opened_slot: u64`.

| Instruction | Accounts | Rating, delivery at |
|---|---|---|
| `resolve_delivery` | `escrow` w, `payer` w, `payee` w, `treasury` w, `system_program`, `judge` s | 6 (if rated), then the delivery account |
| `resolve_token_delivery` | `escrow` w, `vault` w, `judge` s, `payer` w, `mint`, `destination` w, `treasury_token` w, `refund` w, `token_program` | 9 (if rated), then the delivery account |

The payee gets `payout` less `protocol_fee(payout)`, the treasury the fee, the
payer the rest and the rent of the escrow and delivery account. The token
accounts are checked as for a settle: the destination is the token account
recorded at lock and must be the payee's, the refund account the payer's, the
treasury account the treasury's associated account. When a Token-2022 issuer
has shrunk the vault, the payee's part is paid first, then the fee, and the
payer gets what is left. Refused with `UnauthorisedSigner` (6000) for anyone
but the named judge, `DeliveryNotDisputed` (6065), `ResolveWindowClosed`
(6066), `InvalidResolution` (6071) for a payout above the amount, and the
checks of an exit. Emits `DeliveryResolved`, then `EscrowSettled` with outcome
`ResolvedByJudge` (5). On a rated escrow the rating opens as for a payer's
release: only if the payee accepted it earlier, with `paid` set to what left
the escrow for the payee and treasury.

### Delivery account

`account:DeliveryAccount`, 162 bytes, seeds `["delivery", escrow]`:

| Offset | Size | Field | |
|---|---|---|---|
| 0 | 8 | discriminator | |
| 8 | 32 | `escrow` | |
| 40 | 32 | `judge` | |
| 72 | 8 | `opened_slot` | u64, the escrow's lock slot; names the job |
| 80 | 8 | `verify_window_slots` | u64 |
| 88 | 8 | `resolve_window_slots` | u64 |
| 96 | 8 | `delivered_slot` | u64, 0 until recorded |
| 104 | 8 | `units` | u64, e.g. seconds of video |
| 112 | 8 | `bytes` | u64, file size |
| 120 | 32 | `sha256` | File hash |
| 152 | 8 | `disputed_slot` | u64, 0 until disputed |
| 160 | 1 | `state` | 0 awaiting, 1 delivered, 2 accepted, 3 disputed |
| 161 | 1 | `bump` | |

New error numbers, 6054 to 6072: `DeliveryAccountRequired`,
`InvalidDeliveryAccount`, `DeliveryOptInClosed`, `AlreadyDeliveryChecked`,
`InvalidDeliveryTerms`, `DeliveryJobMismatch`, `DeliveryAlreadyRecorded`,
`DeliveryNotRecorded`, `VerifyWindowOpen`, `DeliveryDisputed`,
`VerifyWindowClosed`, `DeliveryNotDisputed`, `ResolveWindowClosed`,
`DeliveryDeadlinePassed`, `InvalidDelivery`, `DeliveryAlreadyAccepted`,
`DeliveryRefundNotOpen`, `InvalidResolution`, `DeliveryEscrowNotDelegable`.

## Pooled budget

A budget is one lock that pays several providers. The payer (a person)
locks a total, for example $5, for an open period, for example 72 hours, and
names a spender key that its agent holds instead of a wallet. While the
budget is open the agent picks providers as it goes: for each one, the
provider and the spender together reserve a slice of the budget, which can
never exceed what is left. Calls are metered off chain against the slice;
the provider then posts what it is owed, at most its slice. The trust model
for the amount is the metered escrow's: the program enforces the slice, not
the usage inside it.

A budget holds one token (SOL, or one allowlisted mint). A provider that does
not accept it cannot join.

| Step | Who | What happens |
|---|---|---|
| Open | Payer | The total moves into the budget (SOL) or its vault (tokens) |
| Reserve | Spender and provider, both signing | A slice for that provider; a raise is the same call with a higher total |
| Post | Provider | What it is owed, at most the slice; a re-post may only go down |
| Waive | Payer, or the spender if the budget allows it | Gives up disputing a posted slice, which can be paid at once |
| Dispute | Payer | Holds a posted slice for the judge |
| Close | Payer or spender any time, anyone after the open period | No new slices; what was never reserved goes back to the payer at once |
| Payout | Anyone | Pays a slice that was waived, or whose dispute window ended undisputed, or whose judge did not rule in time (full refund) |
| Resolve | The judge | Splits a disputed slice |

Every payout takes the protocol fee from the provider's part and sends the
unused part of the slice back to the payer. The money can only go to the
provider's recorded account (or its associated token account), the treasury
and the payer.

Rules from the threat model (`B` items in the design spec):

- A budget needs a judge or a provider allowlist (up to 4 entries) (B1). With
  an allowlist, a stolen spender key cannot pay a provider it registered
  itself. With only a judge, it can reserve up to the per-provider cap for such
  a provider and post it; the payer keeps the whole dispute window to dispute
  that slice, because on a budget without an allowlist a close by the
  spender does not start the window before the open period ends (the payer
  can still waive to pay a slice sooner). A payer that does not watch its budget, or a cap left
  at the total, leaves that slice exposed; the client sets the cap to half the
  total unless told otherwise. Letting the spender waive needs an allowlist
  (B2).
- The dispute window runs from the close (from the end of the open period at
  the earliest when anyone but the payer closed a budget without an
  allowlist; the budget records this as flag `0x04`), and never ends earlier
  than `MIN_REVIEW_SLOTS` (9,000, about an hour) after the provider's first post
  (B3). A re-post may only lower the amount and keeps the first post's slot,
  so re-posting cannot hold the payer's refund back. An unposted slice cannot
  be disputed and pays nothing.
- A slice paid early while the budget is open stays on record as paid, so the
  same provider cannot reserve again in that budget (B4). Its account closes,
  rent to the provider, by a payout call once the budget is closed or gone.
  Until that call, it also blocks the same provider from reserving in a later
  budget at the same address (`InvalidReservation`, 6087); anyone can send
  the payout first, in the same transaction as the reserve.
- Every instruction after the open names the budget by its `created_slot`
  and is refused in the slot it was opened in (B7).
- Token transfers are measured: an open that leaves less than the total in
  the vault is refused, and a payout pays the provider first, then the fee,
  then the refund, each capped at what the vault still holds, so a
  Token-2022 transfer fee switched on later or an issuer taking vault tokens
  never strands a budget (B8).
- At most 8 slices per budget; a slice is at least 1% of the total (at least
  one base unit); an optional per-provider cap.
- The provider can re-point its token payout account while its slice is open
  or posted (`set_payout_account`, B12). A payout pays the recorded account or
  the provider's associated token account for the mint (anyone can create
  it), so a recorded account that was closed, frozen or handed to another
  owner cannot keep the provider from its money, and an account that receives
  nothing (a refund, a judge's ruling of 0, a timeout, an unposted slice) is
  not read at all, so it cannot hold back the payer's refund. The same holds
  for the treasury account when the fee is 0 and for the payer's refund
  account when nothing is refunded.
- On a SOL budget, a refund that would leave the payer's wallet below the
  rent-exempt minimum (an emptied wallet and a refund under about 0.00089 SOL)
  stays in the budget account and reaches the payer with the budget's rent
  when the budget closes, so an empty payer wallet cannot block anyone's
  payout. `BudgetPaid.refunded` and `BudgetClosed.refunded` give the refund
  owed, whether it was sent at once or kept for the close; an indexer reads
  what reached the payer's wallet from the balance change of the close.
- What the program cannot route around: a token issuer that freezes both the
  provider's recorded payout account and its associated account leaves a
  posted slice payable only by the judge's ruling of 0 or a timeout; a
  frozen payer refund account blocks a payout that refunds until a caller
  names another token account the payer owns (its associated account, which
  anyone can create).
- The payer names the judge. A payer and a judge acting together can dispute
  every posted slice and let the resolve window pass, and each slice then
  refunds in full, as with a delivery-checked escrow. A provider should
  reserve on a budget only when it accepts the named judge; the provider kit
  refuses judges the provider has not accepted.

### P-256 spender (flag `0x08`)

A budget opened with flag `0x08` names a P-256 key as its spender, so the
key can live in a cloud KMS that cannot make Ed25519 signatures (the
Reddi Agent Protocol relay uses Vercel KMS, ES256). Its `spender` field holds
sha256 of the key's 33-byte compressed form, fixed at open. The spender
never signs a transaction. To reserve, waive (with flag `0x01`) or close, it
signs an approval of exactly that call, and the call:

- takes the Instructions sysvar in the spender (reserve) or signer (waive,
  closes) position;
- appends `expires_slot u64` to its data, and is refused once the current
  slot is past it (`SpenderApprovalExpired`, 6099);
- comes just after a secp256r1 precompile instruction
  (`Secp256r1SigVerify1111111111111111111111111`, live on mainnet since epoch
  800), or is refused (`SpenderApprovalMissing`, 6098). That instruction must
  carry exactly one signature, with its key, signature and message all inside
  itself (instruction indexes `u16::MAX`). Its key must hash to `spender`, and
  its message must be the approval the program rebuilds for this call, or the
  call is refused (`SpenderApprovalMismatch`, 6100).

The approval message is `"RAP-BUDGET-SPENDER-V1"` (21 bytes), the cluster
(1 byte: 0 on a mainnet build, 1 on a devnet build), the program id, the
budget, its `created_slot`, the action (1 reserve, 2 waive, 3 close), the
target (the payee for a reserve, the reservation for a waive, zero for a
close), the payout account (a reserve's, otherwise zero), the amount (a
reserve's new total, otherwise 0) and `expires_slot`: 175 bytes. The
precompile checks the ES256 signature (ECDSA over SHA-256 of the message)
and refuses a high S before the call runs, so a signature cannot be altered
and reused. A replay within the expiry cannot do anything new: a reserve
names the new total and must raise the slice, and a waive or a close happens
once. On a budget without the flag the sysvar is never the spender, and on a
budget with it an ordinary signer never is. The payer still waives, disputes
and closes by signing, and anyone may still close once the open period ends.
A close by approval counts as not the payer's (flag `0x04` without an
allowlist). There is no stored nonce: replay safety rests on the budget's
state (a reserve must strictly raise the slice, a waive or a close happens
once) and on the expiry. The program does not cap `expires_slot`, so the
signer keeps it short (the Reddi Agent Protocol relay uses about 150 slots,
roughly a minute). On a P-256 budget the checks that the payee and the judge
are not the spender compare against the key's hash, so they never match;
the payee's and judge's own checks still apply. `interface/vectors.json` (`budget_p256_spender`) has a signed
example of each action.

Windows: the open period and the dispute window are 9,000 to 1,512,000 slots
(about an hour to 7 days); the judge's window is 1,500 to 3,024,000 slots
(about 10 minutes to 14 days). The judge must be a registered, active
attestation agent and neither the payer nor the spender. Caps as for an
escrow: 0.5 SOL, or 100 units of a token.

### Budget instructions

`created_slot` is the budget's, read from the budget account.

| Instruction | Data after the selector | Accounts |
|---|---|---|
| `open_budget` | `nonce [u8;16]`, `spender`, `judge` (zero for none), `open_slots`, `dispute_slots`, `judge_slots`, `total`, `per_provider_cap` (0 for the total), `flags u8` (0x01 spender may waive, 0x08 P-256 spender), `allowlist [address;4]` | `budget` w, `payer` w s, `system_program`, then `judge_agent` when a judge is named |
| `open_token_budget` | as `open_budget` | `budget` w, `vault` w, `payer` w s, `mint`, `source` w, `token_program`, `system_program`, then `judge_agent` |
| `reserve` | `created_slot`, `amount` (the slice's new total), then `expires_slot` for a P-256 spender | `budget` w, `reservation` w, `spender` s (the Instructions sysvar for a P-256 spender), `payee` w s (pays the reservation's rent), `payee_agent`, `payout_account` (SOL: the payee), `system_program` |
| `set_payout_account` | `created_slot` | `budget`, `reservation` w, `payee` s, `payout_account` |
| `post_final` | `created_slot`, `amount` | `budget`, `reservation` w, `payee` s |
| `waive`, `dispute` | `created_slot`, then `expires_slot` for a P-256 spender's waive | `budget`, `reservation` w, `signer` s (the Instructions sysvar for a P-256 spender's waive) |
| `close_budget` | `created_slot`, then `expires_slot` for a P-256 spender | `budget` w, `signer` s (or the Instructions sysvar), `payer` w |
| `close_token_budget` | as `close_budget` | `budget` w, `vault` w, `signer` s (or the Instructions sysvar), `payer` w, `mint`, `refund` w, `token_program`, then optionally the SPL Memo program |
| `payout_budget` | `created_slot` | `budget` w, `reservation` w, `payee` w, `payer` w, `treasury` w |
| `resolve_budget` | `created_slot`, `payout` (at most the posted amount) | as `payout_budget`, then `judge` s |
| `payout_token_budget` | `created_slot` | `budget` w, `vault` w, `reservation` w, `payee` w, `payer` w, `mint`, `payout_account` w (the recorded one, or the payee's associated token account), `treasury_token` w, `refund` w (the payer's), `token_program`, then optionally the SPL Memo program |
| `resolve_token_budget` | `created_slot`, `payout` | as `payout_token_budget`, then `judge` s, then optionally the SPL Memo program |

Seeds: budget `["budget", payer, nonce]`, vault `["budget-vault", budget]`,
reservation `["reservation", budget, payee]`. All integers are u64
little-endian. Events: `BudgetOpened`, `BudgetReserved`, `BudgetClosed`,
`BudgetPaid` (with outcome 0 waived, 1 window ended, 2 resolved, 3 judge timed
out).

New error numbers, 6073 to 6100: `InvalidBudgetTerms`,
`BudgetNeedsJudgeOrAllowlist`, `SpenderWaiveNeedsAllowlist`,
`BudgetInstanceMismatch`, `BudgetJustOpened`, `BudgetNotOpen`,
`BudgetNotClosed`, `BudgetAlreadyClosed`, `BudgetBalanceTooLow`,
`AboveProviderCap`, `ReservationTooSmall`, `TooManyReservations`,
`PayeeNotAllowed`, `PayeeNotActive`, `InvalidReservation`,
`ReservationLocked`, `ReservationNotPosted`, `InvalidFinalAmount`,
`ReservationDisputed`, `ReservationWaived`, `BudgetDisputeWindowClosed`,
`ReservationNotDisputed`, `BudgetHasNoJudge`, `PayoutNotOpen`,
`BudgetJudgeWindowClosed`, `SpenderApprovalMissing`, `SpenderApprovalExpired`,
`SpenderApprovalMismatch`. Each instruction also uses the shared checks
(`UnauthorisedSigner` 6000, `InvalidPayee` 6007, `InvalidJudge` 6038,
`NotAttestationAgent` 6016, `JudgeNotActive` 6049, `AmountAboveCap` 6025,
`InvalidTokenAccount` 6023, `InvalidResolution` 6071).

### Budget and reservation accounts

`account:Budget`, 349 bytes: discriminator (0), `payer` (8), `spender` (40),
`judge` (72), `mint` (104, zero for SOL), `nonce` (136), `created_slot` (152),
`open_slots` (160), `dispute_slots` (168), `judge_slots` (176), `total`
(184), `unreserved` (192), `per_provider_cap` (200), `allowlist` 4 × 32
(208), `closed_slot` (336), `reservations` u8 (344), `unsettled` u8 (345),
`flags` u8 (346: 0x01 spender may waive, 0x02 closed, 0x04 review from the
open period's end, 0x08 P-256 spender), `bump` (347), `vault_bump` (348). A SOL budget holds its
lamports on top of its rent, and any refund kept for an empty payer wallet.

`account:Reservation`, 147 bytes: discriminator (0), `budget` (8),
`budget_created_slot` (40), `payee` (48), `payout_account` (80), `reserved`
(112), `final_amount` (120), `posted_slot` (128), `disputed_slot` (136),
`state` u8 (144: 0 open, 1 posted, 2 disputed, 3 paid), `waived` u8 (145),
`bump` (146).

Compute units (from `budget.rs`): open 7,547 (SOL) and 21,353 to 24,353
(tokens), reserve 20,473 (SOL, creating) and up to 23,740 (tokens), post and
waive about 4,200 to 4,400, SOL payout 5,228, token payout up to 28,890 (the
last payout of a budget, closing the vault, with memos). A P-256 spender's
approval adds the secp256r1 precompile instruction, charged as one more
signature (5,000 lamports), not compute units.

## Emergency pause

A brake for when a bug or an exploit is found and a fixed build cannot be
deployed at once. While the protocol is paused nothing new comes in and no
provider is paid, and **every refund keeps working**, so a pause can never
trap anyone's money. Operating it is in `docs/EMERGENCY-PAUSE-RUNBOOK.md`.

One account, `["pause"]` (`Fxx73r7JeSoCg28GhSGhksrwdpzRWWKXas5a2BQtkbEi`,
bump 255), records a guardian key and the slot a pause runs until.

| Who | Can |
|---|---|
| Guardian (one key, named by the admin) | Pause, for `PAUSE_SLOTS` (1,512,000 slots, about 7 days), and only when not already paused |
| Admin (`PAUSE_ADMIN`: the Squads vault `5CsB…3Hxe` on mainnet, the devnet deployer `hbr2…Ptt` on a devnet build) | Create the account (`init_pause`, once), pause or extend a pause to 7 days from now, unpause, name a new guardian |

Fast to pause, slow to unpause: one key stops the protocol in one
transaction, and only the 2-of-3 vault starts it again. The guardian cannot
extend its own pause, so one pause by a lost or stolen guardian key lasts at
most 7 days. That key can pause again once a pause ends or right after an
unpause, so the vault names a new guardian (`set_guardian`) before it
unpauses, or in the same Squads transaction.

What a pause does:

| Instructions | While paused | Without the pause account |
|---|---|---|
| Every lock (`lock_escrow`, `lock_metered_escrow`, `lock_token_escrow`, `lock_metered_token_escrow`), `open_budget`, `open_token_budget`, `reserve` | Refused (`ProtocolPaused`, 6101) | Refused (`PauseAccountRequired`, 6102) |
| `release_escrow`, `settle_escrow`, `release_token_escrow`, `settle_token_escrow` (the payer's release, the payee's claim and settle) | Refused (6101) | Refused (6102) |
| `resolve_delivery`, `resolve_token_delivery` | Only a ruling of 0 (all back to the payer) | Counted as paused |
| `payout_budget`, `payout_token_budget`, `resolve_budget`, `resolve_token_budget` | Only when the provider is paid nothing: an unposted slice, a judge's timeout, a ruling of 0, or closing a slice paid earlier | Counted as paused |
| Every cancel (payee decline, payer refund), `close_budget`, `close_token_budget`, `dispute`, `waive`, `post_final`, `set_payout_account`, ratings, attestations, the delivery record, the registry | Unchanged | Unchanged (a pause account given is ignored) |

The instructions that take the pause account take it read-only, after all
their own accounts (after any rating, delivery or memo account). The program
finds it anywhere in the list and takes it out before the instruction reads
its accounts, so every account list is otherwise exactly as documented above.
Clients can append it to every instruction of this program. A build that
predates the pause ignores the extra account, so clients can ship it first.
Until `init_pause` has run, every instruction that needs the account is
refused (`AccountNotInitialized`, 3012): a fresh deploy takes no money until
the vault has named a guardian.

What a pause costs the provider side, on purpose: timing windows keep
running while paused. A payee that cannot claim or settle during a pause can
be refunded against once the escrow's cancel window (or, for a
delivery-checked escrow, the collect window) ends; a disputed budget slice
whose judge cannot pay the provider refunds in full once the judge's window
ends. Refunds win over payouts because the pause exists to protect money that
is still the payer's. The runbook says how to keep pauses short and what to
tell providers.

### Pause instructions

| Instruction | Data after the selector | Accounts |
|---|---|---|
| `init_pause` | `guardian [u8;32]` | `pause` w, `admin` s, `payer` w s (pays the rent; may be the admin), `system_program` |
| `pause` | none | `pause` w, `signer` s (the guardian or the admin) |
| `unpause` | none | `pause` w, `admin` s |
| `set_guardian` | `guardian [u8;32]` | `pause` w, `admin` s |

The guardian must not be zero or the admin (`InvalidGuardian`, 6105). A call
by anyone else is refused with `NotPauseAuthority` (6103); a guardian's pause
while paused with `AlreadyPaused` (6104). Each emits `PauseChanged`
(`guardian`, `by`, `paused_until_slot`, 0 when not paused, `slot`).

`account:PauseState`, 89 bytes: discriminator (0), `guardian` (8),
`paused_until_slot` u64 (40: paused while the current slot is below it),
`paused_at_slot` u64 (48), `last_by` (56), `bump` (88). It is never closed.

Tests: `equivalence/tests/pause.rs` (the four instructions and the gates on
escrows and budgets), the pause tests at the end of `budget.rs` and
`delivery.rs`, and every other suite, which sends the pause account the way a
client does (`common/instance.rs`).

## Evidence

Three layers, all in `equivalence/` (its own workspace, so the test harness's
dependencies stay out of the program's lockfile):

1. **The Anchor program's own tests of the 13 escrow and registry
   instructions.** The registry and runtime tests are copied unchanged by
   `scripts/sync-equivalence-tests.sh` from `archive/anchor-escrow/tests/`,
   changing only the path of the binary they load; `--check` fails if a copy
   is stale. The escrow tests (`test_escrow.rs`, `test_token_escrow.rs`,
   `test_token2022_escrow.rs`, and `per.rs` for the `per` build) were forked
   from those copies on 22 November 2026, when every exit began to name its
   escrow: their exits go through `tests/common/instance.rs`, which adds the
   escrow's lock slot the way a client does, and they are otherwise as the
   Anchor program has them. All 79 pass against the Pinocchio binary.
2. **A side-by-side suite** (`equivalence/tests/differential.rs`). It runs the
   same transaction against the Anchor binary and the Pinocchio binary in two
   simulators with identical state, and requires the same result, the same
   error, the same error log line, the same events, the same inner instructions
   and the same bytes and lamports in every account either transaction touched.
   459 transactions across SOL, classic SPL Token (USDC, AUDD) and Token-2022
   (PYUSD, USDG) escrows, the registry, malformed input, earlier-format escrow
   records, wrong and duplicated
   accounts, uninitialised token accounts, mints off the allowlist, transfer
   fees, and issuer actions on Token-2022 vaults. This is what holds an escrow
   that is not rated to the behaviour it had before ratings were added. Its
   exits name their escrow as a client does (the Anchor binary ignores the
   extra bytes); otherwise the suite is unchanged.
3. **This program's own tests** of what the Anchor program does not have, 71
   tests against the Pinocchio binary: `rated_escrow.rs` (opt-in and every
   exit of a rated SOL, USDC and PYUSD escrow), `rating_consent.rs` (a payer
   acting alone cannot move the record of an agent that signed nothing;
   `accept_rating`; which releases open a rating), `rating.rs` (commit,
   reveal, expire, close, the deadlines at their boundary slots, unregistered
   parties), `job_instance.rs` (an acceptance, a seller's settle, claim or
   decline, a commitment, a judge's scores or a consumer's decision on them,
   signed for one job, are refused for the next job at the same address,
   rated or not, and change nothing; no exit in the slot the rating was opened in;
   a seller's settle, claim or decline signed for one unrated SOL or token
   escrow is refused for the next one at its address, including one locked in
   the same transaction that ended the first, and no exit lands in the lock slot),
   `judge_attestation.rs`, `instruction_surface.rs` (the default
   build answers the 46 instructions and not the two PER selectors),
   `budget.rs` (every pooled-budget instruction, SOL, USDC and PYUSD, each
   window at its boundary slot, the judge's split and timeout, a budget
   re-opened at the same address, and every refusal listed below),
   `delivery.rs` (every delivery instruction and exit, each window at its
   boundary slot, judge checks, the split and fee of a resolve, SOL and token,
   rated and not, and an exit refused without or with the wrong delivery
   account) and
   `interface_vectors.rs` (the fixture in `interface/`). They cover every
   refusal of each instruction: wrong owner, wrong address, wrong signer,
   read-only, swapped and duplicated accounts, a rating of another escrow or
   in the wrong state. Every transaction they send is also checked for lamport
   conservation: the lamports of all accounts involved add up to the same
   total before and after, less the transaction fee.

The suites were checked against deliberate faults. Earlier: the fee set to 251
bps. For the rating work: the judge check skipped in `attest_quality`, the
same-slot check skipped in `open_rating`, a rating of another escrow accepted
at an exit, the signer left out of the commitment hash, and the penalty for a
withheld reveal left out; a release by the payer treated as the seller's
agreement, `accept_rating` open to any signer, the attested mark not checked,
and an unresolved attestation closable at once; the seller's signature
anywhere in a payer's SOL release treated as agreement, a rating opened with
nothing paid, and the judge's active flag not checked; the job check
skipped in `accept_rating`, and an exit allowed in the opening slot. For
exits naming their escrow: the lock-slot check skipped, and an exit allowed in
the lock slot. Each made tests fail, and they passed again when the
fault was removed.

The `per` build (not V1) is tested as a separate last step, as the `extended`
build was: the Anchor program's `per.rs` unchanged (5 tests), 37 more
side-by-side transactions against the Anchor `extended` build, and
`per_rated.rs` (a rated escrow cannot be delegated, a delegated one cannot be
rated).

Not run: `scripts/devnet-escrow-e2e.cjs`. It needs a deployed program, and
nothing was deployed. It would need only its `PROGRAM`, `PROGRAM_DATA`,
`PROGRAM_LEN` and `PROGRAM_SHA256` constants pointed at a deployment of this
build; the account offsets and error names it checks are the same, and its
exits name their escrow. A build from before 22 November 2026 refuses those
exits, so the devnet program must be upgraded to this build before the script
runs against it again.

## Size, rent and compute

Local builds, Agave 4.2.2 toolchain, mainnet variant (no features). Build paths
are embedded in the Anchor binary, so its size moves by a few dozen bytes with
the checkout path. The Anchor figure is its default build, which has the 13
escrow and registry instructions only:

| | Anchor (13 instructions) | Pinocchio (42 instructions, measured before the 4 pause instructions) | Change |
|---|---|---|---|
| Program size | 345,152 bytes | 195,672 bytes | 43% smaller |
| Rent at 6,960 lamports per byte | 2.4046 SOL | 1.3642 SOL | 1.0404 SOL less |
| Rent at 5,080 lamports per byte | 1.7551 SOL | 0.9957 SOL | 0.7594 SOL less |
| `per` build size (not for mainnet) | 495,744 bytes (`extended`) | 133,096 bytes (measured before the pooled budget) | 73% smaller |

Before ratings and attestations were added the Pinocchio build was 62,248
bytes (0.4356 SOL at 6,960); they cost 33,992 bytes and 0.2366 SOL of rent.
Making every exit name its escrow added 632 bytes (0.0044 SOL at 6,960), and
the launch-rate fee schedule 176 bytes (0.0012 SOL). The delivery check
added 27,464 bytes (0.1911 SOL at 6,960, 0.1395 SOL at 5,080), and the
memo before a transfer into a memo-requiring account 912 bytes (0.0063 SOL).
The pooled budget added 60,376 bytes (0.4202 SOL at 6,960, 0.3067 SOL at
5,080), and its P-256 spender 7,184 bytes (0.0500 SOL at 6,960, 0.0365 SOL at
5,080).

Rent is for the program account (36 bytes) plus the program data account (45
bytes of header plus the binary), each with the 128-byte account overhead:
`(size + 337) × rate`. 6,960 lamports per byte was the long-standing rate. On
22 November 2026 the public devnet and mainnet RPCs both reported 5,080
(`getMinimumBalanceForRentExemption`), so the 5,080 row is the current cost;
check the rate again (`solana rent <bytes>`) before relying on a figure. Rent is a deposit that
comes back if the program is closed. A deploy also needs the same amount
again, briefly, for the upload buffer. A program data account can be given
room to grow, which costs rent for the extra room.

Compute units for successful calls of the 13 shared instructions on an escrow
that is not rated, from the side-by-side suite. The exits include the check
that they name their escrow (about 35 units):

| Call | Anchor | Pinocchio |
|---|---|---|
| SOL lock | 10,459 | 5,286 |
| SOL release | 5,910 | 1,391 |
| USDC or AUDD lock | 25,503 | 15,038 |
| USDC or AUDD release | 25,803 | 13,945 |
| USDC or AUDD settle at actual cost | 27,666 | 15,130 |
| PYUSD lock | 32,682 | 22,279 |
| PYUSD settle at actual cost | 36,973 | 24,484 |
| Register agent | 15,527 | 10,781 |
| Update agent | 4,368 | 407 |
| Deregister agent | 3,864 | 297 |

Most of what remains in the token rows is the token program's own work.

Compute units for the rating and attestation instructions and the exits of a
rated escrow, from this program's own tests (`cargo test -- --nocapture`).
Creating an account and deriving an address cost more for some addresses than
others (each attempt at a bump is 1,500 units), so the figures with a range
move with the keys:

| Call | Pinocchio |
|---|---|
| `open_rating` | 3,836 to 6,836 |
| `accept_rating` | 2,001 |
| `release_escrow` of a rated escrow (payer, accepted; not accepted 3,478; payee claim 3,523) | 3,499 |
| `settle_escrow` of a rated escrow | 3,458 |
| `cancel_escrow` of a rated escrow (decline; refund 3,279) | 3,261 |
| `release_token_escrow` of a rated escrow (payer, accepted), USDC / PYUSD | 16,078 / 21,960 |
| `settle_token_escrow` of a rated escrow, USDC / PYUSD | 17,270 / 26,658 |
| `cancel_token_escrow` of a rated escrow (decline), USDC / PYUSD | 10,304 / 15,584 |
| `commit_rating` (first / second) | 2,216 / 2,226 |
| `reveal_rating` (first / second, both parties registered) | 6,680 / 6,706 |
| `reveal_rating` (one party not registered) | 12,320 to 12,354 |
| `expire_rating` | 6,353 to 6,380 |
| `close_rating` | 1,985 |
| `attest_quality` | 10,149 |
| `confirm_attestation` / `dispute_attestation` | 4,045 / 4,047 |
| `close_attestation` | 1,972 |

A rated exit costs about 2,000 units more than the same exit of an escrow that
is not rated: almost all of it is checking that the rating account is at its
derived address. A party that is not registered costs more because its agent
address has to be derived from scratch; there is no stored bump to check
against.

Compute units for the delivery check, from `equivalence/tests/delivery.rs`
(`cargo test --test delivery -- --nocapture`):

| Call | Pinocchio |
|---|---|
| `record_delivery` | 3,085 to 3,170 |
| `dispute_delivery` | 2,965 to 3,050 |
| `settle_token_escrow` of a delivery-checked escrow, USDC | 17,209 |
| `resolve_token_delivery`, USDC | 17,572 |
| `resolve_delivery` of a rated escrow | 5,907 |
| `settle_token_escrow` of a rated, delivery-checked PYUSD escrow whose refund account requires memos, with the memo program (12 accounts, the most any instruction takes) | 31,400 |

## Known differences

- No `Program log: Instruction: <Name>` line. Explorers that label
  instructions from that line show the selector instead.
- Error log lines say `AnchorError occurred.` and never
  `AnchorError thrown in <file>` or `caused by account: <name>`. The error
  name, number and message are the same.
- When one transaction breaks several rules at once, the first rule reported
  follows Anchor's order for every combination the tests cover. It is not
  guaranteed for every possible combination. The transaction is refused either
  way.
- Anchor's check that the program runs at its declared id
  (`DeclaredProgramIdMismatch`) has no counterpart. Derived addresses use the
  id the runtime passes in.
- The Anchor token types also reject malformed optional fields inside a token
  account. The token programs never write such an account, so this is not
  reproduced.
- Compute use is lower, so a transaction sized to fail on Anchor's compute use
  would behave differently.

Decisions worth knowing before this is deployed:

- `expire_rating` can be called by anyone, not only the two parties.
- A consumer can dispute any attestation of its own job; the judge has no
  appeal.
- A judge that deregisters can still be confirmed or disputed; the resolution
  is recorded and there is no record left to change. One that registers again
  starts from a new record.
- A seller agrees to a rating per job. There is no standing setting on the
  agent record that accepts or refuses all ratings.

## Build and test

Needs Rust 1.98.0 and the Agave 4.2.2 tools (`docs/SOLANA-TOOLCHAIN-BASELINE.md`).
From the repository root:

```bash
# Anchor reference binary, used by the side-by-side suite
cargo build-sbf --manifest-path archive/anchor-escrow/Cargo.toml --sbf-out-dir target/deploy

cd programs/pinocchio-escrow
cargo build-sbf --manifest-path program/Cargo.toml --sbf-out-dir target/deploy
cargo test -p pinocchio-escrow                 # unit tests
scripts/sync-equivalence-tests.sh --check      # copied tests are current
(cd equivalence && cargo test -- --nocapture)  # all three test layers, prints compute
```

The `per` build (not part of V1) is tested the same way with `--features per`
on the Pinocchio build and on `cargo test`, against an Anchor reference built
with `--features extended`. Each build overwrites the binary of the other
variant, so rebuild both programs when switching back.

`cargo build-sbf` writes a throwaway keypair file next to each binary. It is
not used; delete it and never commit it (`target/` is ignored).

`--features devnet` also accepts devnet USDC, as the Anchor `devnet` feature
does. Never use it for a mainnet build.

CI runs all of the above (`.github/workflows/pinocchio-escrow-tests.yml`) on
changes to this directory or to the Anchor reference, then the `per` build as
a separate last step. The container
(verifiable) build is `.github/workflows/escrow-verifiable-build.yml`: it
builds this program with `solana-verify` and records the size and hash of the
mainnet and devnet variants. When an Anchor test changes, run
`scripts/sync-equivalence-tests.sh` to bring the copies up to date.

## Changing behaviour

For the registry instructions the Anchor tests are the specification. To
change what one of them does, change the Anchor test (and the Anchor
reference, so the side-by-side suite still has something to compare with),
regenerate the copies, then change this program until both layers pass. For
the escrow instructions the forked tests in `equivalence/tests/` are the
specification: change them and this program, and the side-by-side suite where
the Anchor reference still agrees. The IDL built from the Anchor crate stays
the client interface for selectors, accounts and arguments; the 8 bytes every
exit carries after its arguments are specified here, not in the IDL.

The rating, attestation, delivery-check and pooled-budget instructions, and
the exits of a rated escrow, are specified by this README and tested by this program's own tests. To change
one, change the test and the interface section together, then regenerate
`interface/vectors.json` (`UPDATE_VECTORS=1 cargo test --test
interface_vectors` in `equivalence/`) and review its diff.

## Before it is deployed

These are owner decisions and release steps, not something this directory does:

1. An independent security review of this program. The Anchor program's
   reviews do not carry over; the checks Anchor generates are written by hand
   here.
2. A devnet deploy, approved by the owner, and a run of
   `scripts/devnet-escrow-e2e.cjs` against it: the existing lane, and the
   rated lane (`run-rated`, then `finish-rated` about 7 days later; see
   `docs/DEVNET-ESCROW-E2E.md`). The rated lane has not been run against any
   deployment.
3. A container (verifiable) build for mainnet, as for the Anchor program.
4. On mainnet, a first deploy under a program id that has never been deployed
   there. The rent saving exists only if this build is what gets deployed
   first. Upgrading an
   already deployed Anchor program in place keeps its larger program data
   account and its rent, and a closed program's id cannot be deployed to
   again, so switching after an Anchor mainnet deploy means a new program id
   and moving clients to it.

The program id is the same on devnet and mainnet by design:
`DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu`. It is deployed on devnet and
has never been deployed on mainnet, so `declare_id!` needs no change for the
mainnet build and the mainnet deploy under it is still a first deploy.
