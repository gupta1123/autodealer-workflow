create or replace function public.correct_packet_document_field(p_case uuid,p_doc uuid,p_key text,p_value text,p_previous jsonb,p_actor uuid)
returns void language plpgsql security invoker set search_path=public,pg_temp as $$
declare
  p public.purchase_invoice_tally_postings%rowtype;
  review_key text;
begin
  select * into p from public.purchase_invoice_tally_postings where case_id=p_case for update;
  if p.status in ('queued','creating','created','sending','verification_required') then
    raise exception 'Verify the existing Tally posting before editing this document.' using errcode='55000';
  end if;
  update public.packet_documents set extracted_fields=extracted_fields || jsonb_build_object(p_key,p_value,
    '__manualCorrections',coalesce(extracted_fields->'__manualCorrections','{}') || jsonb_build_object(p_key,jsonb_build_object(
    'value',p_value,'original',coalesce(extracted_fields->'__manualCorrections'->p_key->'original',extracted_fields->p_key,'null'::jsonb),'actor',p_actor,'at',now())))
    where case_id=p_case and id=p_doc and extracted_fields=p_previous;
  if not found then raise exception 'Document changed. Reload before editing.' using errcode='40001';end if;
  review_key:=case p_key when 'vendorName' then 'supplierName' when 'documentDate' then 'invoiceDate' when 'totalAmount' then 'invoiceTotal' else p_key end;
  if p.invoice_document_id=p_doc or p.review_patch->>'selectedInvoiceDocumentId'=p_doc::text then
    update public.purchase_invoice_tally_postings set review_patch=review_patch-review_key,revision=revision+1
    where id=p.id and review_patch ? review_key;
  end if;
end;$$;
revoke all on function public.correct_packet_document_field(uuid,uuid,text,text,jsonb,uuid) from public,anon,authenticated;
grant execute on function public.correct_packet_document_field(uuid,uuid,text,text,jsonb,uuid) to service_role;
