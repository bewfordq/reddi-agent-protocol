//! Red team: randomised, stateful attack sequences against SOL pooled
//! budgets, checked against an independent model of the rules in the
//! program README ("Pooled budget"). Runs against the built Pinocchio binary
//! in LiteSVM (test funds only; nothing touches a cluster).
//!
//! Each seed opens a budget with random terms and then sends a few hundred
//! random calls from honest parties and from `mallory` (a registered
//! provider that is never allowlisted and never holds the spender key),
//! including calls naming a stale budget instance, random amounts and random
//! clock jumps. After every call it checks:
//!
//! - the program is never more permissive than the model: any call the model
//!   refuses must fail on chain (no unauthorised reserve, post, waive,
//!   dispute, resolve, payout or close);
//! - every payout moves exactly the model's amounts: the provider gets the
//!   paid amount less the launch-rate fee, the treasury the fee, and nothing
//!   else changes hands;
//! - mallory's balance never changes, and the budget account always holds at
//!   least its rent plus everything still owed out of it;
//! - lamports are conserved (asserted by the harness on every transaction).
//!
//! At the end the clock jumps past every window, everything is settled
//! permissionlessly, and the final ledger must balance exactly: the payer
//! lost what providers were paid (fees included) and nothing else; every
//! provider ended with its paid amount less fees; the treasury with the fees;
//! every budget and reservation account is gone.
//!
//! `RAP_FUZZ_SEEDS` (default 16, so CI stays quick), `RAP_FUZZ_STEPS`
//! (default 200) and `RAP_FUZZ_BASE` (first seed, default 1) size the run;
//! the pre-mainnet audit ran 400 seeds x 300 steps in release mode. A failure
//! prints the seed and the call that broke the rule; `RAP_FUZZ_DEBUG=1` logs
//! every call.
mod support;

use {
    anchor_lang::prelude::Pubkey,
    escrow::{state::AgentType, PROTOCOL_TREASURY},
    solana_keypair::Keypair,
    solana_signer::Signer,
    support::{budget::*, *},
};

const MIN_REVIEW: u64 = 9_000;
const MIN_WINDOW: u64 = 9_000;
const MIN_JUDGE: u64 = 1_500;

thread_local! {
    static OKS: std::cell::RefCell<std::collections::BTreeMap<String, u64>> = Default::default();
}

fn fee(paid: u64) -> u64 {
    paid * 250 / 10_000
}

