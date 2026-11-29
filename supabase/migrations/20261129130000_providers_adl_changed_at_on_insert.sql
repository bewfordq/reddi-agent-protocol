-- adl_changed_at is the server's stamp on insert too (security round
-- S5-934-03). 20261129120000 stamped it on update only, so a new row could be
-- written with an adl_changed_at in the past, and the Budget judge would then
-- take its price as one that stood before a Budget opened. Now the trigger
-- also runs before insert and sets the stamp to now(), whatever was sent.
create or replace function public.providers_stamp_adl_change()
returns trigger
language plpgsql
security invoker
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    new.adl_changed_at := now();
  elsif new.adl is distinct from old.adl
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
create trigger providers_stamp_adl_change before insert or update on public.providers
  for each row execute function public.providers_stamp_adl_change();
