import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { buildProviderAdl, type ProviderAdlInput } from '../dist/adl.js';
import {
  AGENT_REGISTRATION_TYPE,
  SOLANA_AGENT_REGISTRY,
  adlAgentRegistrations,
  agentRegistryId,
  buildAgentRegistrationFile,
  checkAgentRegistryLink,
  withAdlAgentRegistration,
} from '../dist/solana-agent-registry.js';
import * as root from '../dist/index.js';

const PAY_TO = '7cpn7k1EeaM2KsGXWiG2hmNkEWczRsyBD7WaDvRTttb6';
const ASSET = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin';
const OTHER = '4WzTwzZoNf6gvKroy63Zs3Be7btuyTACxntv9Es1STCJ';

const input: ProviderAdlInput = {
  name: 'RAP Humaniser',
  description: 'Rewrites text so it reads like a person wrote it.',
  model: 'google/gemma-4-26b-a4b-it',
  network: 'solana-devnet',
  currency: 'USDC',
  mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
  payTo: PAY_TO,
  price: { per: 'token', inputPerMillion: '0.13', outputPerMillion: '0.65', maxPerCall: '0.05' },
  endpointUrl: 'https://devnet-providers.agent-protocol.reddi.tech/humaniser',
};
const options = {
  adlUrl: 'https://devnet-providers.agent-protocol.reddi.tech/humaniser/.well-known/adl.yaml',
  listingUrl: `https://devnet.agent-protocol.reddi.tech/agents/${PAY_TO}`,
  displayName: 'RAP Humaniser',
};

describe('Solana Agent Registry: registry ids', () => {
  it('names the 8004-solana programs and CAIP-2 chains', () => {
    assert.equal(SOLANA_AGENT_REGISTRY['solana-mainnet-beta'].program, '8oo4dC4JvBLwy5tGgiH3WwK4B9PWxL9Z4XjA2jzkQMbQ');
    assert.equal(agentRegistryId('solana-mainnet-beta'), 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:8oo4dC4JvBLwy5tGgiH3WwK4B9PWxL9Z4XjA2jzkQMbQ');
    assert.equal(agentRegistryId('solana-devnet'), 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:8oo4J9tBB3Hna1jRQ3rWvJjojqM5DYTDJo5cejUuJy3C');
  });
  it('is exported from the package root too', () => {
    assert.equal(root.buildAgentRegistrationFile, buildAgentRegistrationFile);
  });
});

describe('RAP-8004-MAP-S1: a live Level 3 ADL gives a registration-v1 file', () => {
  it('lists the listing, the ADL, the endpoint and the paid wallet, with x402 support', () => {
    const result = buildAgentRegistrationFile(buildProviderAdl(input), options);
    assert.ok(result.ok, JSON.stringify(result));
    const { file } = result;
    assert.equal(file.type, AGENT_REGISTRATION_TYPE);
    assert.equal(file.name, 'RAP Humaniser');
    assert.equal(file.description, input.description);
    assert.equal(file.x402Support, true);
    assert.equal(file.active, true);
    assert.deepEqual(file.supportedTrust, ['reputation', 'crypto-economic']);
    assert.deepEqual(file.services, [
      { name: 'web', endpoint: options.listingUrl },
      { name: 'RAP-ADL', endpoint: options.adlUrl, version: 'reddiagent.dev/v0.3' },
      { name: 'RAP-provider', endpoint: input.endpointUrl },
      { name: 'agentWallet', endpoint: `solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:${PAY_TO}` },
    ]);
    assert.equal(file.registrations, undefined, 'an unregistered provider names no registration');
  });
  it('carries the registry entry once the ADL names its asset', () => {
    const doc = withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET);
    const result = buildAgentRegistrationFile(doc, options);
    assert.ok(result.ok);
    assert.deepEqual(result.file.registrations, [{ agentId: ASSET, agentRegistry: agentRegistryId('solana-devnet') }]);
  });
  it('falls back to the ADL name when no display name is given', () => {
    const result = buildAgentRegistrationFile(buildProviderAdl(input), { adlUrl: options.adlUrl, listingUrl: options.listingUrl });
    assert.ok(result.ok);
    assert.equal(result.file.name, 'rap-humaniser');
  });
});

describe('RAP-8004-MAP-S2: the link holds only when both sides point at each other', () => {
  const linkedDoc = withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET);
  it('links when the ADL names the asset and the agent wallet is payTo', () => {
    assert.deepEqual(checkAgentRegistryLink(linkedDoc, { asset: ASSET, network: 'solana-devnet', agentWallet: PAY_TO }), { linked: true, problems: [] });
  });
  it('names the registry side when the agent wallet is someone else', () => {
    const link = checkAgentRegistryLink(linkedDoc, { asset: ASSET, network: 'solana-devnet', agentWallet: OTHER });
    assert.equal(link.linked, false);
    assert.equal(link.problems.length, 1);
    assert.match(link.problems[0], /^registry side: .* not the ADL payTo/);
  });
  it('names the registry side when no agent wallet is set', () => {
    const link = checkAgentRegistryLink(linkedDoc, { asset: ASSET, network: 'solana-devnet', agentWallet: null });
    assert.equal(link.linked, false);
    assert.match(link.problems[0], /^registry side: .* has no agent wallet/);
  });
  it('names the ADL side for a look-alike asset the ADL does not name', () => {
    const link = checkAgentRegistryLink(linkedDoc, { asset: OTHER, network: 'solana-devnet', agentWallet: PAY_TO });
    assert.equal(link.linked, false);
    assert.deepEqual(link.problems.map((p) => p.split(':')[0]), ['ADL side']);
  });
  it('names the ADL side when the ADL names no asset at all', () => {
    const link = checkAgentRegistryLink(buildProviderAdl(input), { asset: ASSET, network: 'solana-devnet', agentWallet: PAY_TO });
    assert.equal(link.linked, false);
    assert.match(link.problems[0], /^ADL side/);
  });
  it('refuses a record on the other network', () => {
    const link = checkAgentRegistryLink(linkedDoc, { asset: ASSET, network: 'solana-mainnet-beta', agentWallet: PAY_TO });
    assert.equal(link.linked, false);
    assert.ok(link.problems.some((p) => p.startsWith('network:')));
    assert.ok(link.problems.some((p) => p.startsWith('ADL side')), 'a devnet entry does not count on mainnet');
  });
});

