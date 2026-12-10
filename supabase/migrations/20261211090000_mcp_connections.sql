-- The chat-app connector's connections on devnet (#1378, lib/mcp-connector/store.ts).
--
-- One row per chat app connected to one Budget key. A row holds SHA-256
-- hashes of the connector's tokens, never the tokens, and the Budget key's
-- agent secret only sealed under a token (AES-256-GCM, key from the token and
-- the server's MCP_WRAP_SECRET): this table alone opens nothing.
--
-- Only the service role (the devnet app) reads or writes it: RLS on, no
-- policies, no grants to anon or authenticated.

create table public.mcp_connections (
  id text primary key check (id ~ '^[0-9a-f]{32}$'),
  network text not null check (network = 'solana-devnet'),
  spender_id text not null references public.budget_spenders (id) on delete cascade,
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
create index mcp_connections_spender_idx on public.mcp_connections (spender_id) where status <> 'revoked';
create index mcp_connections_previous_refresh_idx on public.mcp_connections (previous_refresh_hash) where previous_refresh_hash is not null;

alter table public.mcp_connections enable row level security;
revoke all on public.mcp_connections from public, anon, authenticated;
