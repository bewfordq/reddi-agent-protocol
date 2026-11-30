#!/bin/bash
# Run each Kani harness with its own time limit; print one line per harness.
cd "$(dirname "$0")"
H="fee_is_exact_and_bounded max_fee_is_an_upper_bound fee_is_monotone payout_authority refund_authority escrow_windows payer_review_time_is_guaranteed repost_keeps_first_slot judge_window_after_dispute budget_windows min_reservation_bounds split_conserves_value pause_window args_never_panic"
for h in $H; do
  out=$(timeout ${KANI_TIMEOUT:-1200} cargo kani --harness "$h" --exact 2>&1)
  code=$?
  if echo "$out" | grep -q "VERIFICATION:- SUCCESSFUL"; then r=PROVED
  elif [ $code = 124 ]; then r=TIMEOUT
  else r=FAILED; echo "$out" | grep -E "Description|FAILURE" | grep -B1 FAILURE | head -8 > "fail-$h.txt"; fi
  echo "$h $r $(echo "$out" | grep -o 'Verification Time: [0-9.]*s')"
done
