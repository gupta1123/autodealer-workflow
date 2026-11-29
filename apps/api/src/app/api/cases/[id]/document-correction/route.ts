import { createHash } from "node:crypto";
import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { requireResourceAccess } from "@/lib/access/resources";
import { AccessError } from "@/lib/access/server";
import { FIELD_DEFINITIONS } from "@/lib/document-schema";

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
    const record = await db.from("packet_documents").select("extracted_fields").eq("case_id",id).eq("id",documentId).maybeSingle();
    if (record.error || !record.data) throw new AccessError("Document unavailable.",404);
    const previous = record.data.extracted_fields;
    if (createHash("sha256").update(JSON.stringify(previous)).digest("hex") !== version) throw new AccessError("Document changed. Reload before correcting it.",409);
    const result = await db.rpc("correct_packet_document_field",{p_case:id,p_doc:documentId,p_key:key,p_value:value.trim(),p_previous:previous,p_actor:access.member.user_id});
    if (result.error) throw new AccessError(result.error.code === "55000" || result.error.code === "40001" ? result.error.message : "Could not save the correction.",409);
    return jsonWithCors(request,{saved:true});
  } catch(e) {return jsonWithCors(request,{error:e instanceof AccessError?e.message:"Could not save correction."},{status:e instanceof AccessError?e.status:400});}
}