describe('RAP-8004-MAP-S3: no file for an ADL that is not Level 3 or not live', () => {
  it('refuses a dry-run ADL', () => {
    const result = buildAgentRegistrationFile(buildProviderAdl({ ...input, mode: 'dry-run' }), options);
    assert.equal(result.ok, false);
    assert.ok(!result.ok && result.problems.some((p) => /not live/.test(p)));
  });
  it('refuses an ADL that fails Level 3', () => {
    const doc = buildProviderAdl(input);
    delete (doc.extensions as Record<string, unknown>).receipts;
    const result = buildAgentRegistrationFile(doc, options);
    assert.equal(result.ok, false);
  });
  it('refuses an ADL with no https endpoint, and non-https URLs', () => {
    const noEndpoint = buildAgentRegistrationFile(buildProviderAdl({ ...input, endpointUrl: undefined }), options);
    assert.ok(!noEndpoint.ok && noEndpoint.problems.some((p) => /https endpoint/.test(p)));
    const http = buildAgentRegistrationFile(buildProviderAdl(input), { ...options, adlUrl: 'http://example.com/adl.yaml' });
    assert.ok(!http.ok && http.problems.includes('adlUrl must be an https URL'));
  });
});

describe('withAdlAgentRegistration', () => {
  it('does not change its input and does not add the same entry twice', () => {
    const doc = buildProviderAdl(input);
    const before = JSON.stringify(doc);
    const once = withAdlAgentRegistration(doc, 'solana-devnet', ASSET);
    const twice = withAdlAgentRegistration(once, 'solana-devnet', ASSET);
    assert.equal(JSON.stringify(doc), before);
    assert.equal(adlAgentRegistrations(twice).length, 1);
    const both = withAdlAgentRegistration(twice, 'solana-mainnet-beta', ASSET);
    assert.equal(adlAgentRegistrations(both).length, 2);
  });
  it('keeps the ADL at Level 3', () => {
    const result = buildAgentRegistrationFile(withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', ASSET), options);
    assert.ok(result.ok);
  });
  it('refuses an asset that is not a Solana address', () => {
    assert.throws(() => withAdlAgentRegistration(buildProviderAdl(input), 'solana-devnet', 'not-an-address'));
  });
});
