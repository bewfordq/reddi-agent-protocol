mod support;

use anchor_lang::prelude::Pubkey;
use escrow::{
    state::AgentType, token_accounts::TOKEN_2022_ID, PYUSD_MAINNET_MINT, USDC_MAINNET_MINT,
};
use solana_account::Account;
use solana_signer::Signer;
use support::{budget::*, *};

const DEPOSIT: u64 = 10_000_000;
const BASE_RESERVATION: u64 = 6_000_000;

fn token_budget_ledger(program: Pubkey, mint: Pubkey) {
    let mut world = World::new();
    let payer = world.wallet(1);
    let payee = world.wallet(2);
    let spender = world.wallet(3);
    let judge = world.wallet(4);
    world.register(&payee, AgentType::Primary);
    world.register(&judge, AgentType::Attestation);
    let mut tokens = Tokens::install(&mut world, program, mint, payer, payee);
    let owner = tokens.payer.pubkey();
    let seller = tokens.payee.pubkey();
    let associated = Pubkey::find_program_address(
        &[seller.as_ref(), program.as_ref(), mint.as_ref()],
        &escrow::ASSOCIATED_TOKEN_PROGRAM_ID,
    )
    .0;
    world.set(
        associated,
        world.svm.get_account(&tokens.recipient).unwrap(),
    );
    tokens.recipient = associated;
    // Prime strides generate reproducible reservation and payout amounts.
    // The last case activates the pause and returns the entire deposit.
    let generated = (1..=24u64).map(|i| {
        let reserved = 2_000_000 + (i * 1_000_003) % 7_000_000;
        (i % 2 == 0, reserved, 1 + (i * 524_287) % reserved)
    });
    let cases = [
        (false, BASE_RESERVATION, 3_999_999),
        (true, BASE_RESERVATION, 4_000_000),
    ]
    .into_iter()
    .chain(generated)
    .chain([(true, BASE_RESERVATION, 0)]);
    for (i, (disputed, reserved, paid)) in cases.enumerate() {
        let terms = Terms {
            nonce: nonce(i as u8),
            spender: spender.pubkey(),
            judge: judge.pubkey(),
            open: 9000,
            dispute: 9000,
            judge_slots: 1500,
            total: DEPOSIT,
            cap: 0,
            flags: 0,
            allowlist: [ZERO; 4],
        };
        let budget = budget_address(&owner, terms.nonce);
        let vault = vault_address(&budget);
        let balance = |world: &World| {
            [tokens.source, tokens.recipient, tokens.treasury_token]
                .map(|address| tokens.balance(world, &address))
        };
        let [source, recipient, treasury] = balance(&world);
        let created = world.slot();
        world.ok("open", terms.open_token_ix(&tokens), &[&tokens.payer]);
        assert_eq!(tokens.balance(&world, &vault), DEPOSIT);
        assert_eq!(balance(&world), [source - DEPOSIT, recipient, treasury]);
        world.next_slot();
        if i == 0 {
            let invalid = key(20).pubkey();
            for (label, account_mint, token_owner, frozen) in [
                ("wrong mint", key(21).pubkey(), seller, false),
                ("wrong owner", mint, owner, false),
                ("frozen", mint, seller, true),
            ] {
                let mut data = token_account_data(&program, &account_mint, &token_owner, 0);
                if frozen {
                    data[108] = 2; // SPL AccountState::Frozen
                }
                world.set(
                    invalid,
                    Account {
                        lamports: 10_000_000,
                        owner: program,
                        data,
                        ..Account::default()
                    },
                );
                world.refused(
                    label,
                    reserve_ix(
                        &budget,
                        created,
                        &spender.pubkey(),
                        &seller,
                        &invalid,
                        reserved,
                    ),
                    &[&tokens.payee, &spender],
                    6023,
                );
            }
        }
        world.ok(
            "reserve",
            reserve_ix(
                &budget,
                created,
                &spender.pubkey(),
                &seller,
                &tokens.recipient,
                reserved,
            ),
            &[&tokens.payee, &spender],
        );
        assert_eq!(read_budget(&world, &budget).unreserved, DEPOSIT - reserved);
        world.refused(
            "final exceeds reservation",
            post_ix(&budget, created, &seller, reserved + 1),
            &[&tokens.payee],
            6090,
        );
        let posted = if disputed { reserved } else { paid };
        world.ok(
            "post",
            post_ix(&budget, created, &seller, posted),
            &[&tokens.payee],
        );
        let close = token_close_ix(&tokens, &budget, created, &owner);
        if disputed {
            world.ok(
                "dispute",
                hold_ix("dispute", &budget, created, &seller, &owner),
                &[&tokens.payer],
            );
            if paid == 0 {
                let data = instance::pause_state(&instance::TEST_GUARDIAN, world.slot() + 100);
                world.set(
                    instance::PAUSE_ADDRESS,
                    Account {
                        lamports: world.svm.minimum_balance_for_rent_exemption(data.len()),
                        data,
                        owner: escrow::id(),
                        ..Account::default()
                    },
                );
            }
            world.ok("close", close, &[&tokens.payer]);
            assert_eq!(balance(&world), [source - reserved, recipient, treasury]);
            assert_eq!(tokens.balance(&world, &vault), reserved);
            let resolve = |amount| {
                token_resolve_ix(
                    &tokens,
                    &budget,
                    created,
                    &seller,
                    &tokens.recipient,
                    &judge.pubkey(),
                    amount,
                )
            };
            if paid == 0 {
                world.refused("paused provider payment", resolve(1), &[&judge], 6101);
            }
            world.ok("resolve", resolve(paid), &[&judge]);
        } else {
            world.ok(
                "waive",
                hold_ix("waive", &budget, created, &seller, &owner),
                &[&tokens.payer],
            );
            world.ok(
                "payout",
                token_payout_ix(&tokens, &budget, created, &seller, &tokens.recipient),
                &[&spender],
            );
            assert_eq!(tokens.balance(&world, &vault), DEPOSIT - reserved);
            world.ok("close", close, &[&tokens.payer]);
        }
        let fee = paid * 250 / 10_000;
        assert_eq!(
            balance(&world),
            [source - paid, recipient + paid - fee, treasury + fee]
        );
        assert!(!world.exists(&vault));
        assert!(!world.exists(&budget));
    }
}

