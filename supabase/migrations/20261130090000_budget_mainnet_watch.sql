-- The mainnet Budget watcher's own role and pass time, and a narrower mainnet
-- app role on the controls row (security round at 934d6d0: S5-934-01 / S6-01 /
-- S7-A-02, and S5-934-02).
--
-- 1. The mainnet watcher project (`apps/budget-watch`, #1208) had no way into
--    schema `budget_mainnet`: it held the service role key, which has no
--    rights there, and its "last complete pass" row lived in `public`, where
--    the service role (every devnet project) could mark it. Now:
--    - a fourth role without a login, `budget_mainnet_watch`, for the mainnet
--      watcher's own Vercel project. It reads the records; changes only a
--      record's status, body, version and time (never its key or addresses);
--      adds alert rows; queues and takes operator alerts; and marks its own
--      pass. It cannot read or write the use log or the hold log, cannot
--      pause or unpause, and cannot add or delete a record;
--    - `budget_mainnet.budget_watch_passes`, one row, which only that role
--      marks;
--    - `public.budget_watch_passes` keeps the devnet row only, so nothing
--      holding the service role key can make a mainnet watcher look alive.
-- 2. The mainnet app role could silence the signer's operator alerts: it could
--    push the ceiling-alert times forward, or empty or take the queue of
--    undelivered operator alerts. Now it may update only the columns it uses
--    on the controls row (`paused`, `reason`, `at`, `watched_at`) and cannot
--    take the queue. It can still add an alert to the queue, through a
--    function that only appends.

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'budget_mainnet_watch') then
    create role budget_mainnet_watch nologin noinherit;
  end if;
end
$$;
grant budget_mainnet_watch to authenticator;
grant usage on schema budget_mainnet to budget_mainnet_watch;

-- The watcher's own "last complete pass" time for mainnet.
create table budget_mainnet.budget_watch_passes (
  network text primary key check (network = 'solana-mainnet-beta'),
  watched_at timestamptz
);
insert into budget_mainnet.budget_watch_passes (network) values ('solana-mainnet-beta');
alter table budget_mainnet.budget_watch_passes enable row level security;
create policy mainnet_watch on budget_mainnet.budget_watch_passes for all to budget_mainnet_watch using (true) with check (true);
revoke all on budget_mainnet.budget_watch_passes from public, anon, authenticated, service_role;
grant select on budget_mainnet.budget_watch_passes to budget_mainnet_watch;
grant update (watched_at) on budget_mainnet.budget_watch_passes to budget_mainnet_watch;

-- The devnet table keeps devnet's row only.
delete from public.budget_watch_passes where network = 'solana-mainnet-beta';
alter table public.budget_watch_passes drop constraint budget_watch_passes_network_check;
alter table public.budget_watch_passes add constraint budget_watch_passes_network_check check (network = 'solana-devnet');

-- What the watcher reads and writes (lib/budget/watch.ts).
create policy mainnet_watch on budget_mainnet.budget_spenders for select to budget_mainnet_watch using (true);
create policy mainnet_watch_update on budget_mainnet.budget_spenders for update to budget_mainnet_watch using (true) with check (true);
create policy mainnet_watch on budget_mainnet.budget_alerts for insert to budget_mainnet_watch with check (true);
create policy mainnet_watch on budget_mainnet.budget_controls for select to budget_mainnet_watch using (true);
create policy mainnet_watch_update on budget_mainnet.budget_controls for update to budget_mainnet_watch using (true) with check (true);

grant select on budget_mainnet.budget_spenders to budget_mainnet_watch;
grant update (status, record, version, updated_at) on budget_mainnet.budget_spenders to budget_mainnet_watch;
grant insert on budget_mainnet.budget_alerts to budget_mainnet_watch;
-- The operator queue only: not the pause, its reason, or the ceiling-alert times.
grant select (id, operator_pending) on budget_mainnet.budget_controls to budget_mainnet_watch;
grant update (operator_pending) on budget_mainnet.budget_controls to budget_mainnet_watch;
grant execute on function budget_mainnet.budget_operator_alert_queue(jsonb) to budget_mainnet_watch;
grant execute on function budget_mainnet.budget_operator_alert_take() to budget_mainnet_watch;

-- The mainnet app: only its own columns of the controls row, and no taking of the queue.
revoke update on budget_mainnet.budget_controls from budget_mainnet_app;
grant update (paused, reason, at, watched_at) on budget_mainnet.budget_controls to budget_mainnet_app;
revoke execute on function budget_mainnet.budget_operator_alert_take() from budget_mainnet_app;

-- Adding to the queue now runs with the function owner's rights, so the app
-- (which can no longer write `operator_pending` itself) can still keep an
-- alert it could not deliver. The body is the one in
-- 20261126150000_budget_mainnet_custody.sql: it appends, drops a repeat, and
-- keeps the newest 50. A caller cannot shorten or empty the queue with it
-- short of adding 50 new alerts, each of which is then sent to the operator.
create or replace function budget_mainnet.budget_operator_alert_queue(p_alert jsonb) returns boolean
language plpgsql
security definer
set search_path = budget_mainnet, pg_temp
as $$
declare
  v_pending jsonb;
begin
  if p_alert is null or jsonb_typeof(p_alert) <> 'object' then
    raise exception 'an alert is a JSON object';
  end if;
  if pg_column_size(p_alert) > 16384 then
    raise exception 'an alert is at most 16 kB';
  end if;
  select operator_pending into v_pending from budget_mainnet.budget_controls where id = 1 for update;
  if not found then
    return false;
  end if;
  if exists (
    select 1 from jsonb_array_elements(v_pending) e
    where e->>'kind' is not distinct from p_alert->>'kind'
      and e->>'subject' is not distinct from p_alert->>'subject'
      and coalesce(e->>'spenderId', '') = coalesce(p_alert->>'spenderId', '')
  ) then
    return true;
  end if;
  update budget_mainnet.budget_controls
    set operator_pending = (
      select coalesce(jsonb_agg(e order by n), '[]'::jsonb)
      from (
        select e, n from jsonb_array_elements(operator_pending || jsonb_build_array(p_alert)) with ordinality as x(e, n)
        order by n desc limit 50
      ) kept
    )
    where id = 1;
  return found;
end;
$$;
revoke all on function budget_mainnet.budget_operator_alert_queue(jsonb) from public, anon, authenticated, service_role;
grant execute on function budget_mainnet.budget_operator_alert_queue(jsonb) to budget_mainnet_signer, budget_mainnet_app, budget_mainnet_watch;
