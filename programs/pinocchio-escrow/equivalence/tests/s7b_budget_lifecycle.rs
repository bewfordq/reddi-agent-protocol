//! Release review S7-B at 934d6d0: the pooled Budget lifecycle on the
//! mainnet build of the program (no features), with the terms the relay
//! opens on mainnet (`lib/budget/page.ts`: flag 0x08 P-256 spender, an
//! allowlist, the judge, half the total as the per-provider cap, 72 h open,
//! 24 h to dispute, 72 h for the judge), in each of the five currencies the
//! program accepts: SOL, USDC and AUDD (SPL Token, local mints at the
//! mainnet addresses with a freeze authority, as the real ones have), PYUSD
//! and USDG (Token-2022, the byte copies of the mainnet mint accounts the
//! other suites use).
//!
//! Every balance is checked by hand against numbers worked out in the
//! comments: payer, each provider, the treasury (its associated token
//! account for tokens), and the rent of the budget, vault and reservations.
//! A relay key pays every transaction fee, so each party's balance moves
//! only by what the protocol moves. Lamport conservation is asserted on
//! every transaction by the harness.
//!
//! The pause is created by `init_pause` as the admin (the Squads vault
//! `PROTOCOL_TREASURY`; the world turns signature checks off only for the
//! admin's transactions, since the test holds no key for it).
mod support;

use {
    anchor_lang::{
        prelude::{AccountMeta, Clock, Pubkey},
        solana_program::{instruction::Instruction, program_pack::Pack, system_program},
    },
    anchor_spl::token::spl_token,
    escrow::{
        state::AgentType, token_accounts::TOKEN_2022_ID, AUDD_MAINNET_MINT, PROTOCOL_TREASURY,
        PYUSD_MAINNET_MINT, USDC_MAINNET_MINT, USDG_MAINNET_MINT,
    },
    litesvm::LiteSVM,
    solana_account::Account,
    solana_keypair::Keypair,
    solana_message::{Message, VersionedMessage},
    solana_signer::Signer,
    solana_transaction::versioned::VersionedTransaction,
    support::{budget::*, instance::*, *},
};

const PYUSD_FIXTURE: &[u8] = include_bytes!("fixtures/pyusd_mainnet_mint_2026-11-20.bin");
const USDG_FIXTURE: &[u8] = include_bytes!("fixtures/usdg_mainnet_mint_2026-11-21.bin");

// The relay's mainnet terms (lib/budget/page.ts).
const HOUR: u64 = 9_000;
const OPEN_SLOTS: u64 = 72 * HOUR;
const DISPUTE_SLOTS: u64 = 24 * HOUR;
const JUDGE_SLOTS: u64 = 72 * HOUR;
const FLAG_P256: u8 = 0x08;
const FLAG_CLOSED: u8 = 0x02;
/// How long the signer makes an approval usable (lib/budget/custody.ts).
const APPROVAL_SLOTS: u64 = 150;

// Program constants (program/src/consts.rs), restated.
const LAUNCH_RATE_ENDS_UNIX: i64 = 1_806_537_600; // 2027-04-01T00:00:00Z
const SOL_FEE_CAP: u64 = 100_000_000;
const MAX_SOL_BUDGET: u64 = 500_000_000;
const MAX_TOKEN_BUDGET: u64 = 100_000_000;
const PAUSE_SLOTS: u64 = 1_512_000;
/// 5 December 2026, launch day.
const LAUNCH_DAY_UNIX: i64 = 1_796_428_800;

const ADMIN: Pubkey = PROTOCOL_TREASURY;
const NOT_INITIALIZED: u32 = 3012;
const INVALID_TOKEN_ACCOUNT: u32 = 6023;
const AMOUNT_ABOVE_CAP: u32 = 6025;
const INVALID_TREASURY: u32 = 6030;
const INVALID_RESOLUTION: u32 = 6071;
const BUDGET_NOT_CLOSED: u32 = 6079;
const ABOVE_PROVIDER_CAP: u32 = 6082;
const PAYEE_NOT_ALLOWED: u32 = 6085;
const INVALID_FINAL_AMOUNT: u32 = 6090;
const APPROVAL_MISMATCH: u32 = 6100;
const PROTOCOL_PAUSED: u32 = 6101;
const NOT_PAUSE_AUTHORITY: u32 = 6103;

/// The launch-rate fee: 2.5%, rounded down.
fn launch_fee(paid: u64) -> u64 {
    paid / 40
}

// ── Currencies ──────────────────────────────────────────────────────────────

#[derive(Clone, Copy, Debug)]
enum Currency {
    Sol,
    Usdc,
    Audd,
    Pyusd,
    Usdg,
}

impl Currency {
    fn mint(self) -> Option<Pubkey> {
        match self {
            Currency::Sol => None,
            Currency::Usdc => Some(USDC_MAINNET_MINT),
            Currency::Audd => Some(AUDD_MAINNET_MINT),
            Currency::Pyusd => Some(PYUSD_MAINNET_MINT),
            Currency::Usdg => Some(USDG_MAINNET_MINT),
        }
    }

    fn token_program(self) -> Pubkey {
        match self {
            Currency::Pyusd | Currency::Usdg => TOKEN_2022_ID,
            _ => spl_token::ID,
        }
    }
}

fn ata(owner: &Pubkey, program: &Pubkey, mint: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(
        &[owner.as_ref(), program.as_ref(), mint.as_ref()],
        &escrow::ASSOCIATED_TOKEN_PROGRAM_ID,
    )
    .0
}