/// Classic token Budgets cap the final charge and conserve deposits across payouts, rulings and paused refunds.
#[test]
fn classic_token_budget_ledger() {
    token_budget_ledger(anchor_spl::token::spl_token::ID, USDC_MAINNET_MINT);
}

/// Token-2022 Budgets obey the same reservation limit, fee rounding and refund ledger.
#[test]
fn token_2022_budget_ledger() {
    token_budget_ledger(TOKEN_2022_ID, PYUSD_MAINNET_MINT);
}

/// Rated and delivery-checked settlement requires a memo for a memo-enabled refund and fits under 200,000 CU.
#[test]
fn rated_delivery_token_settlement_compute() {
    // The payer enables required incoming memos on its refund account after lock.
    let mut world = World::new();
    let (payer, payee, judge) = (world.wallet(1), world.wallet(2), world.wallet(4));
    world.register(&judge, AgentType::Attestation);
    let t = Tokens::install(&mut world, TOKEN_2022_ID, PYUSD_MAINNET_MINT, payer, payee);
    let (a, b) = (t.payer.pubkey(), t.payee.pubkey());
    let escrow = t.escrow(nonce(1));
    let created = world.slot();
    world
        .send(
            &[
                t.lock(1_000_000, nonce(1), true),
                open_rating(&escrow, &a, None),
                open_delivery(&escrow, &a, &judge.pubkey()),
            ],
            &[&t.payer],
        )
        .unwrap();
    world.next_slot();
    world.ok(
        "record",
        record_delivery(&escrow, &b, created, 30, 1),
        &[&t.payee],
    );
    world.ok(
        "accept",
        answer("accept_delivery", &escrow, &a, created),
        &[&t.payer],
    );
    // MemoTransfer extension (type 8, length 1), require_incoming_memo on.
    let mut data = world.data(&t.source);
    data.extend_from_slice(&[8, 0, 1, 0, 1]);
    world.set(
        t.source,
        Account {
            lamports: world.lamports(&t.source),
            data,
            owner: TOKEN_2022_ID,
            ..Account::default()
        },
    );
    let settle = with_delivery(
        with_rating(t.payout(nonce(1), &b, Some(400_000)), &escrow),
        &escrow,
    );
    assert_eq!(settle.accounts.len(), 11);
    // Token-2022 NoMemo (0x24): without the memo program the refund leg fails.
    world.refused("settle without memo", settle.clone(), &[&t.payee], 36);
    let memo: Pubkey = "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
        .parse()
        .unwrap();
    let settle = with_account(settle, memo, false);
    assert_eq!(settle.accounts.len(), 12);
    let sent = world.ok(
        "rated checked PYUSD settle with memo",
        instance::with_pause(settle),
        &[&t.payee],
    );
    assert!(sent.compute_units < 200_000, "{} CU", sent.compute_units);
    assert_eq!(t.balance(&world, &t.recipient), 400_000 - 10_000);
    assert!(!world.exists(&escrow));
    assert!(!world.exists(&delivery_address(&escrow)));
    world.report("rated, delivery-checked PYUSD escrow");
}

