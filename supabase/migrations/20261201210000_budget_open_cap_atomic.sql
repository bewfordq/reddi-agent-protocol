-- Post-launch (#1303 item 6, rtwin1 audit): the open-Budget caps counted and
-- the record stored in one step.
--
-- The app checks how many Budgets are open or opening (`openBudgetRoom`,
-- lib/budget/open-limits.ts) and then stores the new record in a separate
-- request, so starts at the same moment could pass the same last slot and
-- overshoot BUDGET_MAX_OPEN_RELAY or BUDGET_MAX_OPEN_PER_PAYER by a few.
-- budget_spender_create counts and inserts under one lock per network, so
-- the caps hold exactly. Per-Budget ceilings are on chain and unchanged.
--
-- Answers: 'ok', 'budgets_full' (the network cap), 'payer_budgets_full' (the
-- payer's cap) or 'budget_taken' (a record already names that Budget, id or
-- spender). A refused start stores nothing.

create or replace function public.budget_spender_create(p_row jsonb, p_max_total integer, p_max_payer integer) returns text
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_network text := p_row->>'network';
  v_payer text := p_row->>'payer';
begin
  if p_row is null or jsonb_typeof(p_row) <> 'object' or v_network is null or v_payer is null then
    raise exception 'a Budget record row is a JSON object that names its network and payer';
  end if;
  if p_max_total is null or p_max_total < 1 or p_max_payer is null or p_max_payer < 1 then
    return 'budgets_full';
  end if;
  -- One start at a time per network: the counts below see every record stored before this one.
  perform pg_advisory_xact_lock(hashtext('budget_spender_create:public:' || v_network));
  if (select count(*) from public.budget_spenders where network = v_network and status in ('pending', 'open')) >= p_max_total then
    return 'budgets_full';
  end if;
  if (select count(*) from public.budget_spenders where network = v_network and payer = v_payer and status in ('pending', 'open')) >= p_max_payer then
    return 'payer_budgets_full';
  end if;
  begin
    insert into public.budget_spenders (id, spender, spender_key, payer, budget, network, status, record, version, updated_at)
    select r.id, r.spender, r.spender_key, r.payer, r.budget, r.network, r.status, r.record, r.version, coalesce(r.updated_at, now())
    from jsonb_populate_record(null::public.budget_spenders, p_row) r;
  exception when unique_violation then
    return 'budget_taken';
  end;
  return 'ok';
end;
$$;

revoke all on function public.budget_spender_create(jsonb, integer, integer) from public, anon, authenticated;
grant execute on function public.budget_spender_create(jsonb, integer, integer) to service_role;

create or replace function budget_mainnet.budget_spender_create(p_row jsonb, p_max_total integer, p_max_payer integer) returns text
language plpgsql
security invoker
set search_path = budget_mainnet, pg_temp
as $$
declare
  v_network text := p_row->>'network';
  v_payer text := p_row->>'payer';
begin
  if p_row is null or jsonb_typeof(p_row) <> 'object' or v_network is null or v_payer is null then
    raise exception 'a Budget record row is a JSON object that names its network and payer';
  end if;
  if p_max_total is null or p_max_total < 1 or p_max_payer is null or p_max_payer < 1 then
    return 'budgets_full';
  end if;
  perform pg_advisory_xact_lock(hashtext('budget_spender_create:budget_mainnet:' || v_network));
  if (select count(*) from budget_mainnet.budget_spenders where network = v_network and status in ('pending', 'open')) >= p_max_total then
    return 'budgets_full';
  end if;
  if (select count(*) from budget_mainnet.budget_spenders where network = v_network and payer = v_payer and status in ('pending', 'open')) >= p_max_payer then
    return 'payer_budgets_full';
  end if;
  begin
    insert into budget_mainnet.budget_spenders (id, spender, spender_key, payer, budget, network, status, record, version, updated_at)
    select r.id, r.spender, r.spender_key, r.payer, r.budget, r.network, r.status, r.record, r.version, coalesce(r.updated_at, now())
    from jsonb_populate_record(null::budget_mainnet.budget_spenders, p_row) r;
  exception when unique_violation then
    return 'budget_taken';
  end;
  return 'ok';
end;
$$;

-- Only the mainnet app stores records; the signer, watcher and judge do not.
revoke all on function budget_mainnet.budget_spender_create(jsonb, integer, integer) from public, anon, authenticated, service_role;
grant execute on function budget_mainnet.budget_spender_create(jsonb, integer, integer) to budget_mainnet_app;