/// Turns signature checks on or off. Off only around the admin's calls.
fn sigverify(world: &mut World, on: bool) {
    let svm = std::mem::take(&mut world.svm);
    world.svm = svm.with_sigverify(on);
}

fn set_unix_time(world: &mut World, unix: i64) {
    let mut clock = world.svm.get_sysvar::<Clock>();
    clock.unix_timestamp = unix;
    world.svm.set_sysvar(&clock);
}

/// A transaction sent as is: no pause account added, no instance bound.
fn raw_send(svm: &mut LiteSVM, ixs: &[Instruction], signers: &[&Keypair]) -> Result<(), String> {
    svm.expire_blockhash();
    let msg = Message::new_with_blockhash(ixs, Some(&signers[0].pubkey()), &svm.latest_blockhash());
    let tx = VersionedTransaction::try_new(VersionedMessage::Legacy(msg), signers).unwrap();
    svm.send_transaction(tx)
        .map(|_| ())
        .map_err(|failed| format!("{:?} {:?}", failed.err, failed.meta.logs))
}

/// Sends as the admin (the Squads vault), with signature checks off for
/// this one transaction.
fn as_admin(world: &mut World, ix: Instruction, fee_payer: &Keypair) -> Result<(), String> {
    sigverify(world, false);
    world.svm.expire_blockhash();
    let msg = Message::new_with_blockhash(
        &[ix],
        Some(&fee_payer.pubkey()),
        &world.svm.latest_blockhash(),
    );
    let signers = msg.header.num_required_signatures as usize;
    assert!(msg.account_keys[..signers].contains(&ADMIN));
    let tx = VersionedTransaction {
        signatures: vec![Default::default(); signers],
        message: VersionedMessage::Legacy(msg),
    };
    let result = world
        .svm
        .send_transaction(tx)
        .map(|_| ())
        .map_err(|failed| format!("{:?}", failed.err));
    sigverify(world, true);
    result
}

fn pause_ix(name: &str, signer: &Pubkey, args: &[u8], extra: Vec<AccountMeta>) -> Instruction {
    let mut data = selector(name).to_vec();
    data.extend_from_slice(args);
    let mut accounts = vec![AccountMeta::new(PAUSE_ADDRESS, false)];
    accounts.extend(extra);
    accounts.insert(1, AccountMeta::new_readonly(*signer, true));
    Instruction {
        program_id: escrow::id(),
        accounts,
        data,
    }
}

fn init_pause_ix(guardian: &Pubkey) -> Instruction {
    pause_ix(
        "init_pause",
        &ADMIN,
        guardian.as_ref(),
        vec![
            AccountMeta::new(ADMIN, true),
            AccountMeta::new_readonly(system_program::id(), false),
        ],
    )
}

// ── Fixture ─────────────────────────────────────────────────────────────────

struct Fixture {
    world: World,
    currency: Currency,
    payer: Keypair,
    a: Keypair,
    b: Keypair,
    c: Keypair,
    judge: Keypair,
    relay: Keypair,
    guardian: Keypair,
    outsider: Keypair,
    spender: P256,
}

impl Fixture {
    /// Wallets, registry records, the mint and token accounts, launch-day
    /// time, and the pause account made by `init_pause` (after checking that
    /// nothing opens before it exists).
    fn new(currency: Currency) -> Self {
        let mut world = World::new();
        let payer = world.wallet(1);
        let a = world.wallet(2);
        let relay = world.wallet(3);
        let judge = world.wallet(4);
        let b = world.wallet(6);
        let c = world.wallet(9);
        let outsider = world.wallet(10);
        let guardian = world.wallet(40);
        for provider in [&a, &b, &c, &outsider] {
            world.register(provider, AgentType::Primary);
        }
        world.register(&judge, AgentType::Attestation);
        set_unix_time(&mut world, LAUNCH_DAY_UNIX);
        let mut f = Self {
            world,
            currency,
            payer,
            a,
            b,
            c,
            judge,
            relay,
            guardian,
            outsider,
            spender: P256::new(7),
        };
        if let Some(mint) = currency.mint() {
            f.install_mint(mint);
        }

        // Before `init_pause` no budget opens (3012), so a fresh deploy takes
        // no money until the vault has named a guardian.
        let open = with_pause(f.terms(99, 100_000_000).pipe(|t| f.open_ix(&t)));
        let (relay, payer) = (f.relay.insecure_clone(), f.payer.insecure_clone());
        let error = raw_send(&mut f.world.svm, &[open], &[&relay, &payer]).unwrap_err();
        assert!(
            error.contains(&format!("Custom({NOT_INITIALIZED})")),
            "{error}"
        );

        // `init_pause` by anyone but the admin is refused.
        let outsider = f.outsider.insecure_clone();
        let mut forged = init_pause_ix(&f.guardian.pubkey());
        forged.accounts[1] = AccountMeta::new_readonly(outsider.pubkey(), true);
        forged.accounts[2] = AccountMeta::new(outsider.pubkey(), true);
        let error = raw_send(&mut f.world.svm, &[forged], &[&outsider]).unwrap_err();
        assert!(error.contains("Custom("), "{error}");

        as_admin(&mut f.world, init_pause_ix(&f.guardian.pubkey()), &relay).expect("init_pause");
        let pause = f.world.data(&PAUSE_ADDRESS);
        assert_eq!(pause.len(), 89);
        assert_eq!(&pause[8..40], f.guardian.pubkey().as_ref(), "guardian");
        assert_eq!(u64_at(&pause, 40), 0, "not paused");
        f
    }