/// A correctly signed reserve is valid at expiry and rejected one slot later without allocating a reservation.
#[test]
fn approval_expiry_is_inclusive() {
    for late in [false, true] {
        let mut world = World::new();
        let payer = world.wallet(1);
        let seller = world.wallet(2);
        let judge = world.wallet(3);
        world.register(&seller, AgentType::Primary);
        world.register(&judge, AgentType::Attestation);
        let signer = P256::new(7);
        let terms = Terms {
            nonce: nonce(1),
            spender: signer.spender(),
            judge: judge.pubkey(),
            open: 9000,
            dispute: 9000,
            judge_slots: 1500,
            total: 100_000_000,
            cap: 0,
            flags: 0x08,
            allowlist: [ZERO; 4],
        };
        let budget = budget_address(&payer.pubkey(), terms.nonce);
        world.ok("open", terms.open_ix(&payer.pubkey()), &[&payer]);
        let created = world.slot();
        let approval = Approval {
            budget,
            created,
            action: RESERVE,
            target: seller.pubkey(),
            payout_account: seller.pubkey(),
            amount: 10_000_000,
            expires: created + 20,
        };
        let message = approval.message();
        let pre = precompile_ix(&signer.public(), &signer.sign(&message), &message, u16::MAX);
        let reserve = by_approval(
            reserve_ix(
                &budget,
                created,
                &ZERO,
                &seller.pubkey(),
                &seller.pubkey(),
                approval.amount,
            ),
            2,
            approval.expires,
        );
        world.warp(approval.expires + u64::from(late));
        let before = world.data(&budget);
        let result = world.send(&[pre, reserve], &[&seller]);
        let reservation = reservation_address(&budget, &seller.pubkey());
        if late {
            let err = result.err().expect("one slot past expiry");
            assert!(err.contains("InstructionError(1, Custom(6099))"), "{err}");
            assert_eq!(world.data(&budget), before);
            assert!(!world.exists(&reservation));
        } else {
            result.expect("expiry slot");
            assert_eq!(
                read_reservation(&world, &reservation).reserved,
                approval.amount
            );
            assert_eq!(
                read_budget(&world, &budget).unreserved,
                terms.total - approval.amount
            );
        }
    }
}

