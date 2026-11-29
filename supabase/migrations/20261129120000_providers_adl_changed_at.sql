-- When a listing's terms last changed, and what the server last saw of the
-- provider's own live ADL document.
--
-- updated_at moves on every write to a row, the health sweep's included, so it
-- cannot say when a provider last changed its price. adl_changed_at moves only
-- when the ADL document, the prices, the price mint or the declared models
-- change. The Budget judge uses it: a price counts against a provider only if
-- it stood, unchanged, since before the Budget opened.
--
-- adl_live_check is the health sweep's comparison of the provider's own
-- /.well-known/adl.yaml with the document stored here. Like health_status it
-- is written by the server only.
alter table public.providers
  add column if not exists adl_changed_at timestamptz not null default now(),
  add column if not exists adl_live_check text check (adl_live_check in ('match', 'differs', 'unreadable')),
  add column if not exists adl_live_checked_at timestamptz;

create or replace function public.providers_stamp_adl_change()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if new.adl is distinct from old.adl
    or new.price_per_call_base_units is distinct from old.price_per_call_base_units
    or new.price_input_per_million_base_units is distinct from old.price_input_per_million_base_units
    or new.price_output_per_million_base_units is distinct from old.price_output_per_million_base_units
    or new.price_mint is distinct from old.price_mint
    or new.declared_models is distinct from old.declared_models
  then
    new.adl_changed_at := now();
  else
    -- Only the trigger moves it: a caller cannot set it back.
    new.adl_changed_at := old.adl_changed_at;
  end if;
  return new;
end;
$$;
revoke execute on function public.providers_stamp_adl_change() from public, anon, authenticated;

drop trigger if exists providers_stamp_adl_change on public.providers;
create trigger providers_stamp_adl_change before update on public.providers
  for each row execute function public.providers_stamp_adl_change();

-- Public like the rest of a listed provider's row; clients read by named columns.
grant select (adl_changed_at, adl_live_check, adl_live_checked_at) on public.providers to anon, authenticated;