    fn install_mint(&mut self, mint: Pubkey) {
        let program = self.currency.token_program();
        let data = match self.currency {
            Currency::Pyusd | Currency::Usdg => {
                let mut data = if matches!(self.currency, Currency::Usdg) {
                    USDG_FIXTURE.to_vec()
                } else {
                    PYUSD_FIXTURE.to_vec()
                };
                assert_eq!(data[44], 6, "decimals");
                data[36..44].copy_from_slice(&3_000_000_000u64.to_le_bytes());
                data
            }
            _ => {
                // USDC and AUDD on mainnet: 6 decimals, an issuer mint and
                // freeze authority.
                let issuer = Pubkey::new_from_array([55; 32]);
                let mut data = vec![0u8; spl_token::state::Mint::LEN];
                spl_token::state::Mint::pack(
                    spl_token::state::Mint {
                        mint_authority: Some(issuer).into(),
                        supply: 3_000_000_000,
                        decimals: 6,
                        is_initialized: true,
                        freeze_authority: Some(issuer).into(),
                    },
                    &mut data,
                )
                .unwrap();
                data
            }
        };
        self.world.set(
            mint,
            Account {
                lamports: 100_000_000,
                data,
                owner: program,
                ..Account::default()
            },
        );
        assert_eq!(
            escrow::treasury_token_address(&mint, &program),
            ata(&PROTOCOL_TREASURY, &program, &mint),
            "the treasury token account is the treasury's associated account"
        );
        let payer = self.payer.pubkey();
        let holders = [
            (payer, 1_000_000_000u64),
            (self.a.pubkey(), 0),
            (self.b.pubkey(), 0),
            (self.c.pubkey(), 0),
            (self.outsider.pubkey(), 0),
            (PROTOCOL_TREASURY, 0),
        ];
        for (owner, amount) in holders {
            self.world.set(
                ata(&owner, &program, &mint),
                Account {
                    lamports: 10_000_000,
                    data: token_account_data(&program, &mint, &owner, amount),
                    owner: program,
                    ..Account::default()
                },
            );
        }
    }

    fn token_of(&self, owner: &Pubkey) -> Pubkey {
        let mint = self.currency.mint().unwrap();
        ata(owner, &self.currency.token_program(), &mint)
    }

    /// What `owner` holds of the budget's currency: lamports for SOL, the
    /// balance of its associated token account otherwise.
    fn holds(&self, owner: &Pubkey) -> u64 {
        match self.currency.mint() {
            None => self.world.lamports(owner),
            Some(_) => u64_at(&self.world.data(&self.token_of(owner)), 64),
        }
    }

    /// The `Tokens` view the shared token builders take: refunds and the
    /// open's source are the payer's associated account.
    fn tokens(&self) -> Tokens {
        let mint = self.currency.mint().unwrap();
        let program = self.currency.token_program();
        Tokens {
            program,
            mint,
            payer: self.payer.insecure_clone(),
            payee: self.a.insecure_clone(),
            source: ata(&self.payer.pubkey(), &program, &mint),
            recipient: ata(&self.a.pubkey(), &program, &mint),
            treasury_token: escrow::treasury_token_address(&mint, &program),
        }
    }

    /// The relay's mainnet terms for a budget of `total`.
    fn terms(&self, i: u8, total: u64) -> Terms {
        Terms {
            nonce: nonce(i),
            spender: self.spender.spender(),
            judge: self.judge.pubkey(),
            open: OPEN_SLOTS,
            dispute: DISPUTE_SLOTS,
            judge_slots: JUDGE_SLOTS,
            total,
            cap: total / 2,
            flags: FLAG_P256,
            allowlist: [self.a.pubkey(), self.b.pubkey(), self.c.pubkey(), ZERO],
        }
    }

    fn open_ix(&self, terms: &Terms) -> Instruction {
        match self.currency.mint() {
            None => terms.open_ix(&self.payer.pubkey()),
            Some(_) => terms.open_token_ix(&self.tokens()),
        }
    }

    fn budget(&self, terms: &Terms) -> Pubkey {
        budget_address(&self.payer.pubkey(), terms.nonce)
    }

    fn open(&mut self, terms: &Terms) -> (Pubkey, u64) {
        let (relay, payer) = (self.relay.insecure_clone(), self.payer.insecure_clone());
        self.world
            .send(&[self.open_ix(terms)], &[&relay, &payer])
            .expect("open");
        let budget = self.budget(terms);
        let view = read_budget(&self.world, &budget);
        assert_eq!(view.created, self.world.slot());
        assert_eq!(view.flags, FLAG_P256);
        assert_eq!(view.total, terms.total);
        assert_eq!(view.unreserved, terms.total);
        self.world.next_slot();
        (budget, view.created)
    }

    fn payout_account(&self, payee: &Pubkey) -> Pubkey {
        match self.currency.mint() {
            None => *payee,
            Some(_) => self.token_of(payee),
        }
    }

    fn approved(&self, approval: &Approval) -> Instruction {
        let message = approval.message();
        precompile_ix(
            &self.spender.public(),
            &self.spender.sign(&message),
            &message,
            u16::MAX,
        )
    }

