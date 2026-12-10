-- The chat-app connector's connections on mainnet (#1378): the same table as
-- public.mcp_connections (20261211090000_mcp_connections.sql) in the mainnet
-- schema. Only the mainnet app's role uses it; the service role, the signer
-- and the watcher have no access. The connector is off on mainnet until the
-- owner sets MCP_CONNECTOR=open on the mainnet app.

create table budget_mainnet.mcp_connections (
  id text primary key check (id ~ '^[0-9a-f]{32}$'),
  network text not null check (network = 'solana-mainnet-beta'),
  spender_id text not null references budget_mainnet.budget_spenders (id) on delete cascade,
  status text not null check (status in ('pending', 'active', 'revoked')),
  code_hash text unique check (code_hash ~ '^[0-9a-f]{64}$'),
  access_hash text unique check (access_hash ~ '^[0-9a-f]{64}$'),
  refresh_hash text unique check (refresh_hash ~ '^[0-9a-f]{64}$'),
  previous_refresh_hash text check (previous_refresh_hash ~ '^[0-9a-f]{64}$'),
  record jsonb not null,
  version integer not null check (version >= 1),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index mcp_connections_spender_idx on budget_mainnet.mcp_connections (spender_id) where status <> 'revoked';
create index mcp_connections_previous_refresh_idx on budget_mainnet.mcp_connections (previous_refresh_hash) where previous_refresh_hash is not null;

alter table budget_mainnet.mcp_connections enable row level security;
create policy mainnet_app on budget_mainnet.mcp_connections for all to budget_mainnet_app using (true) with check (true);
revoke all on budget_mainnet.mcp_connections from public, anon, authenticated, service_role, budget_mainnet_signer, budget_mainnet_judge, budget_mainnet_watch;
grant select, insert, update on budget_mainnet.mcp_connections to budget_mainnet_app;
