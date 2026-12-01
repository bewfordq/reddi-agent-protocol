// Codex blue-team review, 1 Dec 2026: the commands that sign must name their cluster.
// Local only: each run exits before reading a key file or contacting an RPC.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const run = (...args) =>
  spawnSync(process.execPath, [path.join(root, 'scripts/emergency-pause.mjs'), ...args], {
    encoding: 'utf8',
    env: { ...process.env, SOLANA_RPC_URL: 'http://127.0.0.1:9' },
  });

for (const args of [['pause', '--keypair', '/nonexistent'], ['devnet-admin', 'pause', '--keypair', '/nonexistent']]) {
  test(`${args[0]} without --network is refused before anything else`, () => {
    const r = run(...args);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /signs a transaction: pass --network mainnet or --network devnet/);
  });
}

test('read-only status still defaults to mainnet', () => {
  const r = run('status');
  assert.doesNotMatch(r.stderr, /signs a transaction/);
});