    /// A reserve as the relay builds it: the spender's approval, then the
    /// reserve, co-signed by the provider (which pays its rent); the relay
    /// pays the fee here so the provider's balance moves only by the rent.
    fn reserve_ixs(
        &self,
        budget: &Pubkey,
        created: u64,
        payee: &Pubkey,
        amount: u64,
        signed_amount: u64,
    ) -> Vec<Instruction> {
        let payout_account = self.payout_account(payee);
        let approval = Approval {
            budget: *budget,
            created,
            action: RESERVE,
            target: *payee,
            payout_account,
            amount: signed_amount,
            expires: self.world.slot() + APPROVAL_SLOTS,
        };
        let ix = by_approval(
            reserve_ix(budget, created, &ZERO, payee, &payout_account, amount),
            2,
            approval.expires,
        );
        vec![self.approved(&approval), ix]
    }

    fn reserve(&mut self, budget: &Pubkey, created: u64, payee: &Keypair, amount: u64) {
        let ixs = self.reserve_ixs(budget, created, &payee.pubkey(), amount, amount);
        let relay = self.relay.insecure_clone();
        self.world
            .send(&ixs, &[&relay, payee])
            .unwrap_or_else(|e| panic!("reserve {amount}: {e}"));
        let slice = read_reservation(&self.world, &reservation_address(budget, &payee.pubkey()));
        assert_eq!(slice.reserved, amount);
    }

    fn close_by_approval(&mut self, budget: &Pubkey, created: u64) -> Result<Sent, String> {
        let approval = Approval {
            budget: *budget,
            created,
            action: CLOSE,
            target: ZERO,
            payout_account: ZERO,
            amount: 0,
            expires: self.world.slot() + APPROVAL_SLOTS,
        };
        let payer = self.payer.pubkey();
        let ix = match self.currency.mint() {
            None => by_approval(
                close_ix(budget, created, &ZERO, &payer),
                1,
                approval.expires,
            ),
            Some(_) => by_approval(
                token_close_ix(&self.tokens(), budget, created, &ZERO),
                2,
                approval.expires,
            ),
        };
        let pre = self.approved(&approval);
        let relay = self.relay.insecure_clone();
        self.world.send(&[pre, ix], &[&relay])
    }

    fn post(&mut self, budget: &Pubkey, created: u64, payee: &Keypair, amount: u64) {
        let relay = self.relay.insecure_clone();
        self.world
            .send(
                &[post_ix(budget, created, &payee.pubkey(), amount)],
                &[&relay, payee],
            )
            .expect("post_final");
    }

    fn by_payer(
        &mut self,
        name: &str,
        budget: &Pubkey,
        created: u64,
        payee: &Pubkey,
    ) -> Result<Sent, String> {
        let (relay, payer) = (self.relay.insecure_clone(), self.payer.insecure_clone());
        self.world.send(
            &[hold_ix(name, budget, created, payee, &payer.pubkey())],
            &[&relay, &payer],
        )
    }

    fn payout_ix(&self, budget: &Pubkey, created: u64, payee: &Pubkey) -> Instruction {
        match self.currency.mint() {
            None => payout_ix(budget, created, payee, &self.payer.pubkey()),
            Some(_) => token_payout_ix(
                &self.tokens(),
                budget,
                created,
                payee,
                &self.token_of(payee),
            ),
        }
    }

    fn resolve_ix(
        &self,
        budget: &Pubkey,
        created: u64,
        payee: &Pubkey,
        payout: u64,
    ) -> Instruction {
        let judge = self.judge.pubkey();
        match self.currency.mint() {
            None => resolve_ix(budget, created, payee, &self.payer.pubkey(), &judge, payout),
            Some(_) => token_resolve_ix(
                &self.tokens(),
                budget,
                created,
                payee,
                &self.token_of(payee),
                &judge,
                payout,
            ),
        }
    }

    /// Sent by the relay (anyone may pay out).
    fn payout(&mut self, budget: &Pubkey, created: u64, payee: &Pubkey) -> Result<Sent, String> {
        let relay = self.relay.insecure_clone();
        let ix = self.payout_ix(budget, created, payee);
        self.world.send(&[ix], &[&relay])
    }

    fn resolve(
        &mut self,
        budget: &Pubkey,
        created: u64,
        payee: &Pubkey,
        payout: u64,
    ) -> Result<Sent, String> {
        let (relay, judge) = (self.relay.insecure_clone(), self.judge.insecure_clone());
        let ix = self.resolve_ix(budget, created, payee, payout);
        self.world.send(&[ix], &[&relay, &judge])
    }

    /// Balances of everyone the money can reach, in the currency, and the
    /// lamports of the payer and the providers (rent).
    fn snapshot(&self) -> Snapshot {
        let who = [
            self.payer.pubkey(),
            self.a.pubkey(),
            self.b.pubkey(),
            self.c.pubkey(),
            PROTOCOL_TREASURY,
        ];
        Snapshot {
            holds: who.map(|w| self.holds(&w)),
            lamports: who.map(|w| self.world.lamports(&w)),
        }
    }
}

trait Pipe: Sized {
    fn pipe<T>(self, f: impl FnOnce(Self) -> T) -> T {
        f(self)
    }
}
impl<T> Pipe for T {}

#[derive(Clone, Copy, Debug, PartialEq)]
struct Snapshot {
    /// payer, A, B, C, treasury
    holds: [u64; 5],
    lamports: [u64; 5],
}

