import { accessFailureResponse } from "@/lib/access/failures";
import { withTeamAccess } from "@/lib/access/route-boundary";
import { jsonWithCors, optionsWithCors } from "@/lib/api/cors";
import { requireRequestUser } from "@/lib/api/request-auth";
import {
  compactPurchasePostingReview,
  normalizePurchasePostingDate,
  type PurchasePostingReview,
} from "@/lib/tally/purchase-posting";
import {
  handleApproveAndQueue,
  handleMatchPurchaseMasters,
  handleMatchSupplierLedger,
  handlePrepareLiveContext,
  handleVerifyExisting,
} from "@/lib/tally/purchase-posting/route-actions";
import {
  getSourceFile,
  handlePurchaseRouteError,
  hydrateLockedReviewFromCommand,
  isPostingLocked,
  loadContext,
  normalizeCompanyName,
  prepareContext,
  prepareLoadedContext,
  purchaseMappingProposals,
  recycledCaseResponse,
  responseBody,
  serializeError,
  sourceReference,
  type LoadedContext,
  type PostingRow,
} from "@/lib/tally/purchase-posting/route-context";

// Kept inline alongside PATCHHandler so ledger-edit unit tests can exercise both directly.
function asSavedReview(value: unknown): Partial<PurchasePostingReview> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const input = value as Record<string, unknown>;
  const output: Record<string, unknown> = {};
  const strKeys = [
    "selectedInvoiceDocumentId", "invoiceNumber", "invoiceDate", "voucherDate", "supplierName", "supplierGstin",
    "buyerName", "buyerGstin", "vehicleNumber", "invoiceTotal", "gstRate", "supplierLedgerName",
    "cgstLedgerName", "sgstLedgerName", "igstLedgerName", "freightAmount", "freightGstRate", "freightLedgerName",
    "tds194qLedgerName", "tds194qRate", "tds194qBasisAmount", "tds194qRounding", "transportTdsLedgerName", "transportTdsRate",
    "cgstTdsLedgerName", "sgstTdsLedgerName", "igstTdsLedgerName", "gstTdsRate", "tdsLedgerName", "tdsRate",
    "tcsLedgerName", "tcsAmount", "roundOffLedgerName", "roundOffAmount", "narration",
  ] as const;
  for (const key of strKeys) {
    if (typeof input[key] === "string") {
      const clean = input[key].trim().slice(0, key === "narration" ? 2000 : 300);
      output[key] = key === "invoiceDate" || key === "voucherDate" ? normalizePurchasePostingDate(clean) : clean;
    }
  }
  for (const key of ["applyTds194q", "applyTransportTds", "applyGstTds", "tcsReceivable", "sourceReferenceApproved"] as const) {
    if (typeof input[key] === "boolean") output[key] = input[key];
  }
  if (input.ewayBill && typeof input.ewayBill === "object" && !Array.isArray(input.ewayBill)) {
    const eway = input.ewayBill as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    if (typeof eway.record === "boolean") clean.record = eway.record;
    for (const key of [
      "number", "date", "fromAddress", "fromName", "fromGstin", "fromRegisteredState", "toName", "toGstin",
      "toRegisteredState", "transporterId", "transportDocumentDate", "subType", "toAddress", "transporterName",
      "transportDocumentNumber", "fromPlace", "fromPincode", "fromState", "toPlace", "toPincode", "toState",
      "transportMode", "vehicleNumber", "distanceKm",
    ] as const) {
      if (typeof eway[key] === "string") {
        const val = eway[key].trim().slice(0, key.endsWith("Address") ? 300 : 80);
        clean[key] = key === "date" || key === "transportDocumentDate" ? normalizePurchasePostingDate(val) : val;
      }
    }
    output.ewayBill = clean;
  }
  if (Array.isArray(input.lines)) {
    const lineKeys = ["lineId", "description", "hsn", "quantity", "unit", "rate", "taxableAmount", "taxRate", "stockItemName", "purchaseLedgerName", "godownName", "batchName"] as const;
    output.lines = input.lines.slice(0, 100).flatMap((cand) => {
      if (!cand || typeof cand !== "object" || Array.isArray(cand)) return [];
      const rec = cand as Record<string, unknown>;
      if (typeof rec.lineId !== "string" || !rec.lineId.trim()) return [];
      const line: Record<string, string> = {};
      for (const k of lineKeys) if (typeof rec[k] === "string") line[k] = rec[k].trim().slice(0, k === "description" ? 500 : 300);
      return [line];
    });
  }
  return output as Partial<PurchasePostingReview>;
}