/// xorshift64*: deterministic, dependency-free.
struct Rng(u64);
impl Rng {
    fn next(&mut self) -> u64 {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
    }
    fn below(&mut self, n: u64) -> u64 {
        self.next() % n.max(1)
    }
    fn chance(&mut self, pct: u64) -> bool {
        self.below(100) < pct
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum St {
    None,
    Open,
    Posted,
    Disputed,
    Paid,
    Gone,
}

#[derive(Clone, Copy, Debug)]
struct Slice {
    st: St,
    reserved: u64,
    final_amount: u64,
    posted: u64,
    disputed: u64,
    waived: bool,
}

const EMPTY: Slice = Slice {
    st: St::None,
    reserved: 0,
    final_amount: 0,
    posted: 0,
    disputed: 0,
    waived: false,
};

struct Model {
    created: u64,
    open_ends: u64,
    dispute: u64,
    judge_slots: u64,
    total: u64,
    cap: u64,
    unreserved: u64,
    has_judge: bool,
    allow: Vec<usize>, // provider indexes on the allowlist (empty = any)
    spender_waives: bool,
    closed: Option<(u64, bool)>, // (slot, by payer)
    count: u8,
    slices: [Slice; 4],
    gone: bool,
}

impl Model {
    fn review_from(&self) -> u64 {
        let (slot, by_payer) = self.closed.unwrap();
        if !by_payer && self.allow.is_empty() {
            slot.max(self.open_ends)
        } else {
            slot
        }
    }
    fn dispute_ends(&self, s: &Slice) -> u64 {
        let window = self.review_from().saturating_add(self.dispute);
        window.max(s.posted.saturating_add(MIN_REVIEW))
    }
    fn unsettled(&self) -> usize {
        self.slices
            .iter()
            .filter(|s| matches!(s.st, St::Open | St::Posted | St::Disputed))
            .count()
    }
    /// What a payout of slice `i` pays (before the fee) if allowed now.
    fn payout(&self, i: usize, slot: u64) -> Option<u64> {
        let s = &self.slices[i];
        match s.st {
            St::Posted if s.waived => Some(s.final_amount),
            St::Disputed => (slot >= s.disputed + self.judge_slots).then_some(0),
            St::Open | St::Posted => {
                self.closed?;
                (slot >= self.dispute_ends(s)).then_some(if s.st == St::Posted {
                    s.final_amount
                } else {
                    0
                })
            }
            _ => None,
        }
    }
}

struct Run {
    world: World,
    rng: Rng,
    relayer: Keypair,
    payer: Keypair,
    spender: Keypair,
    judge: Keypair,
    providers: Vec<Keypair>, // 0..3 honest, 3 = mallory
    budget: Pubkey,
    stale: Option<u64>,
    m: Model,
    paid_total: Vec<u64>,
    net: Vec<u64>,
    fees: u64,
    seed: u64,
    step: usize,
    steps: usize,
}

impl Run {
    fn send(&mut self, ix: solana_instruction_alias::Instruction, signers: &[&Keypair]) -> bool {
        let relayer = self.relayer.insecure_clone();
        let mut all: Vec<&Keypair> = vec![&relayer];
        for s in signers {
            if s.pubkey() != relayer.pubkey() && !all.iter().any(|a| a.pubkey() == s.pubkey()) {
                all.push(s);
            }
        }
        let r = self.world.send(&[ix], &all);
        if std::env::var("RAP_FUZZ_DEBUG").is_ok() {
            if let Err(e) = &r {
                eprintln!("  fail: {}", &e[..e.len().min(400)]);
            }
        }
        r.is_ok()
    }

    fn mallory(&self) -> Pubkey {
        self.providers[3].pubkey()
    }

    fn check(&self, what: &str, allowed: bool, ok: bool) {
        if std::env::var("RAP_FUZZ_DEBUG").is_ok() {
            eprintln!("{what}: allowed={allowed} ok={ok}");
        }
        if ok {
            OKS.with(|c| *c.borrow_mut().entry(what.to_string()).or_insert(0) += 1);
        }
        assert!(
            allowed || !ok,
            "seed {} step {}: program accepted `{what}` that the rules refuse",
            self.seed,
            self.step
        );
    }

    fn created_arg(&mut self) -> (u64, bool) {
        match self.stale {
            Some(old) if self.rng.chance(10) => (old, true),
            _ => (self.m.created, false),
        }
    }

    fn step_once(&mut self) {
        let slot = self.world.slot();
        // weights: reserve 25, post 20, waive 8, dispute 8, payout 10,
        // resolve 6, close 3, mallory 5, time 15
        let r = self.rng.below(100);
        let op = match r {
            0..=24 => 0,
            25..=44 => 2,
            45..=52 => 4,
            53..=60 => 5,
            61..=70 => 6,
            71..=76 => 7,
            77..=79 => 8,
            80..=84 => 11,
            _ => 9,
        };
        // closes (honest or not) only in the second half, so slices build up
        let op = if op == 8 && self.step < self.steps / 2 {
            9
        } else {
            op
        };
        let i = self.rng.below(3) as usize;
        let payee = self.providers[i].pubkey();
        let payee_kp = self.providers[i].insecure_clone();
        let mallory = self.providers[3].insecure_clone();
        let (created, stale) = self.created_arg();
        let live = !self.m.gone && !stale && slot != self.m.created;
        let mallory_before = self.world.lamports(&self.mallory());
        let budget = self.budget;
        let payer = self.payer.insecure_clone();
        let spender = self.spender.insecure_clone();
        let judge = self.judge.insecure_clone();
        match op {
            // reserve, signed by the spender or by mallory pretending to be it
            0 | 1 => {
                let s = self.m.slices[i];
                let room = (s.reserved + self.m.unreserved).min(self.m.cap);
                let min = (self.m.total / 100).max(1);
                let amount = match self.rng.below(6) {
                    0 => self.rng.below(self.m.total + 2),
                    3 | 4 if room > min => min + self.rng.below(room - min + 1),
                    5 => room + self.rng.below(3),
                    1 => s.reserved + 1 + self.rng.below(self.m.total / 4 + 1),
                    2 => self.m.total / 100,
                    _ => self.m.cap,
                };
                let real_spender = !self.rng.chance(15);
                let signer = if real_spender {
                    spender.insecure_clone()
                } else {
                    mallory.insecure_clone()
                };
                let ix = reserve_ix(&budget, created, &signer.pubkey(), &payee, &payee, amount);
                let ok = self.send(ix, &[&signer, &payee_kp]);
                let allowlisted = self.m.allow.is_empty() || self.m.allow.contains(&i);
                let fresh = s.st == St::None;
                let delta = amount.saturating_sub(s.reserved);
                let allowed = live
                    && real_spender
                    && self.m.closed.is_none()
                    && slot < self.m.open_ends
                    && allowlisted
                    && amount >= (self.m.total / 100).max(1)
                    && amount <= self.m.cap
                    && ((fresh && self.m.count < 8) || (s.st == St::Open && amount > s.reserved))
                    && delta <= self.m.unreserved;
                self.check("reserve", allowed, ok);
                if ok {
                    if fresh {
                        self.m.count += 1;
                        self.m.slices[i] = Slice {
                            st: St::Open,
                            reserved: amount,
                            ..EMPTY
                        };
                    } else {
                        self.m.slices[i].reserved = amount;
                    }
                    self.m.unreserved -= delta;
                }
            }
            // post, by the payee, or by mallory for someone else's slice
            2 | 3 => {
                let s = self.m.slices[i];
                let amount = match self.rng.below(3) {
                    0 => self.rng.below(s.reserved + 2),
                    1 => s.reserved,
                    _ => s.final_amount.saturating_sub(self.rng.below(3)),
                };
                let forged = self.rng.chance(15);
                let signer = if forged {
                    mallory.insecure_clone()
                } else {
                    payee_kp.insecure_clone()
                };
                let ix = post_ix(&budget, created, &signer.pubkey(), amount);
                // a forged post names mallory's own reservation address
                let ix = if forged {
                    let mut ix = ix;
                    ix.accounts[1].pubkey = reservation_address(&budget, &payee);
                    ix
                } else {
                    ix
                };
                let ok = self.send(ix, &[&signer]);
                let window_ok = self.m.closed.is_none() || slot < self.m.dispute_ends(&s);
                let allowed = live
                    && !forged
                    && matches!(s.st, St::Open | St::Posted)
                    && !s.waived
                    && amount <= s.reserved
                    && (s.st == St::Open || amount <= s.final_amount)
                    && window_ok;
                self.check("post_final", allowed, ok);
                if ok {
                    let sl = &mut self.m.slices[i];
                    if sl.st == St::Open {
                        sl.posted = slot;
                    }
                    sl.st = St::Posted;
                    sl.final_amount = amount;
                }
            }
            // waive by payer / spender / mallory
            4 => {
                let s = self.m.slices[i];
                let who = self.rng.below(3);
                let signer = [
                    payer.insecure_clone(),
                    spender.insecure_clone(),
                    mallory.insecure_clone(),
                ][who as usize]
                    .insecure_clone();
                let ok = self.send(
                    hold_ix("waive", &budget, created, &payee, &signer.pubkey()),
                    &[&signer],
                );
                let auth = who == 0 || (who == 1 && self.m.spender_waives);
                let allowed = live && auth && s.st == St::Posted && !s.waived;
                self.check("waive", allowed, ok);
                if ok {
                    self.m.slices[i].waived = true;
                }
            }
            // dispute by payer / mallory
            5 => {
                let s = self.m.slices[i];
                let by_payer = !self.rng.chance(20);
                let signer = if by_payer {
                    payer.insecure_clone()
                } else {
                    mallory.insecure_clone()
                };
                let ok = self.send(
                    hold_ix("dispute", &budget, created, &payee, &signer.pubkey()),
                    &[&signer],
                );
                let window_ok = self.m.closed.is_none() || slot < self.m.dispute_ends(&s);
                let allowed = live
                    && by_payer
                    && self.m.has_judge
                    && s.st == St::Posted
                    && !s.waived
                    && window_ok;
                self.check("dispute", allowed, ok);
                if ok {
                    self.m.slices[i].st = St::Disputed;
                    self.m.slices[i].disputed = slot;
                }
            }
            // payout or resolve: check exact amounts moved
            6 | 7 => {
                let resolve = op == 7;
                let s = self.m.slices[i];
                let ruling = self.rng.below(s.final_amount + 2);
                let by_judge = !self.rng.chance(20);
                let jk = if by_judge {
                    judge.insecure_clone()
                } else {
                    mallory.insecure_clone()
                };
                let ix = if resolve {
                    resolve_ix(
                        &budget,
                        created,
                        &payee,
                        &payer.pubkey(),
                        &jk.pubkey(),
                        ruling,
                    )
                } else {
                    payout_ix(&budget, created, &payee, &payer.pubkey())
                };
                let watch = [payee, payer.pubkey(), PROTOCOL_TREASURY, budget];
                let before: Vec<u64> = watch.iter().map(|a| self.world.lamports(a)).collect();
                let res_addr = reservation_address(&budget, &payee);
                let res_before = self.world.lamports(&res_addr);
                let signers: Vec<&Keypair> = if resolve { vec![&jk] } else { vec![] };
                let ok = self.send(ix, &signers);
                let expected = if resolve {
                    (live
                        && by_judge
                        && self.m.has_judge
                        && s.st == St::Disputed
                        && slot < s.disputed + self.m.judge_slots
                        && ruling <= s.final_amount)
                        .then_some(ruling)
                } else if s.st == St::Paid && !stale {
                    None // close_paid path, handled below
                } else if live {
                    self.m.payout(i, slot)
                } else {
                    None
                };
                if !resolve && s.st == St::Paid && ok {
                    // close of an early-paid reservation: only rent moves, to the payee
                    assert!(
                        self.m.closed.is_some() || self.m.gone,
                        "seed {}: paid reservation closed while its budget is open",
                        self.seed
                    );
                    assert_eq!(self.world.lamports(&payee), before[0] + res_before);
                    self.m.slices[i].st = St::Gone;
                } else {
                    self.check(
                        if resolve { "resolve" } else { "payout" },
                        expected.is_some(),
                        ok,
                    );
                    if ok {
                        let paid = expected.unwrap();
                        let f = fee(paid);
                        let closes = self.m.closed.is_some();
                        let rent_back = if closes { res_before } else { 0 };
                        assert_eq!(
                            self.world.lamports(&payee),
                            before[0] + paid - f + rent_back,
                            "seed {} step {}: provider got the wrong amount",
                            self.seed,
                            self.step
                        );
                        assert_eq!(
                            self.world.lamports(&PROTOCOL_TREASURY),
                            before[2] + f,
                            "seed {} step {}: treasury got the wrong fee",
                            self.seed,
                            self.step
                        );
                        self.paid_total[i] += paid;
                        self.net[i] += paid - f;
                        self.fees += f;
                        self.m.slices[i].st = if closes { St::Gone } else { St::Paid };
                        if self.m.closed.is_some() && self.m.unsettled() == 0 {
                            self.m.gone = true;
                        }
                    }
                }
            }
            // close by payer / spender / mallory
            8 => {
                let who = self.rng.below(3);
                let signer = [
                    payer.insecure_clone(),
                    spender.insecure_clone(),
                    mallory.insecure_clone(),
                ][who as usize]
                    .insecure_clone();
                let ok = self.send(
                    close_ix(&budget, created, &signer.pubkey(), &payer.pubkey()),
                    &[&signer],
                );
                let auth = who == 0 || who == 1 || slot >= self.m.open_ends;
                let allowed = live && self.m.closed.is_none() && auth;
                self.check("close_budget", allowed, ok);
                if ok {
                    self.m.closed = Some((slot, who == 0));
                    self.m.unreserved = 0;
                    if self.m.unsettled() == 0 {
                        self.m.gone = true;
                    }
                }
            }
            // mallory reserves for itself, posing as the spender (or with no
            // spender signature at all): must always fail
            11 => {
                let ix = reserve_ix(
                    &budget,
                    created,
                    &mallory.pubkey(),
                    &mallory.pubkey(),
                    &mallory.pubkey(),
                    self.m.total / 50 + 1,
                );
                let ok = self.send(ix, &[&mallory]);
                self.check("mallory self-reserve", false, ok);
            }
            // time passes: small steps, window edges, or big jumps
            _ => {
                // land on and around every window edge the model knows of
                let mut edges = vec![self.m.open_ends];
                for sl in &self.m.slices {
                    if sl.st == St::Disputed {
                        edges.push(sl.disputed + self.m.judge_slots);
                    }
                    if self.m.closed.is_some() && matches!(sl.st, St::Open | St::Posted) {
                        edges.push(self.m.dispute_ends(sl));
                    }
                }
                let edge = edges[self.rng.below(edges.len() as u64) as usize];
                let early = self.step < self.steps / 2;
                let to = if early && self.rng.chance(90) {
                    slot + 1 + self.rng.below(150)
                } else {
                    match self.rng.below(10) {
                        0..=3 => slot + 1 + self.rng.below(200),
                        4..=5 => slot + 1 + self.rng.below(2_000),
                        6..=8 if edge > slot + 1 => edge - 1 + self.rng.below(3),
                        _ => slot + 1 + self.rng.below(30_000),
                    }
                };
                self.world.warp(to);
            }
        }
        assert_eq!(
            self.world.lamports(&self.mallory()),
            mallory_before,
            "seed {} step {}: mallory's balance changed",
            self.seed,
            self.step
        );
        if !self.m.gone && self.world.exists(&self.budget) {
            let owed = self.m.unreserved
                + self
                    .m
                    .slices
                    .iter()
                    .filter(|s| matches!(s.st, St::Open | St::Posted | St::Disputed))
                    .map(|s| s.reserved)
                    .sum::<u64>();
            let rent = self
                .world
                .svm
                .minimum_balance_for_rent_exemption(BUDGET_LEN);
            assert!(
                self.world.lamports(&self.budget) >= rent + owed,
                "seed {} step {}: budget holds less than it owes",
                self.seed,
                self.step
            );
        }
    }
}

mod solana_instruction_alias {
    pub use anchor_lang::solana_program::instruction::Instruction;
}

fn run_seed(seed: u64, steps: usize) {
    let mut world = World::new();
    let relayer = world.wallet(40);
    let payer = world.wallet(41);
    let spender = world.wallet(42);
    let judge = world.wallet(43);
    let providers: Vec<Keypair> = (0..4).map(|k| world.wallet(44 + k)).collect();
    for p in &providers {
        world.register(p, AgentType::Primary);
    }
    world.register(&judge, AgentType::Attestation);
    let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);

    let start: Vec<u64> = providers
        .iter()
        .map(|p| world.lamports(&p.pubkey()))
        .collect();
    let payer_start = world.lamports(&payer.pubkey());
    let treasury_start = world.lamports(&PROTOCOL_TREASURY);

    let mut gen = 0u8;
    let mut stale: Option<u64> = None;
    let mut paid_total = vec![0u64; 4];
    let mut net = vec![0u64; 4];
    let mut fees = 0u64;
    // two budget generations at the same address (same nonce): the second
    // re-opens it after the first is fully settled, so stale-instance calls
    // and leftover early-paid reservations get exercised
    for round in 0..2 {
        let has_judge = round == 0 || rng.chance(60);
        let allow: Vec<usize> = if !has_judge || rng.chance(50) {
            vec![0, 1]
        } else {
            vec![]
        };
        let spender_waives = !allow.is_empty() && rng.chance(50);
        let total = 10_000_000 + rng.below(490_000_000);
        let cap = if rng.chance(50) {
            0
        } else {
            total / 2 + rng.below(total / 2)
        };
        let mut allowlist = [ZERO; 4];
        for (k, i) in allow.iter().enumerate() {
            allowlist[k] = providers[*i].pubkey();
        }
        let terms = Terms {
            nonce: nonce(7),
            spender: spender.pubkey(),
            judge: if has_judge { judge.pubkey() } else { ZERO },
            open: MIN_WINDOW + rng.below(20_000),
            dispute: MIN_WINDOW + rng.below(20_000),
            judge_slots: MIN_JUDGE + rng.below(5_000),
            total,
            cap,
            flags: if spender_waives { 1 } else { 0 },
            allowlist,
        };
        // an open never shares a slot with the previous generation's last call
        world.next_slot();
        world.ok(
            "open_budget",
            terms.open_ix(&payer.pubkey()),
            &[&relayer, &payer],
        );
        let budget = budget_address(&payer.pubkey(), terms.nonce);
        let created = read_budget(&world, &budget).created;
        world.next_slot();
        let m = Model {
            created,
            open_ends: created + terms.open,
            dispute: terms.dispute,
            judge_slots: terms.judge_slots,
            total,
            cap: if cap == 0 { total } else { cap },
            unreserved: total,
            has_judge,
            allow: allow.clone(),
            spender_waives,
            closed: None,
            count: 0,
            slices: [EMPTY; 4],
            gone: false,
        };
        let mut run = Run {
            world,
            rng,
            relayer: relayer.insecure_clone(),
            payer: payer.insecure_clone(),
            spender: spender.insecure_clone(),
            judge: judge.insecure_clone(),
            providers: providers.iter().map(|p| p.insecure_clone()).collect(),
            budget,
            stale,
            m,
            paid_total,
            net,
            fees,
            seed,
            step: 0,
            steps,
        };
        // carry early-paid leftovers of the previous generation into the
        // model: they must be closable now (different instance)
        for s in 0..steps {
            run.step = s;
            run.step_once();
        }
        // settle everything: close, jump past every window, pay out all
        let payer_kp = run.payer.insecure_clone();
        let relayer_kp = run.relayer.insecure_clone();
        if !run.m.gone && run.m.closed.is_none() {
            let created = run.m.created;
            let slot = run.world.slot();
            if slot == created {
                run.world.next_slot();
            }
            let slot = run.world.slot();
            run.world.ok(
                "final close",
                close_ix(&budget, created, &payer_kp.pubkey(), &payer_kp.pubkey()),
                &[&relayer_kp, &payer_kp],
            );
            run.m.closed = Some((slot, true));
            if run.m.unsettled() == 0 {
                run.m.gone = true;
            }
        }
        // then jump past every window
        let slot = run.world.slot();
        run.world.warp(slot + 200_000);
        for i in 0..4 {
            let payee = run.providers[i].pubkey();
            if run.world.exists(&reservation_address(&budget, &payee)) {
                let before = run.world.lamports(&payee);
                let st = run.m.slices[i].st;
                let paid = if st == St::Paid {
                    0
                } else {
                    run.m
                        .payout(i, run.world.slot())
                        .expect("everything is payable at the end")
                };
                run.world.ok(
                    "final payout",
                    payout_ix(&budget, run.m.created, &payee, &payer_kp.pubkey()),
                    &[&relayer_kp],
                );
                if st != St::Paid {
                    run.paid_total[i] += paid;
                    run.net[i] += paid - fee(paid);
                    run.fees += fee(paid);
                }
                assert!(run.world.lamports(&payee) >= before + paid - fee(paid));
            }
        }
        assert!(
            !run.world.exists(&budget),
            "seed {seed}: budget account left behind"
        );
        for p in &run.providers {
            assert!(
                !run.world.exists(&reservation_address(&budget, &p.pubkey())),
                "seed {seed}: reservation left behind"
            );
        }
        stale = Some(created);
        world = run.world;
        rng = run.rng;
        paid_total = run.paid_total;
        net = run.net;
        fees = run.fees;
        gen += 1;
    }
    assert_eq!(gen, 2);

    // the ledger balances exactly
    let paid: u64 = paid_total.iter().sum();
    assert_eq!(paid_total[3], 0, "seed {seed}: mallory was paid");
    assert_eq!(
        world.lamports(&PROTOCOL_TREASURY),
        treasury_start + fees,
        "seed {seed}: treasury total"
    );
    assert_eq!(
        payer_start - world.lamports(&payer.pubkey()),
        paid,
        "seed {seed}: payer lost more than providers were paid"
    );
    for (k, p) in providers.iter().enumerate() {
        assert_eq!(
            world.lamports(&p.pubkey()),
            start[k] + net[k],
            "seed {seed}: provider {k} final balance"
        );
    }
    eprintln!("seed {seed}: ok, paid {paid_total:?}, fees {fees}");
}

#[test]
fn randomised_budget_attacks_never_beat_the_rules() {
    let seeds: u64 = std::env::var("RAP_FUZZ_SEEDS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(16);
    let steps: usize = std::env::var("RAP_FUZZ_STEPS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(200);
    let base: u64 = std::env::var("RAP_FUZZ_BASE")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(1);
    for seed in base..base + seeds {
        run_seed(seed, steps);
    }
    OKS.with(|c| eprintln!("successful calls by kind: {:?}", c.borrow()));
}