fn refused(label: &str, result: Result<Sent, String>, code: u32) {
    match result {
        Ok(_) => panic!("{label}: expected Custom({code}), but the call succeeded"),
        Err(error) => assert!(
            error.contains(&format!("Custom({code})")),
            "{label}: expected Custom({code}), got {error}"
        ),
    }
}

// ── The whole lifecycle ─────────────────────────────────────────────────────

/// Open, reserve and raise by P-256 approval, post, waive and pay out early,
/// re-post down, dispute and a judge's split, close by approval, close the
/// paid reservations. Then a second budget with the protocol paused in the
/// middle of it, and unpaused.
fn lifecycle(currency: Currency) {
    let mut f = Fixture::new(currency);
    let (payer, a, b, c) = (f.payer.pubkey(), f.a.pubkey(), f.b.pubkey(), f.c.pubkey());
    let (a_kp, b_kp, c_kp) = (
        f.a.insecure_clone(),
        f.b.insecure_clone(),
        f.c.insecure_clone(),
    );
    let relay = f.relay.insecure_clone();
    let sol = currency.mint().is_none();
    let start = f.snapshot();
    let rent_budget = f.world.svm.minimum_balance_for_rent_exemption(BUDGET_LEN);
    let rent_reservation = f
        .world
        .svm
        .minimum_balance_for_rent_exemption(RESERVATION_LEN);

    // ── Budget 1 ──
    const T: u64 = 100_000_000; // 0.1 SOL, or 100 units: the token cap
    let terms = f.terms(1, T);
    let (budget, created) = f.open(&terms);
    let vault = vault_address(&budget);
    let after_open = f.snapshot();
    if sol {
        // The total and the budget's rent leave the payer.
        assert_eq!(after_open.lamports[0], start.lamports[0] - T - rent_budget);
    } else {
        assert_eq!(after_open.holds[0], start.holds[0] - T);
        assert_eq!(
            u64_at(&f.world.data(&vault), 64),
            T,
            "the whole total is in the vault"
        );
        let rent_vault = f.world.lamports(&vault);
        assert_eq!(
            after_open.lamports[0],
            start.lamports[0] - rent_budget - rent_vault,
            "the payer pays the budget's and the vault's rent"
        );
    }

    // Reserve A 30,000,000 then raise it to 45,000,017 (cap 50,000,000), and
    // B 33,333,333, each by the spender's approval.
    f.reserve(&budget, created, &a_kp, 30_000_000);
    f.reserve(&budget, created, &a_kp, 45_000_017);
    f.reserve(&budget, created, &b_kp, 33_333_333);
    assert_eq!(
        f.world.lamports(&a),
        start.lamports[1] - rent_reservation,
        "A fronts its reservation's rent"
    );

    // Refused: a raise past the per-provider cap; a provider off the
    // allowlist; a reserve whose approval names another amount.
    let ixs = f.reserve_ixs(&budget, created, &a, 50_000_001, 50_000_001);
    refused(
        "above the cap",
        f.world.send(&ixs, &[&relay, &a_kp]),
        ABOVE_PROVIDER_CAP,
    );
    let outsider = f.outsider.insecure_clone();
    let ixs = f.reserve_ixs(&budget, created, &outsider.pubkey(), 1_000_000, 1_000_000);
    refused(
        "off the allowlist",
        f.world.send(&ixs, &[&relay, &outsider]),
        PAYEE_NOT_ALLOWED,
    );
    let ixs = f.reserve_ixs(&budget, created, &a, 50_000_000, 46_000_000);
    refused(
        "approval for another amount",
        f.world.send(&ixs, &[&relay, &a_kp]),
        APPROVAL_MISMATCH,
    );
    // A tampered P-256 signature fails in the precompile, before the program.
    let mut ixs = f.reserve_ixs(&budget, created, &a, 50_000_000, 50_000_000);
    ixs[0].data[16 + 33 + 5] ^= 1;
    let error = f.world.send(&ixs, &[&relay, &a_kp]).err().expect("refused");
    assert!(
        error.contains("InstructionError(0,") && !error.contains("Custom(6"),
        "the precompile (instruction 0) refuses it: {error}"
    );

    // Calls are metered off chain; A posts what it is owed, B posts and
    // then lowers it. A post above the slice is refused.
    refused(
        "post above the slice",
        f.world.send(
            &[post_ix(&budget, created, &a, 45_000_018)],
            &[&relay, &a_kp],
        ),
        INVALID_FINAL_AMOUNT,
    );
    f.post(&budget, created, &a_kp, 40_000_039);
    f.post(&budget, created, &b_kp, 30_000_001);
    f.post(&budget, created, &b_kp, 25_000_000);

    // A posted slice is not paid while the budget is open unless waived.
    refused(
        "payout before the waive",
        f.payout(&budget, created, &a),
        BUDGET_NOT_CLOSED,
    );

    // The fee cannot be routed anywhere but the treasury.
    let mut wrong = f.payout_ix(&budget, created, &a);
    f.by_payer("waive", &budget, created, &a).expect("waive");
    if sol {
        wrong.accounts[4] = AccountMeta::new(f.outsider.pubkey(), false);
        refused(
            "fee to another wallet",
            f.world.send(&[wrong], &[&relay]),
            INVALID_TREASURY,
        );
    } else {
        wrong.accounts[7] = AccountMeta::new(f.token_of(&f.outsider.pubkey()), false);
        refused(
            "fee to another token account",
            f.world.send(&[wrong.clone()], &[&relay]),
            INVALID_TREASURY,
        );
        // Nor the provider's pay to anyone but its own account.
        let mut wrong = f.payout_ix(&budget, created, &a);
        wrong.accounts[6] = AccountMeta::new(f.token_of(&f.outsider.pubkey()), false);
        refused(
            "pay to another token account",
            f.world.send(&[wrong], &[&relay]),
            INVALID_TOKEN_ACCOUNT,
        );
    }

    // A's payout: 40,000,039 posted; fee 40,000,039 / 40 = 1,000,000 (2.5%,
    // rounded down); A gets 39,000,039; the payer gets the unused
    // 45,000,017 - 40,000,039 = 4,999,978 back now.
    let before = f.snapshot();
    f.payout(&budget, created, &a).expect("payout of A");
    let after = f.snapshot();
    assert_eq!(launch_fee(40_000_039), 1_000_000);
    assert_eq!(
        after.holds[1],
        before.holds[1] + 39_000_039,
        "A is paid less the fee"
    );
    assert_eq!(
        after.holds[4],
        before.holds[4] + 1_000_000,
        "the fee is in the treasury"
    );
    assert_eq!(
        after.holds[0],
        before.holds[0] + 4_999_978,
        "the payer has the unused slice back"
    );
    let slice = read_reservation(&f.world, &reservation_address(&budget, &a));
    assert_eq!(slice.state, 3, "paid early: kept on record until the close");

    // B: the payer disputes; the judge cannot pay more than was posted.
    f.by_payer("dispute", &budget, created, &b)
        .expect("dispute");
    refused(
        "ruling above the post",
        f.resolve(&budget, created, &b, 25_000_001),
        INVALID_RESOLUTION,
    );
    // The judge pays 12,345,678: fee 308,641; B gets 12,037,037; the payer
    // gets 33,333,333 - 12,345,678 = 20,987,655 back.
    let before = f.snapshot();
    f.resolve(&budget, created, &b, 12_345_678)
        .expect("resolve");
    let after = f.snapshot();
    assert_eq!(launch_fee(12_345_678), 308_641);
    assert_eq!(after.holds[2], before.holds[2] + 12_037_037);
    assert_eq!(after.holds[4], before.holds[4] + 308_641);
    assert_eq!(after.holds[0], before.holds[0] + 20_987_655);

    // The spender closes by approval: the unreserved 100,000,000 -
    // 45,000,017 - 33,333,333 = 21,666,650 goes back, and with nothing left
    // to settle the budget (and vault) close, rent to the payer.
    let before = f.snapshot();
    f.close_by_approval(&budget, created)
        .expect("close by approval");
    let after = f.snapshot();
    // (For SOL the budget's rent, 3,319,920 lamports, comes back with it.)
    let rent_back = if sol { rent_budget } else { 0 };
    assert_eq!(after.holds[0], before.holds[0] + 21_666_650 + rent_back);
    assert!(!f.world.exists(&budget), "the budget is closed outright");
    if !sol {
        assert!(!f.world.exists(&vault), "the vault is closed");
    }
    // The paid reservations close by the payout call, rent to each provider.
    f.payout(&budget, created, &a)
        .expect("close A's reservation");
    f.payout(&budget, created, &b)
        .expect("close B's reservation");
    assert!(!f.world.exists(&reservation_address(&budget, &a)));
    assert!(!f.world.exists(&reservation_address(&budget, &b)));

    // By hand: the payer paid 40,000,039 + 12,345,678 = 52,345,717, the
    // providers got that less 1,308,641 of fees, all rent came back.
    let end = f.snapshot();
    let paid = 40_000_039 + 12_345_678;
    let fees = 1_000_000 + 308_641;
    assert_eq!(end.holds[0], start.holds[0] - paid, "payer");
    assert_eq!(end.holds[1], start.holds[1] + 39_000_039, "A");
    assert_eq!(end.holds[2], start.holds[2] + 12_037_037, "B");
    assert_eq!(end.holds[4], start.holds[4] + fees, "treasury");
    assert_eq!(
        39_000_039 + 12_037_037 + fees,
        paid,
        "nothing created or lost"
    );
    if !sol {
        // Rent is all back; only the token balances moved.
        assert_eq!(
            end.lamports, start.lamports,
            "lamports of payer, providers, treasury"
        );
    } else {
        assert_eq!(end.lamports[3], start.lamports[3], "C did nothing");
    }

    // ── Budget 2: the pause, mid-lifecycle ──
    let terms = f.terms(2, T);
    let (budget, created) = f.open(&terms);
    let vault = vault_address(&budget);
    f.reserve(&budget, created, &a_kp, 20_000_000);
    f.reserve(&budget, created, &b_kp, 10_000_000);
    f.reserve(&budget, created, &c_kp, 5_000_000);
    f.post(&budget, created, &a_kp, 15_000_007);
    f.post(&budget, created, &b_kp, 9_000_000);

    let guardian = f.guardian.insecure_clone();
    f.world
        .send(
            &[pause_ix("pause", &guardian.pubkey(), &[], vec![])],
            &[&guardian],
        )
        .expect("pause");
    let paused_at = f.world.slot();
    assert_eq!(
        u64_at(&f.world.data(&PAUSE_ADDRESS), 40),
        paused_at + PAUSE_SLOTS
    );
    f.world.next_slot();
    let held = f.snapshot();

    // Nothing new comes in.
    let open = f.open_ix(&f.terms(3, T));
    let payer_kp = f.payer.insecure_clone();
    refused(
        "open while paused",
        f.world.send(&[open], &[&relay, &payer_kp]),
        PROTOCOL_PAUSED,
    );
    let ixs = f.reserve_ixs(&budget, created, &a, 25_000_000, 25_000_000);
    refused(
        "raise while paused",
        f.world.send(&ixs, &[&relay, &a_kp]),
        PROTOCOL_PAUSED,
    );

    // What moves no money to a provider goes ahead: a waive, a dispute.
    f.by_payer("waive", &budget, created, &a)
        .expect("waive while paused");
    f.by_payer("dispute", &budget, created, &b)
        .expect("dispute while paused");
    let disputed_at = f.world.slot();
    // No provider payout and no fee while paused.
    refused(
        "payout of a waived slice",
        f.payout(&budget, created, &a),
        PROTOCOL_PAUSED,
    );
    refused(
        "a ruling that pays",
        f.resolve(&budget, created, &b, 4_000_000),
        PROTOCOL_PAUSED,
    );
    // The guardian cannot unpause.
    let error = raw_send(
        &mut f.world.svm,
        &[pause_ix("unpause", &guardian.pubkey(), &[], vec![])],
        &[&guardian],
    )
    .unwrap_err();
    assert!(
        error.contains(&format!("Custom({NOT_PAUSE_AUTHORITY})")),
        "{error}"
    );

    // Refunds keep working: the close by approval returns the unreserved
    // 100,000,000 - 35,000,000 = 65,000,000 at once.
    let before = f.snapshot();
    f.close_by_approval(&budget, created)
        .expect("close while paused");
    let closed_at = f.world.slot();
    assert_eq!(f.snapshot().holds[0], before.holds[0] + 65_000_000);
    assert_eq!(
        read_budget(&f.world, &budget).flags & FLAG_CLOSED,
        FLAG_CLOSED
    );

    // C never posted: once the dispute window has ended its slice goes back
    // in full, and C gets its rent back, all while paused.
    f.world.warp(closed_at + DISPUTE_SLOTS);
    let before = f.snapshot();
    f.payout(&budget, created, &c)
        .expect("refund of an unposted slice while paused");
    let after = f.snapshot();
    assert_eq!(after.holds[0], before.holds[0] + 5_000_000);
    if !sol {
        assert_eq!(after.holds[3], before.holds[3], "C is paid nothing");
    }
    assert_eq!(
        after.lamports[3],
        before.lamports[3] + rent_reservation,
        "C has its rent back"
    );
    // B's judge never rules: when its window ends B's slice goes back in full.
    f.world.warp(disputed_at + JUDGE_SLOTS);
    assert!(f.world.slot() < paused_at + PAUSE_SLOTS, "still paused");
    let before = f.snapshot();
    f.payout(&budget, created, &b)
        .expect("refund after the judge's window while paused");
    let after = f.snapshot();
    assert_eq!(after.holds[0], before.holds[0] + 10_000_000);
    let rent_r = if sol { rent_reservation } else { 0 };
    assert_eq!(
        after.holds[2],
        before.holds[2] + rent_r,
        "B is paid nothing (SOL: its rent back)"
    );
    assert_eq!(
        after.lamports[2],
        before.lamports[2] + rent_reservation,
        "B has its rent back"
    );
    // A's waived slice is still held.
    refused(
        "payout of A still held",
        f.payout(&budget, created, &a),
        PROTOCOL_PAUSED,
    );
    let during = f.snapshot();
    assert_eq!(
        during.holds[1], held.holds[1],
        "no provider payout while paused"
    );
    assert_eq!(during.holds[4], held.holds[4], "no fee while paused");
    assert_eq!(
        during.lamports[4], held.lamports[4],
        "the treasury wallet is untouched"
    );

    // The admin unpauses; A's payout goes through: fee 15,000,007 / 40 =
    // 375,000; A gets 14,625,007; the payer gets 4,999,993 back; that was
    // the last slice, so the budget (and vault) close, rent to the payer.
    as_admin(
        &mut f.world,
        pause_ix("unpause", &ADMIN, &[], vec![]),
        &relay,
    )
    .expect("unpause");
    assert_eq!(u64_at(&f.world.data(&PAUSE_ADDRESS), 40), 0);
    let before = f.snapshot();
    f.payout(&budget, created, &a)
        .expect("payout after the unpause");
    let after = f.snapshot();
    assert_eq!(launch_fee(15_000_007), 375_000);
    assert_eq!(
        after.holds[1],
        before.holds[1] + 14_625_007 + if sol { rent_reservation } else { 0 }
    );
    assert_eq!(after.holds[4], before.holds[4] + 375_000);
    assert_eq!(after.holds[0], before.holds[0] + 4_999_993 + rent_back);
    assert!(!f.world.exists(&budget) && !f.world.exists(&vault));
    for p in [a, b, c] {
        assert!(!f.world.exists(&reservation_address(&budget, &p)));
    }

    // Both budgets, by hand.
    let end = f.snapshot();
    assert_eq!(end.holds[0], start.holds[0] - paid - 15_000_007, "payer");
    assert_eq!(end.holds[1], start.holds[1] + 39_000_039 + 14_625_007, "A");
    assert_eq!(end.holds[2], start.holds[2] + 12_037_037, "B");
    assert_eq!(end.holds[3], start.holds[3], "C");
    assert_eq!(end.holds[4], start.holds[4] + fees + 375_000, "treasury");
    if !sol {
        assert_eq!(
            end.lamports, start.lamports,
            "every lamport of rent came back"
        );
    }
    // (For SOL the figures above are lamports, rent included: it all came back.)
    let _ = payer;
}