export function OPTIONS(request: Request) {
  return optionsWithCors(request);
}

async function GETHandler(request: Request, contextParam: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRequestUser(request);
    if (!user) return jsonWithCors(request, { error: "Unauthorized" }, { status: 401 });
    const { id } = await contextParam.params;
    const sp = new URL(request.url).searchParams;
    const context = await loadContext(request, id, user.id, sp.get("connectionId"), sp.get("companyName"), undefined, { loadMappings: false });
    const { prepared } = await prepareContext(context, user.id, asSavedReview(context.posting?.review_patch), { checkDuplicate: false });
    const hydratedReview = await hydrateLockedReviewFromCommand(context, prepared.review);
    return jsonWithCors(request, responseBody(context, hydratedReview === prepared.review ? prepared : { ...prepared, review: hydratedReview }));
  } catch (error) {
    return handlePurchaseRouteError(request, "GET", error);
  }
}

async function PATCHHandler(request: Request, contextParam: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRequestUser(request);
    if (!user) return jsonWithCors(request, { error: "Unauthorized" }, { status: 401 });
    const { id } = await contextParam.params;
    const recycled = await recycledCaseResponse(request, id);
    if (recycled) return recycled;
    const body = await request.json().catch(() => ({}));
    const requestedReview = asSavedReview(body.review);
    const reqConn = typeof body.connectionId === "string" && body.connectionId.trim() ? body.connectionId.trim() : null;
    const reqComp = typeof body.companyName === "string" && body.companyName.trim() ? body.companyName.trim() : null;
    if (!requestedReview) return jsonWithCors(request, { error: "A Tally posting review is required." }, { status: 400 });

    const context = await loadContext(request, id, user.id, reqConn, reqComp, body.liveMasters);
    if (context.posting && isPostingLocked(context.posting.status)) return jsonWithCors(request, { error: "This approved or posted revision is locked." }, { status: 409 });
    if (!context.connection) return jsonWithCors(request, { error: "Select the exact Tally company before saving this review." }, { status: 409 });
    if (body.expectedRevision !== undefined && body.expectedRevision !== (context.posting?.revision ?? 0)) {
      return jsonWithCors(request, { error: "The saved voucher changed. Reopen it before editing." }, { status: 409 });
    }

    const ledgerEdit = body.ledgerEdit === true;
    let reviewToPrepare = requestedReview;
    if (ledgerEdit) {
      if (!context.posting || body.expectedRevision !== context.posting.revision || reqConn !== context.posting.connection_id ||
          reqComp !== context.selectedCompanyName || (context.posting.review_patch.postingCompanyId ?? null) !== context.postingCompanyId) {
        return jsonWithCors(request, { error: "Reopen the voucher in the selected company." }, { status: 409 });
      }
      if (Object.keys(requestedReview).some((k) => k !== "lines" && !k.endsWith("LedgerName")) ||
          requestedReview.lines?.some((l) => Object.keys(l).some((k) => k !== "lineId" && k !== "purchaseLedgerName"))) {
        return jsonWithCors(request, { error: "Invalid ledger edit." }, { status: 400 });
      }
      const saved = asSavedReview(context.posting.review_patch) ?? {};
      const lines = new Map(saved.lines?.map((l) => [l.lineId, l]));
      for (const l of requestedReview.lines ?? []) lines.set(l.lineId, { ...lines.get(l.lineId), ...l });
      reviewToPrepare = { ...saved, ...requestedReview, lines: Array.from(lines.values()) };
    }

    const [defaultsResult, preliminaryResult] = await Promise.all([
      ledgerEdit ? null : prepareContext(context, user.id, undefined, { checkDuplicate: false }),
      prepareContext(context, user.id, reviewToPrepare),
    ]);
    const validated = preliminaryResult.prepared.review;
    if (ledgerEdit && (!validated || Object.entries(requestedReview).some(([k, v]) => k !== "lines" && validated[k as keyof PurchasePostingReview] !== v) ||
        requestedReview.lines?.some((l) => !validated?.lines.some((cur) => cur.lineId === l.lineId && cur.purchaseLedgerName === l.purchaseLedgerName)))) {
      return jsonWithCors(request, { error: "The selected ledger or invoice line is unavailable. Refresh the voucher." }, { status: 409 });
    }

    const mappingReview = ledgerEdit && validated ? {
      ...requestedReview, supplierGstin: validated.supplierGstin, supplierName: validated.supplierName,
      gstRate: validated.gstRate, tcsReceivable: validated.tcsReceivable,
      lines: requestedReview.lines?.map((l) => { const s = validated.lines.find((c) => c.lineId === l.lineId)!; return { ...l, hsn: s.hsn, description: s.description }; }),
    } : requestedReview;
    const mappingProposals = purchaseMappingProposals(context, mappingReview, preliminaryResult.prepared).filter((p) => !context.mappings.some((e) =>
      e.status === "active" && e.mapping_type === p.mapping_type && e.source_key === p.source_key && e.target_master_key === p.target_master_key && e.target_master_name === p.target_master_name
    ));
    const proposalKeys = new Set(mappingProposals.map((m) => `${m.mapping_type}:${normalizeCompanyName(m.source_key)}`));
    const effectiveContext: LoadedContext = {
      ...context,
      mappings: [...mappingProposals, ...context.mappings.filter((m) => !proposalKeys.has(`${m.mapping_type}:${normalizeCompanyName(m.source_key)}`))],
    };
    const prepared = mappingProposals.length > 0 ? prepareLoadedContext(effectiveContext, reviewToPrepare, preliminaryResult.duplicateExists) : preliminaryResult.prepared;
    if (!prepared.source || !prepared.review) {
      return jsonWithCors(request, responseBody(context, prepared, { includeMasterOptions: body.compactResponse !== true }), { status: 409 });
    }

    const isTeamMode = typeof process !== "undefined" && process.env.TEAM_ACCESS_ENFORCEMENT === "true";
    const row = {
      case_id: id, invoice_document_id: prepared.source.documentId, owner_user_id: context.posting?.owner_user_id ?? user.id,
      connection_id: context.connection?.id ?? null, master_sync_run_id: null, command_id: null,
      status: prepared.suggestedStatus, revision: context.posting ? context.posting.revision + 1 : 1,
      duplicate_key: preliminaryResult.duplicate, idempotency_key: null,
      review_patch: {
        ...(ledgerEdit ? reviewToPrepare : compactPurchasePostingReview(defaultsResult?.prepared.review ?? null, prepared.review)),
        selectedInvoiceDocumentId: prepared.source.documentId,
        ...(prepared.review.voucherDate ? { voucherDate: prepared.review.voucherDate } : {}),
        ...(context.postingCompanyId ? { postingCompanyId: context.postingCompanyId } : {}),
      },
      approved_payload_hash: null, approved_at: null, queued_at: null, verification_status: null, last_error: null,
    };
    const result = await (context.posting
      ? (() => {
          let q = context.supabase.from("purchase_invoice_tally_postings").update(row).eq("id", context.posting.id).eq("revision", context.posting.revision).eq("status", context.posting.status);
          if (!isTeamMode) q = q.eq("owner_user_id", user.id);
          return q.select("*").maybeSingle();
        })()
      : context.supabase.from("purchase_invoice_tally_postings").insert(row).select("*").single());
    if (result.error?.code === "23505" || (!result.error && !result.data)) {
      return jsonWithCors(request, { error: "Another save changed this voucher. Reopen it before editing." }, { status: 409 });
    }
    if (result.error) throw result.error;

    if (mappingProposals.length > 0 && (ledgerEdit || prepared.blockers.length === 0)) {
      const { error: mappingError } = await context.supabase.from("tally_mapping_settings").upsert(
        mappingProposals.map((m) => ({
          connection_id: context.connection!.id, owner_user_id: user.id, company_name: context.selectedCompanyName ?? "Unknown company",
          mapping_type: m.mapping_type, source_key: m.source_key, source_label: m.source_label,
          target_master_type: m.target_master_type, target_master_key: m.target_master_key, target_master_name: m.target_master_name,
          status: "active", notes: "Confirmed from Purchase posting review.",
        })),
        { onConflict: "connection_id,company_name,mapping_type,source_key" }
      );
      if (mappingError) throw mappingError;
    }

    const posting = result.data as PostingRow;
    const saved = asSavedReview(posting.review_patch);
    const selectedFile = getSourceFile(context.documents, context.files, saved?.selectedInvoiceDocumentId);
    const refreshed = { ...effectiveContext, posting, sourceFileId: selectedFile?.id ?? null, sourceDocumentReference: sourceReference(id, selectedFile) };
    const refreshedPrepared = ledgerEdit ? prepared : prepareLoadedContext(refreshed, saved, preliminaryResult.duplicateExists);
    return jsonWithCors(request, { ...responseBody(refreshed, refreshedPrepared, { includeMasterOptions: body.compactResponse !== true }), supportsLedgerEdits: true, liveMatchingComplete: Boolean(body.liveMasters) });
  } catch (error) {
    const denied = accessFailureResponse(request, error);
    if (denied) return denied;
    const msg = serializeError(error);
    if (msg === "CASE_NOT_FOUND") return jsonWithCors(request, { error: "Case not found." }, { status: 404 });
    if (msg === "TALLY_CONNECTION_NOT_FOUND") return jsonWithCors(request, { error: "The selected Tally connection is unavailable." }, { status: 409 });
    if (/purchase_invoice_tally_postings|company_gstin|company_name.*tally_masters|schema cache|does not exist/i.test(msg)) {
      return jsonWithCors(request, { error: "Purchase posting schema is not installed. Run supabase/migrations/202607270001_purchase_invoice_tally_posting.sql.", migrationRequired: true }, { status: 409 });
    }
    return jsonWithCors(request, { error: msg }, { status: 500 });
  }
}

async function POSTHandler(request: Request, contextParam: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRequestUser(request);
    if (!user) return jsonWithCors(request, { error: "Unauthorized" }, { status: 401 });
    const { id } = await contextParam.params;
    const recycled = await recycledCaseResponse(request, id);
    if (recycled) return recycled;
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    if (body.action === "verify_existing") return await handleVerifyExisting(request, id, user.id, body);
    if (body.action === "prepare_live_context") return await handlePrepareLiveContext(request, id, user.id, body);
    if (body.action === "match_purchase_masters") return await handleMatchPurchaseMasters(request, id, user.id, body);
    if (body.action === "match_supplier_ledger") return await handleMatchSupplierLedger(request, id, user.id, body);
    if (body.action === "approve_and_queue") return await handleApproveAndQueue(request, id, user.id, body);
    return jsonWithCors(request, { error: "Unsupported Tally posting action." }, { status: 400 });
  } catch (error) {
    return handlePurchaseRouteError(request, "POST", error);
  }
}

export const GET = withTeamAccess(GETHandler);
export const PATCH = withTeamAccess(PATCHHandler);
export const POST = withTeamAccess(POSTHandler);
