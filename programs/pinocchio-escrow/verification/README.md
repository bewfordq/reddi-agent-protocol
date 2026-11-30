# Verification of the V1 program

Two extra layers on top of the equivalence suite, added for the final
pre-mainnet audit (30 November 2026). Neither changes the program: the build
of record is the same bytes with or without this folder.

## Kani proofs (`kani/`)

Bounded model checking with [Kani](https://model-checking.github.io/kani/).
Each proof calls the program's own functions (`consts`, `checks`, `state`)
and holds for every input of the stated types, not a sample.

| Proof | What it shows |
|---|---|
| `fee_is_exact_and_bounded` | The fee is exactly the rate rounded down (2.5% before 2027-04-01 UTC, 5% after), never more than the amount paid, and at most 0.1 SOL on SOL |
| `max_fee_is_an_upper_bound` | The worst case a lock allows for really bounds the fee at any payout time |
| `fee_is_monotone` | Paying more never lowers the fee or the provider's share |
| `payout_authority` | Only the payer releases; only the payee claims, and only after its claim window |
| `refund_authority` | Only the payee declines; only the payer refunds, and only after its refund window |
| `escrow_windows` | A valid escrow's claim window opens no later than its refund window, at most ~30 days |
| `payer_review_time_is_guaranteed` | After a post the payer keeps at least 1 hour and the whole dispute window, whoever closed the Budget; a spender's early close of an allowlist-free Budget cannot start the clock before the open period ends |
| `repost_keeps_first_slot` | A re-post cannot extend the payer's review |
| `judge_window_after_dispute` | The judge's window is measured from the dispute |
| `budget_windows` | Budget windows are within their documented ranges |
| `min_reservation_bounds` | The 1% minimum reservation is at least 1 unit and never blocks 8 reservations |
| `split_conserves_value` | For every amount the program accepts, provider + fee + refund = the reservation, with no underflow |
| `pause_window` | A pause lasts exactly `PAUSE_SLOTS` and an unpause clears it |
| `args_never_panic` | Instruction argument parsing never panics on arbitrary bytes |

Run (Linux or macOS, Kani 0.68):

```bash
cargo install --locked kani-verifier && cargo kani setup
programs/pinocchio-escrow/verification/kani/run.sh   # one line per proof
```

All 14 are proved in about a minute. Planted bugs are caught: dropping the
1-hour minimum review from `Reservation::dispute_ends` fails
`payer_review_time_is_guaranteed`, and letting a payee claim one slot early
fails `payout_authority`.

What Kani does not cover: anything that needs accounts, sysvars or
cross-program calls (the instruction handlers themselves). Those are covered
by the LiteSVM suites, including the fuzzer below, and are the scope of the
Aristotle run (`docs/security/` audit notes).

## Red-team fuzzer (`equivalence/tests/redteam_budget_fuzz.rs`)

Random attack sequences against SOL Budgets on the built binary, checked
against an independent model of the README rules after every call: the
program must never accept a call the rules refuse, every payout must move
exactly the model's amounts, an attacker's balance never changes, the Budget
always holds what it owes, and the final ledger balances to the lamport.
It runs in CI with 16 seeds; for a deep run:

```bash
RAP_FUZZ_SEEDS=2000 RAP_FUZZ_STEPS=400 RAP_FUZZ_BASE=1000 \
  cargo test --release --test redteam_budget_fuzz -- --nocapture
```

A planted bug (payouts of posted slices allowed before the Budget closes) is
caught on the first seed, at step 13.
