create or replace function public.correct_and_recheck_packet_field(p_case uuid,p_doc uuid,p_key text,p_value text,p_previous jsonb,p_actor uuid,p_snapshot jsonb,p_checks jsonb)
returns void language plpgsql security invoker set search_path=public,pg_temp as $$
begin
  perform 1 from public.packet_cases where id=p_case for update;
  perform 1 from public.packet_documents where case_id=p_case order by id for update;
  if (select jsonb_object_agg(id::text,extracted_fields) from public.packet_documents where case_id=p_case) is distinct from p_snapshot then
    raise exception 'Another document changed. Reload before editing.' using errcode='40001';
  end if;
  perform public.correct_packet_document_field(p_case,p_doc,p_key,p_value,p_previous,p_actor);
  delete from public.packet_mismatches m where case_id=p_case and field_name=p_key
    and not exists(select 1 from jsonb_array_elements(p_checks) x where x->>'id'=m.client_mismatch_id and x->'values'=m.values_json);
  insert into public.packet_mismatches(case_id,client_mismatch_id,field_name,values_json,analysis,fix_plan)
    select p_case,x->>'id',p_key,x->'values',x->>'analysis',x->>'fixPlan' from jsonb_array_elements(p_checks) x
    where not exists(select 1 from public.packet_mismatches m where m.case_id=p_case and m.client_mismatch_id=x->>'id');
  update public.packet_cases set mismatch_count=(select count(*) from public.packet_mismatches where case_id=p_case) where id=p_case;
end;$$;
revoke all on function public.correct_and_recheck_packet_field(uuid,uuid,text,text,jsonb,uuid,jsonb,jsonb) from public,anon,authenticated;
grant execute on function public.correct_and_recheck_packet_field(uuid,uuid,text,text,jsonb,uuid,jsonb,jsonb) to service_role;