/// A prefunded SOL escrow accepts a fixed lock at the net rent boundary and returns its surplus on release.
#[test]
fn prefunded_sol_lock_respects_net_rent_floor() {
    let mut world = World::new();
    let payer = world.wallet(1);
    let owner = payer.pubkey();
    let seller = key(2).pubkey();
    let job = nonce(1);
    let address = sol_escrow(&owner, job);
    let floor = world.svm.minimum_balance_for_rent_exemption(0);
    let enough = (floor - 1) * 100 / 95 + 1;
    assert_eq!(enough - enough * 5 / 100, floor);
    assert_eq!((enough - 1) - (enough - 1) * 5 / 100, floor - 1);
    world.set(
        address,
        Account {
            lamports: floor,
            ..Account::default()
        },
    );
    world.refused(
        "below rent floor",
        sol_lock(&owner, &seller, enough - 1, job, false),
        &[&payer],
        6032,
    );
    let before = world.lamports(&owner);
    world.ok(
        "prefunded lock",
        sol_lock(&owner, &seller, enough, job, false),
        &[&payer],
    );
    world.next_slot();
    world.ok(
        "release",
        sol_payout(&owner, &seller, job, &owner, None),
        &[&payer],
    );
    assert_eq!(world.lamports(&seller), enough - enough * 250 / 10_000);
    assert_eq!(world.lamports(&owner), before + floor - enough - 2 * 5000);
    assert!(!world.exists(&address));
}

/// Reopening a prefunded Budget at the same address gives it a fresh close identifier and refunds its full deposit.
#[test]
fn reopened_sol_budget_requires_current_close_slot() {
    let mut world = World::new();
    let payer = world.wallet(1);
    let owner = payer.pubkey();
    let judge = world.wallet(4);
    world.register(&judge, AgentType::Attestation);
    let terms = Terms {
        nonce: nonce(1),
        spender: key(3).pubkey(),
        judge: judge.pubkey(),
        open: 9000,
        dispute: 9000,
        judge_slots: 1500,
        total: 100_000_000,
        cap: 0,
        flags: 0,
        allowlist: [ZERO; 4],
    };
    let budget = budget_address(&owner, terms.nonce);
    let gift = world.svm.minimum_balance_for_rent_exemption(0);
    world.set(
        budget,
        Account {
            lamports: gift,
            ..Account::default()
        },
    );
    let start = world.lamports(&owner);
    let first = world.slot();
    let old_close = close_ix(&budget, first, &owner, &owner);
    world.ok("first open", terms.open_ix(&owner), &[&payer]);
    world.next_slot();
    world.ok("first close", old_close.clone(), &[&payer]);
    assert!(!world.exists(&budget));
    assert_eq!(world.lamports(&owner), start + gift - 10_000);
    world.next_slot();
    let second = world.slot();
    world.ok("second open", terms.open_ix(&owner), &[&payer]);
    world.next_slot();
    world.refused("superseded close", old_close, &[&payer], 6076);
    world.ok(
        "current close",
        close_ix(&budget, second, &owner, &owner),
        &[&payer],
    );
    assert!(!world.exists(&budget));
    assert_eq!(world.lamports(&owner), start + gift - 25_000);
}

/// A canonical pause account in any lock-account position preserves the gate and allows a full payee-declined refund.
#[test]
fn sol_lock_pause_position_and_refund() {
    for position in 0..=4 {
        let mut world = World::new();
        let payer = world.wallet(1);
        let payee = world.wallet(2);
        let job = nonce(1);
        let owner = payer.pubkey();
        let start = world.lamports(&owner);
        let mut lock = sol_lock(&owner, &payee.pubkey(), DEPOSIT, job, false);
        assert_eq!(lock.accounts.len(), 4);
        lock.accounts.insert(
            position,
            anchor_lang::prelude::AccountMeta::new_readonly(instance::PAUSE_ADDRESS, false),
        );
        world.ok("unpaused lock", lock.clone(), &[&payer]);
        world.next_slot();
        let mut pause = world.svm.get_account(&instance::PAUSE_ADDRESS).unwrap();
        pause.data = instance::pause_state(&instance::TEST_GUARDIAN, world.slot() + 100);
        world.set(instance::PAUSE_ADDRESS, pause);
        world.ok(
            "decline while paused",
            sol_cancel(&owner, job, &payee.pubkey()),
            &[&payee],
        );
        assert!(!world.exists(&sol_escrow(&owner, job)));
        assert_eq!(world.lamports(&owner), start - 5000);
        world.next_slot();
        world.refused("paused lock", lock, &[&payer], 6101);
        assert!(!world.exists(&sol_escrow(&owner, job)));
    }
}
