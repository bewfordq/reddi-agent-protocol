#!/usr/bin/env node
// Check of the live developer app, run hourly by .github/workflows/marketing-uptime.yml
// next to the marketing check. Read only: public pages, one read-only RPC method
// through the app's own proxy and the Budget watcher's health report. No secrets, nothing signed or written.
//
// APP_ORIGIN (default https://app.agent-protocol.reddi.tech) and APP_EXPECTED_NETWORK
// (devnet or mainnet, default devnet) can be overridden. When the app switches to
// mainnet, change APP_EXPECTED_NETWORK in the workflow in the same pull request.
//
// A mainnet app sends the devnet sandbox pages to the devnet app (proxy.ts, #1203), so on
// mainnet /sandbox must answer 307 to DEVNET_APP_ORIGIN (default
// https://devnet.agent-protocol.reddi.tech), and that app gets the same page and RPC checks
// on devnet.
const trim = (value) => value.replace(/\/$/, '');
const origin = trim(process.env.APP_ORIGIN ?? 'https://app.agent-protocol.reddi.tech');
const network = process.env.APP_EXPECTED_NETWORK ?? 'devnet';
const devnetOrigin = trim(process.env.DEVNET_APP_ORIGIN ?? 'https://devnet.agent-protocol.reddi.tech');
const GENESIS = {
  mainnet: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d',
  devnet: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG',
};
const problems = [];
if (!(network in GENESIS)) {
  console.error(`FAIL APP_EXPECTED_NETWORK must be devnet or mainnet, not ${network}`);
  process.exit(1);
}

const get = async (path, init = {}, base = origin) => {
  const label = base === origin ? path : `${base}${path}`;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(base + path, { redirect: 'manual', signal: AbortSignal.timeout(20_000), ...init, headers: { 'user-agent': 'rap-app-live-check', ...(init.headers ?? {}) } });
    } catch (error) {
      if (attempt === 3) { problems.push(`${label}: no answer (${error instanceof Error ? error.name : 'error'})`); return null; }
      await new Promise((r) => setTimeout(r, 5_000 * attempt));
    }
  }
};

const checkPage = async (path, base = origin) => {
  const res = await get(path, {}, base);
  if (res && res.status !== 200) problems.push(`${base === origin ? path : base + path}: status ${res.status}`);
};

// The proxy only answers the app's own origin, so the check sends it, as the app's pages do.
const checkRpc = async (base, expected) => {
  const label = base === origin ? '/api/rpc' : `${base}/api/rpc`;
  const rpc = await get('/api/rpc', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: base },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }),
  }, base);
  if (!rpc) return;
  const body = await rpc.json().catch(() => ({}));
  if (rpc.status !== 200) problems.push(`${label}: status ${rpc.status}${body?.error?.data?.code ? ` (${body.error.data.code})` : ''}`);
  else if (body.result !== GENESIS[expected]) problems.push(`${label}: genesis ${body.result ?? 'missing'} is not ${expected}`);
};

await checkPage('/');
if (network === 'mainnet') {
  const res = await get('/sandbox');
  const location = res?.headers.get('location') ?? '';
  if (res && (res.status !== 307 || location !== `${devnetOrigin}/sandbox`)) {
    problems.push(`/sandbox: status ${res.status}${location ? ` to ${location}` : ''}, expected 307 to ${devnetOrigin}/sandbox`);
  }
  await checkPage('/sandbox', devnetOrigin);
  await checkRpc(devnetOrigin, 'devnet');
} else {
  await checkPage('/sandbox');
}
await checkRpc(origin, network);

// A caller from another origin must still be refused.
const foreign = await get('/api/rpc', {
  method: 'POST',
  headers: { 'content-type': 'application/json', origin: 'https://example.com' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getGenesisHash' }),
});
if (foreign && foreign.status !== 403) problems.push(`/api/rpc from another origin: status ${foreign.status}, expected 403`);

// The Budget watcher must have finished a complete pass lately (the route's own limit is
// 15 minutes). The answer says only how old that pass is.
const watch = await get('/api/cron/budget-watch/health');
if (watch) {
  const body = await watch.json().catch(() => ({}));
  if (watch.status !== 200 || body.ok !== true) {
    const age = typeof body.lastCompletePassAgeSeconds === 'number' ? `last complete pass ${body.lastCompletePassAgeSeconds} s ago` : (body.error ?? 'no complete pass recorded');
    problems.push(`/api/cron/budget-watch/health: status ${watch.status} (${age})`);
  }
}

if (problems.length) { for (const p of problems) console.error(`FAIL app ${p}`); process.exit(1); }
console.log(`app live ok: ${origin}, RPC proxy on ${network}${network === 'mainnet' ? `, sandbox on ${devnetOrigin} (devnet)` : ''}, Budget watcher current`);
