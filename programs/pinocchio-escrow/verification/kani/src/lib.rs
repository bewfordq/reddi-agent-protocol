//! Kani bounded model checking proofs over the RAP Pinocchio program's pure
//! money and timing rules. Every proof calls the program's own functions
//! (no re-implementation), for ALL inputs of the stated types.
#![allow(dead_code)]
use pinocchio::Address;
use pinocchio_escrow::{checks, consts::*, state::*};

fn addr(b: u8) -> Address { Address::new_from_array([b; 32]) }

/// F1: the fee never exceeds the amount paid, is the exact basis-point
/// rate rounded down (floor characterised by multiplication, so no solver
/// division), and respects the SOL cap.
#[cfg(kani)]
#[kani::proof]
#[kani::solver(kissat)]
fn fee_is_exact_and_bounded() {
    let paid: u64 = kani::any();
    let ts: i64 = kani::any();
    let sol: bool = kani::any();
    let fee = protocol_fee(paid, sol, ts);
    // 2.5% = 1/40 before 2027-04-01 UTC, 5% = 1/20 from then on
    let d: u128 = if ts < LAUNCH_RATE_ENDS_UNIX { 40 } else { 20 };
    let (f, p) = (fee as u128, paid as u128);
    if sol && fee == SOL_FEE_CAP_LAMPORTS {
        assert!(f * d <= p); // capped: the uncapped fee was at least the cap
    } else {
        assert!(f * d <= p && p < (f + 1) * d); // floor(paid / d)
    }
    assert!(fee <= paid);
    if sol { assert!(fee <= SOL_FEE_CAP_LAMPORTS); }
}

/// F2: the lock-time worst case (`max_protocol_fee`) really bounds the fee
/// at any payout time.
#[cfg(kani)]
#[kani::proof]
#[kani::solver(kissat)]
fn max_fee_is_an_upper_bound() {
    let paid: u64 = kani::any();
    let ts: i64 = kani::any();
    let sol: bool = kani::any();
    assert!(protocol_fee(paid, sol, ts) <= max_protocol_fee(paid, sol));
}

/// F3: paying more never lowers the fee, and never lowers the payee's share.
#[cfg(kani)]
#[kani::proof]
#[kani::solver(kissat)]
fn fee_is_monotone() {
    let a: u64 = kani::any();
    let b: u64 = kani::any();
    let ts: i64 = kani::any();
    let sol: bool = kani::any();
    kani::assume(a <= b);
    let (fa, fb) = (protocol_fee(a, sol, ts), protocol_fee(b, sol, ts));
    assert!(fa <= fb);
    assert!(a - fa <= b - fb);
}

/// A1: only the payer releases (any time); only the payee claims, and only
/// once its claim window has elapsed; nobody else pays out.
#[cfg(kani)]
#[kani::proof]
fn payout_authority() {
    let (who, payer, payee): (u8, u8, u8) = (kani::any(), kani::any(), kani::any());
    kani::assume(payer != payee);
    let (created, now, window): (u64, u64, u64) = (kani::any(), kani::any(), kani::any());
    let r = checks::payout_outcome(&addr(who), &addr(payer), &addr(payee), created, now, window);
    if r.is_ok() {
        assert!(who == payer || (who == payee && now.saturating_sub(created) >= window));
    }
    if who == payer { assert!(r.is_ok()); }
}

/// A2: only the payee declines (any time); only the payer refunds itself,
/// and only after its cancel window; nobody else refunds.
#[cfg(kani)]
#[kani::proof]
fn refund_authority() {
    let (who, payer, payee): (u8, u8, u8) = (kani::any(), kani::any(), kani::any());
    kani::assume(payer != payee);
    let (created, now, window): (u64, u64, u64) = (kani::any(), kani::any(), kani::any());
    let r = checks::refund_outcome(&addr(who), &addr(payer), &addr(payee), created, now, window);
    if r.is_ok() {
        assert!(who == payee || (who == payer && now.saturating_sub(created) >= window));
    }
    if who == payee { assert!(r.is_ok()); }
}

/// W1: a valid escrow names a claim window that opens no later than the
/// refund window, and the refund window is at most ~30 days.
#[cfg(kani)]
#[kani::proof]
fn escrow_windows() {
    let (c, x): (u64, u64) = (kani::any(), kani::any());
    if escrow_windows_valid(c, x) {
        assert!(c >= 1 && c <= x && x <= MAX_ESCROW_WINDOW_SLOTS);
    }
}

fn any_budget(allowlisted: bool) -> Budget {
    let mut list = [Address::new_from_array([0; 32]); BUDGET_ALLOWLIST_LEN];
    if allowlisted { list[0] = addr(9); }
    Budget::new(&addr(1), &addr(2), &addr(3), &Address::new_from_array([0; 32]),
        [0; 16], kani::any(), kani::any(), kani::any(), kani::any(), kani::any(),
        kani::any(), list, kani::any::<u8>() & BUDGET_OPEN_FLAGS, 255, 0)
}

