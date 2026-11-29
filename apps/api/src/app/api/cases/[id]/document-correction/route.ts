import { createHash } from "node:crypto";
import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { requireResourceAccess } from "@/lib/access/resources";
import { AccessError } from "@/lib/access/server";
import { FIELD_DEFINITIONS } from "@/lib/document-schema";

import { verifyGroupedCaseDocuments } from "@/services/verification";
import { invoiceIdentityEvidence, readStoredLineItems } from "@/lib/line-items";
import type { CaseDoc } from "@/types/pipeline";

export const OPTIONS = optionsWithCors;
export async function PATCH(request: Request, ctx: {params: Promise<{id:string}>}) {
  try {
    const {id} = await ctx.params;
    const {db, access} = await requireResourceAccess(request, "case", id, "purchases.prepare");
    const raw = await request.text();
    if (raw.length > 8192) throw new AccessError("Request too large.",413);
    const {documentId, key, value, version} = JSON.parse(raw);
    if (!FIELD_DEFINITIONS.some(f => f.key === key) || typeof value !== "string" || value.length > 2048 ||
        typeof documentId !== "string" || typeof version !== "string") throw new AccessError("Invalid field correction.",400);
    const records = await db.from("packet_documents").select("id,client_document_id,document_type,title,page_count,source_file_name,source_hint,extracted_fields,markdown").eq("case_id",id).order("created_at");
    const rows = records.data ?? [];
    const selected = rows.find(row=>row.id===documentId);
    if (records.error || !selected) throw new AccessError("Document unavailable.",404);
    const previous = selected.extracted_fields;
    if (createHash("sha256").update(JSON.stringify(previous)).digest("hex") !== version) throw new AccessError("Document changed. Reload before correcting it.",409);
    const documents: CaseDoc[] = rows.map(row => ({
      id:row.client_document_id || row.id,type:row.document_type as CaseDoc["type"],title:row.title,pages:row.page_count,
      sourceHint:row.source_hint,sourceFileName:row.source_file_name,md:row.markdown,
      fields:row.id===documentId ? {...previous,[key]:value.trim(),__manualCorrections:{...previous.__manualCorrections,[key]:true}} : row.extracted_fields,
      lineItems:readStoredLineItems(row.extracted_fields)
    }));
    const evidence=documents.map(doc=>({type:doc.type,fields:doc.fields,markdown:doc.md}));
    const checks=verifyGroupedCaseDocuments(documents.map((doc,i)=>({...doc,fields:{...doc.fields,...invoiceIdentityEvidence(evidence[i],evidence)}}))).mismatches.filter(check=>check.field===key);
    const result = await db.rpc("correct_and_recheck_packet_field",{p_case:id,p_doc:documentId,p_key:key,p_value:value.trim(),p_previous:previous,p_actor:access.member.user_id,
      p_snapshot:Object.fromEntries(rows.map(row=>[row.id,row.extracted_fields])),p_checks:checks});
    if (result.error) throw new AccessError(result.error.code === "55000" || result.error.code === "40001" ? result.error.message : "Could not save the correction.",409);
    return jsonWithCors(request,{saved:true});
  } catch(e) {return jsonWithCors(request,{error:e instanceof AccessError?e.message:"Could not save correction."},{status:e instanceof AccessError?e.status:400});}
}
