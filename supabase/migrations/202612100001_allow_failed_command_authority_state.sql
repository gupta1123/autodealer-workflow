-- Allow 'failed' in access_command_authority.state so access_complete_purchase_command
-- can record pre-Tally failures and absent-verification unlocks without hitting a
-- 23514 check constraint violation (which previously left commands stuck in 'claimed'
-- for the 5-minute claim window and trapped results in the connector's outbox).
begin;

alter table public.access_command_authority
  drop constraint if exists access_command_authority_state_check;

alter table public.access_command_authority
  add constraint access_command_authority_state_check
  check (state in ('queued', 'issued', 'completed', 'cancelled', 'uncertain', 'failed'));

commit;