#[test]
fn s7b_sol_budget_lifecycle_with_pause() {
    lifecycle(Currency::Sol);
}

#[test]
fn s7b_usdc_budget_lifecycle_with_pause() {
    lifecycle(Currency::Usdc);
}

#[test]
fn s7b_audd_budget_lifecycle_with_pause() {
    lifecycle(Currency::Audd);
}

#[test]
fn s7b_pyusd_budget_lifecycle_with_pause() {
    lifecycle(Currency::Pyusd);
}

#[test]
fn s7b_usdg_budget_lifecycle_with_pause() {
    lifecycle(Currency::Usdg);
}

// ── Fee rate, ceilings, caps ────────────────────────────────────────────────

/// One provider, one waived slice of `paid`, paid out at `unix`. Returns
/// (to the provider, to the treasury).
fn one_payout(currency: Currency, total: u64, cap: u64, paid: u64, unix: i64) -> (u64, u64) {
    one_payout_of(currency, total, cap, paid, paid, unix)
}

fn one_payout_of(
    currency: Currency,
    total: u64,
    cap: u64,
    reserved: u64,
    paid: u64,
    unix: i64,
) -> (u64, u64) {
    let mut f = Fixture::new(currency);
    let a_kp = f.a.insecure_clone();
    let a = a_kp.pubkey();
    let terms = Terms {
        cap,
        ..f.terms(1, total)
    };
    let (budget, created) = f.open(&terms);
    f.reserve(&budget, created, &a_kp, reserved);
    f.post(&budget, created, &a_kp, paid);
    f.by_payer("waive", &budget, created, &a).expect("waive");
    set_unix_time(&mut f.world, unix);
    let before = f.snapshot();
    f.payout(&budget, created, &a).expect("payout");
    let after = f.snapshot();
    (
        after.holds[1] - before.holds[1],
        after.holds[4] - before.holds[4],
    )
}

