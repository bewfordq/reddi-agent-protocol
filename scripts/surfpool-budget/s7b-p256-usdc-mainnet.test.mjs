// Audit 934d6d0 S7-B: a mainnet relay Budget, as `lib/budget/page.ts`,
// `lib/budget/custody.ts` and `lib/budget/relay.ts` build it, on an offline
// embedded Surfpool (loopback, no remote RPC) running the mainnet build of the
// program (RAP_BUDGET_SURFPOOL_SO). USDC is the mainnet mint's account bytes
// from `fixtures/mainnet-mints.json`. The spender is a local P-256 key in
// place of the Vercel KMS key; every instruction comes from
// `packages/x402-solana/src/budget.ts`.
//
//   RAP_BUDGET_SURFPOOL_SO=<mainnet .so> node --test scripts/surfpool-budget/s7b-p256-usdc-mainnet.test.mjs

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, randomBytes, sign as cryptoSign } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { Surfnet } from '@solana/surfpool';
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, SYSVAR_CLOCK_PUBKEY, Transaction, TransactionInstruction } from '@solana/web3.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const jiti = createJiti(import.meta.url);
const B = await jiti.import(path.join(root, 'packages/x402-solana/src/budget.ts'));
const TE = await jiti.import(path.join(root, 'packages/x402-solana/src/token-escrow.ts'));
const PAUSE = await jiti.import(path.join(root, 'packages/x402-solana/src/pause.ts'));
const require = createRequire(import.meta.url);
const spl = require('@solana/spl-token');

const SO = process.env.RAP_BUDGET_SURFPOOL_SO;
const PROGRAM = new PublicKey('DcfW3CxtZ6GnDU9xgA3sB7X4iFSvKRneYJ2Kvgdj5Ucu');
const TREASURY = new PublicKey('5CsBuTBFKu12JSs4CUbmv5MR218RYtNmAoQmLf5x3Hxe');
const BURN = new PublicKey('1nc1nerator11111111111111111111111111111111');
const snapshot = JSON.parse(fs.readFileSync(path.join(here, 'fixtures/mainnet-mints.json'), 'utf8'));
const USDC = new PublicKey(snapshot.USDC.address);
const TOKEN = spl.TOKEN_PROGRAM_ID;
// lib/budget/page.ts, custody.ts, relay.ts
const OPEN = 648_000n;
const DISPUTE = 216_000n;
const JUDGE = 648_000n;
const APPROVAL_SLOTS = 150n;
const RESERVE_COMPUTE_UNITS = 60_000;
const TOTAL = 5_000_000n; // the $5 default

let surfnet;
let c;
const pauseAddress = PublicKey.findProgramAddressSync([Buffer.from('pause')], PROGRAM)[0];
const disc = (name) => createHash('sha256').update(`global:${name}`).digest().subarray(0, 8);
const agentOf = (owner) => PublicKey.findProgramAddressSync([Buffer.from('agent'), owner.toBuffer()], PROGRAM)[0];
const fund = (who, lamports = 2_000_000_000) => surfnet.fundSol(who.publicKey.toBase58(), lamports);
const clockSlot = async () => (await c.getAccountInfo(SYSVAR_CLOCK_PUBKEY, 'processed')).data.readBigUInt64LE(0);
const ata = (owner) => spl.getAssociatedTokenAddressSync(USDC, owner, true, TOKEN);
const balance = async (account) => BigInt((await c.getTokenAccountBalance(account, 'processed')).value.amount);
const lamports = async (k) => BigInt(await c.getBalance(k, 'processed'));

async function travelTo(target) {
  if ((await clockSlot()) < target) surfnet.timeTravelToSlot(Number(target));
  for (let i = 0; i < 200; i += 1) {
    if ((await clockSlot()) >= target) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`clock did not reach slot ${target}`);
}