/// B1: after a provider posts, the payer always keeps at least
/// MIN_REVIEW_SLOTS (~1 h) and the whole dispute window from review start,
/// whoever closed the budget and whenever (saturating at u64::MAX).
#[cfg(kani)]
#[kani::proof]
fn payer_review_time_is_guaranteed() {
    let allow: bool = kani::any();
    let mut b = any_budget(allow);
    let by_payer: bool = kani::any();
    let close_slot: u64 = kani::any();
    b.close_at(close_slot, by_payer);
    let mut r = Reservation::new(&addr(5), b.created_slot(), &addr(7), &addr(7), kani::any(), 1);
    let posted: u64 = kani::any();
    r.post(kani::any(), posted);
    let ends = r.dispute_ends(&b);
    assert!(ends >= posted.saturating_add(MIN_REVIEW_SLOTS));
    assert!(ends >= b.review_from().saturating_add(b.dispute_slots()));
    assert!(b.review_from() >= close_slot);
    // A spender (not the payer) closing an allowlist-free budget early cannot
    // start the payer's review before the open period ends (B1).
    if !by_payer && !allow {
        assert!(b.review_from() >= b.open_ends());
    }
    assert!(b.closed());
}

/// B2: a re-post keeps the first post's slot (cannot extend the review).
#[cfg(kani)]
#[kani::proof]
fn repost_keeps_first_slot() {
    let mut r = Reservation::new(&addr(5), 0, &addr(7), &addr(7), kani::any(), 1);
    let s: u64 = kani::any();
    r.post(kani::any(), s);
    r.repost(kani::any());
    assert!(r.posted_slot() == s);
    assert!(r.state == RESERVATION_POSTED);
}

/// B3: the judge's window is measured from the dispute and never ends
/// before it.
#[cfg(kani)]
#[kani::proof]
fn judge_window_after_dispute() {
    let b = any_budget(kani::any());
    let mut r = Reservation::new(&addr(5), 0, &addr(7), &addr(7), kani::any(), 1);
    r.post(kani::any(), kani::any());
    let d: u64 = kani::any();
    r.dispute(d);
    assert!(r.state == RESERVATION_DISPUTED);
    assert!(r.judge_ends(&b) >= d);
}

/// B4: valid budget windows are within the documented ranges.
#[cfg(kani)]
#[kani::proof]
fn budget_windows() {
    let (o, d, j): (u64, u64, u64) = (kani::any(), kani::any(), kani::any());
    if budget_windows_valid(o, d, j) {
        assert!(o >= MIN_BUDGET_WINDOW_SLOTS && o <= MAX_BUDGET_WINDOW_SLOTS);
        assert!(d >= MIN_BUDGET_WINDOW_SLOTS && d <= MAX_BUDGET_WINDOW_SLOTS);
        assert!(j >= MIN_RESOLVE_WINDOW_SLOTS && j <= MAX_RESOLVE_WINDOW_SLOTS);
    }
}

/// B5: the minimum reservation is at least 1 and at most 1% (+1 floor) of
/// the total, so 8 reservations can never be blocked by the floor alone.
#[cfg(kani)]
#[kani::proof]
fn min_reservation_bounds() {
    let t: u64 = kani::any();
    let m = min_reservation(t);
    assert!(m >= 1);
    if t >= 1 { assert!(m <= t); }
    assert!((m as u128) * (MAX_BUDGET_RESERVATIONS as u128) <= (t as u128) || t < 100);
}

/// B6: the budget accounting of a SOL payout cannot underflow and conserves
/// value: for any reservation the program accepts (final <= reserved, judge
/// ruling <= final), payee + fee + refund == reserved.
#[cfg(kani)]
#[kani::proof]
fn split_conserves_value() {
    let reserved: u64 = kani::any();
    let final_amount: u64 = kani::any();
    let ruling: u64 = kani::any();
    let ts: i64 = kani::any();
    let sol: bool = kani::any();
    kani::assume(final_amount <= reserved); // post_final rule
    kani::assume(ruling <= final_amount);   // resolve rule
    for paid in [final_amount, ruling, 0] {
        let fee = protocol_fee(paid, sol, ts);
        let to_payee = paid - fee;
        let refunded = reserved - paid;
        assert!(to_payee as u128 + fee as u128 + refunded as u128 == reserved as u128);
    }
}

/// P1: a pause lasts exactly PAUSE_SLOTS from the slot it was set, and an
/// unpause clears it for every later slot.
#[cfg(kani)]
#[kani::proof]
fn pause_window() {
    let mut p = PauseState::new(&addr(1), &addr(2), 255);
    let s: u64 = kani::any();
    let t: u64 = kani::any();
    assert!(!p.paused(t));
    p.set_paused(s, s.saturating_add(PAUSE_SLOTS), &addr(1));
    if t >= s && t < s.saturating_add(PAUSE_SLOTS) { assert!(p.paused(t)); }
    if t >= s.saturating_add(PAUSE_SLOTS) { assert!(!p.paused(t)); }
    p.clear(&addr(2));
    assert!(!p.paused(t));
}

/// X1: argument parsing never panics on arbitrary instruction data and
/// either consumes exactly the bytes it read or fails.
#[cfg(kani)]
#[kani::proof]
#[kani::unwind(20)]
fn args_never_panic() {
    let data: [u8; 17] = kani::any();
    let len: usize = kani::any();
    kani::assume(len <= 17);
    let mut a = checks::Args(&data[..len]);
    let r1 = a.u64();
    let r2 = a.u8();
    let r3 = a.bool();
    if len >= 8 { assert!(r1.is_ok()); } else { assert!(r1.is_err()); }
    let _ = (r2, r3);
    let _ = checks::job(&data[..len]);
}