#[test]
fn s7b_fee_is_the_launch_rate_until_1_april_2027_then_5_percent() {
    // 0.25 SOL, half of the largest SOL budget.
    assert_eq!(
        one_payout(
            Currency::Sol,
            MAX_SOL_BUDGET,
            MAX_SOL_BUDGET / 2,
            250_000_000,
            LAUNCH_RATE_ENDS_UNIX - 1
        ),
        (243_750_000, 6_250_000),
        "2.5% the second before"
    );
    assert_eq!(
        one_payout(
            Currency::Sol,
            MAX_SOL_BUDGET,
            MAX_SOL_BUDGET / 2,
            250_000_000,
            LAUNCH_RATE_ENDS_UNIX
        ),
        (237_500_000, 12_500_000),
        "5% from 2027-04-01T00:00:00Z"
    );
    assert_eq!(
        one_payout(
            Currency::Usdc,
            MAX_TOKEN_BUDGET,
            MAX_TOKEN_BUDGET / 2,
            50_000_000,
            LAUNCH_RATE_ENDS_UNIX
        ),
        (47_500_000, 2_500_000)
    );
    // Below 40 base units the launch fee rounds to nothing.
    // (The smallest slice of a 1 USDC budget is 1%, 10,000 base units.)
    assert_eq!(
        one_payout_of(
            Currency::Usdc,
            1_000_000,
            500_000,
            10_000,
            39,
            LAUNCH_DAY_UNIX
        ),
        (39, 0)
    );
}