async function send(ixs, signers) {
  const tx = new Transaction().add(...ixs);
  tx.feePayer = signers[0].publicKey;
  tx.recentBlockhash = (await c.getLatestBlockhash('processed')).blockhash;
  tx.sign(...signers);
  const sig = await c.sendRawTransaction(tx.serialize(), { preflightCommitment: 'processed' });
  let st;
  for (let i = 0; i < 200; i += 1) {
    st = await c.getSignatureStatus(sig);
    if (st.value) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  if (!st?.value) throw new Error(`not confirmed: ${sig}`);
  if (st.value.err) throw Object.assign(new Error(`failed: ${JSON.stringify(st.value.err)}`), { err: st.value.err });
  return BigInt(st.value.slot);
}

function errorNumber(e) {
  const text = [e?.message ?? '', ...(e?.transactionLogs ?? e?.logs ?? [])].join('\n');
  const hex = text.match(/custom program error: 0x([0-9a-f]+)/i);
  if (hex) return parseInt(hex[1], 16);
  const custom = JSON.stringify(e?.err ?? '').match(/"Custom":(\d+)/);
  return custom ? Number(custom[1]) : undefined;
}
async function refuses(code, ixs, signers, what) {
  await assert.rejects(send(ixs, signers), (e) => {
    assert.equal(errorNumber(e), code, `${what}: expected ${code}, got ${errorNumber(e)} (${e.message.slice(0, 300)})`);
    return true;
  });
}

function registerAgentIx(owner, agentType) {
  const name = Buffer.from('s7b/p256', 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(name.length);
  const rate = Buffer.alloc(8);
  rate.writeBigUInt64LE(1_000n);
  return new TransactionInstruction({
    programId: PROGRAM,
    data: Buffer.concat([disc('register_agent'), Buffer.from([agentType]), len, name, rate, Buffer.from([0])]),
    keys: [
      { pubkey: agentOf(owner), isSigner: false, isWritable: true },
      { pubkey: owner, isSigner: true, isWritable: true },
      { pubkey: BURN, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
  });
}
async function newAgent(agentType) {
  const kp = Keypair.generate();
  fund(kp);
  await send([registerAgentIx(kp.publicKey, agentType)], [kp]);
  return kp;
}

/** The pause account as `init_pause` leaves it, paused until `until` (0: not paused). */
function setPause(until) {
  const guardian = Buffer.alloc(32, 7);
  const u = Buffer.alloc(8);
  u.writeBigUInt64LE(until);
  const data = Buffer.concat([createHash('sha256').update('account:PauseState').digest().subarray(0, 8), guardian, u, Buffer.alloc(8), guardian, Buffer.from([255])]);
  surfnet.setAccount(pauseAddress.toBase58(), 1_510_320, data, PROGRAM.toBase58());
}

// The spender: a P-256 key, as the KMS holds it.
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = publicKey.export({ format: 'jwk' });
const P256_PUBLIC = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
const signP256 = (message) => cryptoSign('sha256', message, { key: privateKey, dsaEncoding: 'der' });

/** What the signer returns (custody.ts approveSpend): the precompile and the call. */
function approved(b, action, extra = {}, cluster = 'mainnet', slotNow) {
  const expiresSlot = slotNow + APPROVAL_SLOTS;
  const message = B.budgetApprovalMessage({ programId: PROGRAM, budget: b.budget, createdSlot: b.createdSlot, action, expiresSlot, cluster, ...extra });
  const pre = B.secp256r1ApprovalInstruction({ publicKey: P256_PUBLIC, signature: signP256(message), message });
  const authority = { p256ExpiresSlot: expiresSlot };
  let call;
  if (action === 'reserve') {
    call = B.reserveInstruction({ programId: PROGRAM, budget: b.budget, createdSlot: b.createdSlot, spender: authority, payee: extra.payee, amount: extra.amount, payoutAccount: extra.payoutAccount });
  } else {
    call = B.closeBudgetInstruction({ programId: PROGRAM, budget: b.budget, createdSlot: b.createdSlot, signer: authority, payer: b.payer.publicKey, token: { mint: USDC, refund: ata(b.payer.publicKey), tokenProgram: TOKEN } });
  }
  return [pre, call];
}

before(async () => {
  assert.ok(SO, 'set RAP_BUDGET_SURFPOOL_SO to the mainnet build');
  surfnet = Surfnet.startWithConfig({ offline: true });
  surfnet.deploy({ programId: PROGRAM.toBase58(), soPath: SO });
  surfnet.fundSol(TREASURY.toBase58(), 10_000_000);
  surfnet.fundSol(BURN.toBase58(), 10_000_000);
  setPause(0n);
  surfnet.setAccount(snapshot.USDC.address, Number(snapshot.USDC.lamports), Buffer.from(snapshot.USDC.dataBase64, 'base64'), snapshot.USDC.owner);
  c = new Connection(surfnet.rpcUrl, 'processed');
  assert.match(surfnet.rpcUrl, /^http:\/\/127\.0\.0\.1:\d+$/, 'loopback only');
  assert.ok((await c.getAccountInfo(PROGRAM))?.executable);
});
after(() => {
  try {
    surfnet?.stop();
  } catch {
    // gone
  }
});

test('a mainnet relay USDC Budget: P-256 reserve, post, payer approve, judge, close by approval, pause and unpause', async () => {
  const payer = Keypair.generate();
  fund(payer);
  const a = await newAgent(0);
  const b2 = await newAgent(0);
  const judge = await newAgent(1);
  for (const k of [payer.publicKey, a.publicKey, b2.publicKey, TREASURY]) {
    await send([spl.createAssociatedTokenAccountIdempotentInstruction(payer.publicKey, ata(k), k, USDC, TOKEN)], [payer]);
  }
  const holder = Keypair.generate();
  fund(holder, 100_000_000);
  surfnet.setTokenBalance(holder.publicKey.toBase58(), USDC.toBase58(), Number(TOTAL), TOKEN.toBase58());
  await send([spl.createTransferCheckedInstruction(ata(holder.publicKey), USDC, ata(payer.publicKey), holder.publicKey, TOTAL, 6, [], TOKEN)], [holder]);
  assert.ok(TE.treasuryTokenAccount({ mint: USDC, tokenProgram: TOKEN }).equals(ata(TREASURY)), 'the fee goes to the treasury ATA');

  // page.ts startBudget: flag 0x08, allowlist, judge, cap half the total, the app's windows.
  const nonce = randomBytes(16);
  const spender = await B.p256SpenderAddress(P256_PUBLIC);
  const open = B.openBudgetInstruction({
    programId: PROGRAM, payer: payer.publicKey, nonce, spender, judge: judge.publicKey, spenderMayWaive: false,
    openSlots: OPEN, disputeSlots: DISPUTE, judgeSlots: JUDGE, total: TOTAL, perProviderCap: TOTAL / 2n,
    allowlist: [a.publicKey, b2.publicKey], p256Spender: true,
    token: { mint: USDC, source: ata(payer.publicKey), tokenProgram: TOKEN },
  });
  const lamportsBefore = await lamports(payer.publicKey);
  const created = await send([ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000 }), open], [payer]);
  const budget = B.budgetAddress(payer.publicKey, nonce, PROGRAM);
  const state = B.decodeBudget((await c.getAccountInfo(budget, 'processed')).data);
  assert.equal(state.createdSlot, created);
  assert.equal(state.p256Spender, true);
  assert.equal(state.perProviderCap, TOTAL / 2n);
  assert.equal(await balance(ata(payer.publicKey)), 0n);
  await travelTo(created + 1n);
  const bud = { budget, createdSlot: created, payer };

  // relay.ts reserveTransaction: compute limit, approval, reserve; the provider signs and pays.
  const reserveAs = async (payee, amount, cluster = 'mainnet') => {
    const ixs = approved(bud, 'reserve', { payee: payee.publicKey, payoutAccount: ata(payee.publicKey), amount }, cluster, await clockSlot());
    return send([ComputeBudgetProgram.setComputeUnitLimit({ units: RESERVE_COMPUTE_UNITS }), ...ixs], [payee]);
  };
  // An approval made for the devnet build does not work on the mainnet build (cluster byte).
  await refuses(6100, [ComputeBudgetProgram.setComputeUnitLimit({ units: RESERVE_COMPUTE_UNITS }), ...approved(bud, 'reserve', { payee: a.publicKey, payoutAccount: ata(a.publicKey), amount: 1_000_000n }, 'devnet', await clockSlot())], [a], 'devnet approval');
  await reserveAs(a, 1_000_000n);
  await reserveAs(a, 2_000_000n); // a raise
  await reserveAs(b2, 1_500_000n);
  await refuses(6082, [ComputeBudgetProgram.setComputeUnitLimit({ units: RESERVE_COMPUTE_UNITS }), ...approved(bud, 'reserve', { payee: b2.publicKey, payoutAccount: ata(b2.publicKey), amount: 2_500_001n }, 'mainnet', await clockSlot())], [b2], 'above the cap');

  // Posts; the payer approves A's (waive) and it is paid at once; disputes B's.
  const of = { programId: PROGRAM, budget, createdSlot: created };
  await send([B.postFinalInstruction({ ...of, payee: a.publicKey, amount: 1_234_567n })], [a]);
  await send([B.postFinalInstruction({ ...of, payee: b2.publicKey, amount: 1_000_003n })], [b2]);
  await send([B.waiveInstruction({ ...of, payee: a.publicKey, signer: payer.publicKey })], [payer]);
  const exit = (payee) => ({ ...of, payee: payee.publicKey, payer: payer.publicKey, treasury: TREASURY, token: { mint: USDC, payoutAccount: ata(payee.publicKey), treasuryToken: ata(TREASURY), refund: ata(payer.publicKey), tokenProgram: TOKEN } });
  await send([B.payoutInstruction(exit(a))], [a]);
  // 1,234,567: fee 30,864 (2.5% down), A 1,203,703, payer back 765,433.
  assert.equal(await balance(ata(a.publicKey)), 1_203_703n);
  assert.equal(await balance(ata(TREASURY)), 30_864n);
  assert.equal(await balance(ata(payer.publicKey)), 765_433n);
  await send([B.disputeInstruction({ ...of, payee: b2.publicKey, payer: payer.publicKey })], [payer]);

  // The protocol is paused: no ruling that pays, but the close by approval refunds.
  setPause(BigInt(Number.MAX_SAFE_INTEGER));
  await refuses(6101, [B.resolveInstruction({ ...exit(b2), judge: judge.publicKey, payout: 400_000n })], [judge], 'ruling that pays while paused');
  await refuses(6101, [ComputeBudgetProgram.setComputeUnitLimit({ units: RESERVE_COMPUTE_UNITS }), ...approved(bud, 'reserve', { payee: b2.publicKey, payoutAccount: ata(b2.publicKey), amount: 2_000_000n }, 'mainnet', await clockSlot())], [b2], 'raise while paused');
  const relayKey = Keypair.generate();
  fund(relayKey, 100_000_000);
  await send(approved(bud, 'close', {}, 'mainnet', await clockSlot()), [relayKey]);
  // Unreserved 5,000,000 - 2,000,000 - 1,500,000 = 1,500,000 back.
  assert.equal(await balance(ata(payer.publicKey)), 765_433n + 1_500_000n);
  assert.equal(await balance(ata(TREASURY)), 30_864n, 'no fee while paused');
  // Unpaused, the judge pays B 400,000: fee 10,000, B 390,000, payer back 1,100,000.
  setPause(0n);
  await send([B.resolveInstruction({ ...exit(b2), judge: judge.publicKey, payout: 400_000n })], [judge]);
  assert.equal(await balance(ata(b2.publicKey)), 390_000n);
  assert.equal(await balance(ata(TREASURY)), 40_864n);
  assert.equal(await balance(ata(payer.publicKey)), 765_433n + 1_500_000n + 1_100_000n);
  // A's paid reservation closes by the payout call; the budget and vault are gone, rent back.
  await send([B.payoutInstruction(exit(a))], [a]);
  assert.equal(await c.getAccountInfo(budget, 'processed'), null);
  assert.equal(await c.getAccountInfo(B.budgetVaultAddress(budget, PROGRAM), 'processed'), null);
  assert.equal(await c.getAccountInfo(B.reservationAddress(budget, a.publicKey, PROGRAM), 'processed'), null);
  assert.equal(await c.getAccountInfo(B.reservationAddress(budget, b2.publicKey, PROGRAM), 'processed'), null);
  // By hand: paid 1,234,567 + 400,000 = 1,634,567; fees 40,864; providers 1,593,703.
  assert.equal(TOTAL - (await balance(ata(payer.publicKey))), 1_634_567n);
  // The payer's lamports: the budget's and vault's rent came back; it paid only three fees
  // (open with a 60-lamport priority fee, waive, dispute).
  assert.equal(await lamports(payer.publicKey), lamportsBefore - 5_000n - 60n - 5_000n - 5_000n);
});
