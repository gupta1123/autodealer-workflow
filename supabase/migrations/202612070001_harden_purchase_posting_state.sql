-- Harden purchase voucher completion, edit guards, and command claim serialization:
-- 1. Pre-Tally rejections (verifiedAbsent=true, voucherCreated=false) land in 'failed'
--    instead of locking the case in 'verification_required'.
-- 2. access_guard_purchase_edit prevents status/command_id regression on locked rows even
--    when (review_patch, connection_id) is unchanged.
-- 3. access_claim_next_command locks tally_connections row FOR UPDATE to strictly serialize
--    "one purchase write at a time" across concurrent /next polls.
begin;

create or replace function public.access_complete_purchase_command(
  p_command uuid,
  p_connection uuid,
  p_token_hash text,
  p_result jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  a public.access_command_authority;
  cmd record;
  c record;
  p record;
  org text;
  digest text;
  verified boolean;
  created boolean;
  already boolean;
  verified_absent_flag boolean;
  verification_only boolean;
  unlocked_absent boolean;
  pre_tally_failed boolean;
  next_posting_status text;
  next_authority_state text;
begin
  if jsonb_typeof(p_result) is distinct from 'object' or pg_column_size(p_result) > 32768
    or jsonb_typeof(p_result->'verified') is distinct from 'boolean'
    or jsonb_typeof(p_result->'voucherCreated') is distinct from 'boolean'
    or jsonb_typeof(p_result->'alreadyInTally') is distinct from 'boolean'
    or jsonb_typeof(p_result->'compactResult') is distinct from 'object' then
    raise exception 'Invalid purchase completion' using errcode = '22023';
  end if;

  digest := encode(sha256(convert_to(p_result::text, 'UTF8')), 'hex');
  verified := (p_result->>'verified')::boolean;
  created := (p_result->>'voucherCreated')::boolean;
  already := (p_result->>'alreadyInTally')::boolean;
  verified_absent_flag := coalesce((p_result->>'verifiedAbsent')::boolean, false);

  select organization_id into org from public.access_command_authority where command_id = p_command;
  if org is null then raise exception 'Issued command authority required' using errcode = '42501'; end if;
  perform 1 from public.access_organizations where id = org for update;
  select * into a from public.access_command_authority where command_id = p_command for update;
  select * into cmd from public.tally_bridge_commands where id = p_command and connection_id = p_connection for update;
  if not found or cmd.command_type <> 'create_purchase_voucher' or a.case_id is null or a.permission <> 'purchases.post'
    or cmd.organization_id is distinct from org then
    raise exception 'Purchase authority does not match command' using errcode = '42501';
  end if;

  select * into c from public.tally_connections where id = p_connection for share;
  if not found or c.revoked_at is not null or c.bridge_token_hash is distinct from p_token_hash
    or cmd.owner_user_id is distinct from c.owner_user_id or cmd.installation_id is distinct from c.installation_id
    or cmd.session_generation is distinct from c.session_generation then
    raise exception 'Result pairing is no longer valid' using errcode = '42501';
  end if;

  if a.result_digest is not null then
    if a.result_digest <> digest then
      raise exception 'Conflicting completion; verify the existing voucher' using errcode = '40001';
    end if;
    return to_jsonb(cmd);
  end if;

  if a.state not in ('issued', 'uncertain') or cmd.status not in ('claimed', 'failed') then
    raise exception 'Command was not issued or is already terminal' using errcode = '55000';
  end if;

  select * into p from public.purchase_invoice_tally_postings
    where command_id = p_command and case_id = a.case_id and connection_id = p_connection for update;
  if not found then raise exception 'The issued purchase record is missing' using errcode = '55000'; end if;
  if exists(select 1 from public.purchase_invoice_tally_postings where command_id = p_command and id <> p.id) then
    raise exception 'Ambiguous issued posting' using errcode = '55000';
  end if;

  perform 1 from public.access_purchase_workflows
    where case_id = a.case_id and command_id = p_command
      and approved_revision = a.approved_revision and financial_revision = a.approved_revision
      and state = 'posting'
    for update;
  if not found then raise exception 'The issued approved revision is inconsistent' using errcode = '40001'; end if;

  verification_only := coalesce((cmd.payload->>'verificationOnly')::boolean, false);
  unlocked_absent := verification_only and p_result->>'verificationStatus' = 'missing' and not created;
  pre_tally_failed := not verification_only and not verified and verified_absent_flag and not created and coalesce((p_result->>'uncertainWrite')::boolean, false) = false;

  next_posting_status := case
    when verified then 'created'
    when unlocked_absent then 'ready_for_approval'
    when pre_tally_failed then 'failed'
    else 'verification_required'
  end;
  next_authority_state := case
    when verified then 'completed'
    when unlocked_absent or pre_tally_failed then 'failed'
    else 'uncertain'
  end;

  update public.purchase_invoice_tally_postings set
    status = next_posting_status,
    command_id = case when unlocked_absent or pre_tally_failed then null else command_id end,
    tally_voucher_number = case when unlocked_absent or pre_tally_failed then null else nullif(p_result->>'voucherNumber', '') end,
    tally_master_id = case when unlocked_absent or pre_tally_failed then null else nullif(p_result->>'masterId', '') end,
    tally_guid = case when unlocked_absent or pre_tally_failed then null else nullif(p_result->>'guid', '') end,
    tally_created_at = case
      when unlocked_absent or pre_tally_failed then null
      when created and not already then now()
      else tally_created_at
    end,
    verified_at = case when verified then now() else null end,
    verification_status = nullif(p_result->>'verificationStatus', ''),
    last_error = case
      when verified or unlocked_absent then null
      else left(p_result->>'error', 2000)
    end
  where id = p.id;

  if unlocked_absent or pre_tally_failed then
    update public.access_purchase_workflows set
      state = 'draft',
      command_id = null,
      updated_at = now()
    where case_id = a.case_id and command_id = p_command;
  end if;

  update public.tally_bridge_commands set
    status = case when verified or unlocked_absent then 'succeeded' else 'failed' end,
    result = p_result->'compactResult',
    error = case when verified or unlocked_absent then null else left(p_result->>'error', 2000) end,
    completed_at = now()
  where id = p_command
  returning * into cmd;

  update public.access_command_authority set
    result_digest = digest,
    state = next_authority_state,
    completed_at = now()
  where command_id = p_command;

  update public.tally_connections set last_heartbeat_at = now(), updated_at = now() where id = p_connection;
  insert into public.access_audit(organization_id, actor_id, action, target_id, revision, details)
  values(
    org,
    a.initiating_user_id,
    'purchase.result',
    a.case_id::text,
    a.approved_revision,
    jsonb_build_object('commandId', p_command, 'verified', verified, 'status', next_posting_status, 'resultDigest', digest)
  );
  return to_jsonb(cmd);
end $$;

create or replace function public.access_guard_purchase_edit()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  cid uuid;
  org text;
  w public.access_purchase_workflows;
  old_json jsonb;
  new_json jsonb;
begin
  if tg_op <> 'INSERT' then old_json := to_jsonb(old); end if;
  if tg_op <> 'DELETE' then new_json := to_jsonb(new); end if;
  if tg_op = 'UPDATE' and new_json->>'case_id' is distinct from old_json->>'case_id' then
    raise exception 'A financial record cannot be moved between cases' using errcode = '22023';
  end if;
  cid := coalesce((new_json->>'case_id')::uuid, (old_json->>'case_id')::uuid);
  if tg_table_name = 'packet_documents' and tg_op = 'UPDATE' and
    (new_json->'extracted_fields', new_json->'document_type') is not distinct from (old_json->'extracted_fields', old_json->'document_type') then
    return new;
  end if;
  if tg_table_name = 'purchase_invoice_tally_postings' and tg_op = 'UPDATE' then
    -- Never allow a stale draft PATCH to regress a locked posting's status or wipe command_id
    -- even when review_patch and connection_id are unchanged.
    if (old_json->>'status') in ('queued', 'creating', 'created', 'sending', 'verification_required')
      and (new_json->>'status') in ('draft', 'correction_required', 'ready_for_approval')
      and (new_json->>'command_id') is null
      and (old_json->>'command_id') is not null
      and current_setting('app.purchase_completion_unlock', true) is distinct from 'on' then
      -- Legitimate unlocks happen via access_complete_purchase_command (verifiedAbsent / missing).
      if (new_json->>'revision')::integer is distinct from (old_json->>'revision')::integer then
        raise exception 'The Tally posting is in progress or already issued; verify it before editing' using errcode = '55000';
      end if;
    end if;
    if (new_json->'review_patch', new_json->'connection_id') is not distinct from (old_json->'review_patch', old_json->'connection_id') then
      return new;
    end if;
  end if;
  select organization_id into org from public.access_resource_scopes where resource_type = 'case' and resource_id = cid;
  if org is not null then
    perform 1 from public.access_organizations where id = org for update;
    perform 1 from public.access_resource_scopes where resource_type = 'case' and resource_id = cid for update;
    select * into w from public.access_purchase_workflows where case_id = cid for update;
    if (select purchase_approval_required from public.access_organizations where id = org) then
      if w.state is not null and w.state <> 'draft' then
        raise exception 'Return submitted work before editing financial details' using errcode = '55000';
      end if;
    else
      if w.state in ('posting', 'posted') or exists(
        select 1 from public.purchase_invoice_tally_postings
        where case_id = cid and status in ('queued', 'creating', 'created', 'sending', 'verification_required')
      ) then
        raise exception 'The Tally posting is in progress or already issued; verify it before editing' using errcode = '55000';
      end if;
      if w.state in ('awaiting_approval', 'approved') then
        update public.access_purchase_workflows
          set state = 'draft', approved_by = null, approved_revision = null, approved_at = null,
              submitted_by = null, submitted_at = null, direct_post = true
          where case_id = cid;
      end if;
    end if;
    update public.access_resource_scopes set source_revision = source_revision + 1 where resource_type = 'case' and resource_id = cid;
    update public.access_purchase_workflows set revision = revision + 1, financial_revision = financial_revision + 1, financial_digest = repeat('0', 64), updated_at = now() where case_id = cid;
  end if;
  if tg_op = 'DELETE' then return old; end if;
  return new;
end $$;

create or replace function public.access_claim_next_command(
  p_connection uuid,
  p_installation text,
  p_generation bigint,
  p_bridge_version text
) returns jsonb
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  cmd record;
  claimed record;
  n integer := 0;
begin
  -- Serialize claims per connection so two concurrent /next polls cannot both claim a purchase write.
  perform 1 from public.tally_connections
    where id = p_connection and installation_id = p_installation and session_generation = p_generation and revoked_at is null
    for update;
  if not found then
    raise exception 'Pairing session changed' using errcode = '42501';
  end if;

  update public.tally_bridge_commands b
    set status = 'failed', completed_at = now(), error = 'Response missing; verify the existing voucher before retrying.'
  where b.connection_id = p_connection and b.status = 'claimed'
    and b.claimed_at < now() - case when b.command_type = 'create_purchase_voucher' then interval '5 minutes' else interval '2 minutes' end
    and exists(select 1 from public.access_command_authority a where a.command_id = b.id and a.state in ('issued', 'uncertain'));

  update public.purchase_invoice_tally_postings p
    set status = 'verification_required',
        verification_status = 'result_delivery_interrupted',
        last_error = 'Tally response missing. Verify the existing voucher before retrying.'
  where p.status in ('queued', 'creating', 'approved')
    and exists(
      select 1 from public.access_command_authority a
      join public.tally_bridge_commands b on b.id = a.command_id
      where a.command_id = p.command_id and b.connection_id = p_connection and a.state = 'uncertain'
    );

  for cmd in
    select b.* from public.tally_bridge_commands b
    where b.connection_id = p_connection and b.status = 'queued'
      and b.installation_id = p_installation and b.session_generation = p_generation and b.available_at <= now()
      and not (
        b.command_type = 'create_purchase_voucher' and exists(
          select 1 from public.tally_bridge_commands r
          where r.connection_id = p_connection and r.command_type = 'create_purchase_voucher'
            and r.status = 'claimed' and r.claimed_at >= now() - interval '5 minutes'
        )
      )
    order by b.priority desc, b.created_at, b.id
    limit 25
    for update skip locked
  loop
    begin
      if not exists(select 1 from public.access_command_authority where command_id = cmd.id) then
        raise exception 'Command has no initiating-user authority' using errcode = '42501';
      end if;
      if cmd.deadline_at is not null and cmd.deadline_at < now() then
        raise exception 'Command expired' using errcode = '55000';
      end if;
      update public.tally_bridge_commands
        set status = 'claimed', claimed_at = now(), attempts = attempts + 1, bridge_version = p_bridge_version
      where id = cmd.id and status = 'queued'
      returning * into claimed;
      if found then return to_jsonb(claimed); end if;
    exception when insufficient_privilege or object_not_in_prerequisite_state or serialization_failure then
      update public.tally_bridge_commands
        set status = 'canceled', completed_at = now(), error = 'Access, approval, session or deadline changed. Submit a new authorized request.'
      where id = cmd.id and status = 'queued';
      update public.access_command_authority set state = 'cancelled', completed_at = now()
      where command_id = cmd.id and state = 'queued';
      update public.purchase_invoice_tally_postings
        set status = 'ready_for_approval', command_id = null, last_error = 'Queued request cancelled because access or approval changed.'
      where command_id = cmd.id and status in ('approved', 'queued');
      n := n + 1;
    end;
  end loop;
  return null;
end $$;

revoke all on function public.access_complete_purchase_command(uuid, uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.access_complete_purchase_command(uuid, uuid, text, jsonb) to service_role;
revoke all on function public.access_claim_next_command(uuid, text, bigint, text) from public, anon, authenticated;
grant execute on function public.access_claim_next_command(uuid, text, bigint, text) to service_role;

commit;