#[test]
fn s7b_the_sol_fee_ceiling_cannot_bind_at_v1_caps() {
    // The largest SOL payout a budget allows: the whole 0.5 SOL in one slice
    // (cap 0 = the total), at the full 5% rate: 0.025 SOL, a quarter of the
    // 0.1 SOL ceiling. The ceiling needs a 2 SOL payout at 5% (4 SOL at
    // 2.5%), which no budget or escrow can hold.
    let (to_payee, fee) = one_payout(
        Currency::Sol,
        MAX_SOL_BUDGET,
        0,
        MAX_SOL_BUDGET,
        LAUNCH_RATE_ENDS_UNIX,
    );
    assert_eq!((to_payee, fee), (475_000_000, 25_000_000));
    assert!(fee < SOL_FEE_CAP);
    assert_eq!(escrow::SOL_FEE_CAP_LAMPORTS, SOL_FEE_CAP);

    // Opens above the per-budget caps are refused.
    for (currency, total) in [
        (Currency::Sol, MAX_SOL_BUDGET + 1),
        (Currency::Usdc, MAX_TOKEN_BUDGET + 1),
        (Currency::Pyusd, MAX_TOKEN_BUDGET + 1),
    ] {
        let mut f = Fixture::new(currency);
        let terms = Terms {
            cap: 0,
            ..f.terms(1, total)
        };
        let (relay, payer) = (f.relay.insecure_clone(), f.payer.insecure_clone());
        let ix = f.open_ix(&terms);
        refused(
            &format!("{currency:?} above the cap"),
            f.world.send(&[ix], &[&relay, &payer]),
            AMOUNT_ABOVE_CAP,
        );
    }
}
