import { createHash } from "node:crypto";
import { purchaseFinancialDigest } from "@/lib/access/purchase-digest";
import { requireResourceAccess } from "@/lib/access/resources";
import { jsonWithCors } from "@/lib/api/cors";
import { purchaseDocumentCompanyKeys, readPurchaseDocumentFolder } from "@/lib/purchase-document-folder";
import { wakeTallyConnector } from "@/lib/tally/command-wake";
import { suggestPurchaseLineMasters, suggestSupplierLedger } from "@/lib/tally/purchase-master-matching";
import { dedupeLedgerMasters, type PurchasePostingReview } from "@/lib/tally/purchase-posting";
import {
  getSourceFile,
  hasCompleteMasterSnapshot,
  idempotencyKey,
  isMasterSnapshotFresh,
  isPostingLocked,
  loadContext,
  parseSavedReview,
  prepareContext,
  recordValue,
  responseBody,
  serializeError,
  type LoadedContext,
} from "./route-context";

const OVERRIDABLE_BLOCKER_CODES = new Set([
  "COMPANY_IDENTITY_REQUIRED", "COMPANY_GSTIN_INVALID", "BUYER_GSTIN_REQUIRED", "SUPPLIER_GSTIN_REQUIRED",
  "BUYER_COMPANY_GSTIN_MISMATCH", "SUPPLIER_LEDGER_GSTIN_MISMATCH", "HSN_MAPPING_REQUIRED",
  "STOCK_ITEM_HSN_MISMATCH", "STOCK_ITEM_UNIT_MISMATCH", "SOURCE_DOCUMENT_REQUIRED", "TALLY_MASTERS_STALE",
]);

const optStr = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);

async function matchLinesForContext(context: LoadedContext, supplierGstin: unknown, buyerGstin: unknown, lines: Array<Partial<PurchasePostingReview["lines"][number]>>) {
  const supplierStateCode = String(supplierGstin ?? "").match(/^\d{2}/)?.[0] ?? null;
  const buyerStateCode = String(context.liveCompanyProfile?.gstin ?? buyerGstin ?? "").match(/^\d{2}/)?.[0] ?? null;
  return suggestPurchaseLineMasters({
    lines: lines.map((l) => ({
      lineId: l.lineId ?? "",
      description: l.description ?? "",
      hsn: l.hsn ?? "",
      unit: l.unit ?? "",
      supplierStateCode,
      buyerStateCode,
      needsStockItem: !l.stockItemName?.trim(),
      needsPurchaseLedger: !l.purchaseLedgerName?.trim(),
    })),
    stockItems: context.masters.filter((m) => m.master_type === "stock_item"),
    ledgers: dedupeLedgerMasters(context.masters),
  });
}

export async function handleVerifyExisting(request: Request, id: string, userId: string, body: Record<string, unknown>) {
  const reqConn = typeof body.connectionId === "string" ? body.connectionId : null;
  const reqComp = typeof body.companyName === "string" ? body.companyName : null;
  const initial = await loadContext(request, id, userId, reqConn, reqComp, undefined, { permission: "purchases.post" });
  const context = initial.posting?.connection_id
    ? await loadContext(request, id, userId, initial.posting.connection_id, reqComp, undefined, { permission: "purchases.post" })
    : initial;
  if (!context.posting || context.posting.status !== "verification_required" || !context.posting.command_id) {
    return jsonWithCors(request, { error: "This Purchase voucher is not awaiting verification." }, { status: 409 });
  }
  if (!context.connection || context.connection.id !== context.posting.connection_id) {
    return jsonWithCors(request, { error: "Reconnect the same Tally company before verifying this voucher." }, { status: 409 });
  }
  if (!context.connectionStatus?.agentCapabilities?.includes("purchase-strict-readback-v1")) {
    return jsonWithCors(request, { error: "Update and reconnect the Kalika Local Agent before verification." }, { status: 409 });
  }
  const requestedAt = new Date().toISOString();
  const team = process.env.TEAM_ACCESS_ENFORCEMENT === "true" ? await requireResourceAccess(request, "case", id, "purchases.post") : null;
  const queued = team
    ? await context.supabase.rpc("access_enqueue_purchase_verification", { p_actor: userId, p_org: team.access.organizationId, p_case: id, p_connection: context.connection.id, p_requested_at: requestedAt })
    : await context.supabase.rpc("queue_purchase_invoice_tally_verification", { p_posting_id: context.posting.id, p_owner_user_id: userId, p_connection_id: context.connection.id, p_previous_command_id: context.posting.command_id, p_requested_at: requestedAt });
  if (queued.error) throw queued.error;
  const commandId = String(queued.data);
  await Promise.all([
    context.supabase.from("tally_connection_events").insert({
      connection_id: context.connection.id, owner_user_id: context.connection.owner_user_id,
      event_type: "command_queued", message: "Read-only Purchase voucher verification queued.",
      payload: { commandType: "create_purchase_voucher", verificationOnly: true, commandId, caseId: id },
    }),
    wakeTallyConnector(context.connection.id),
  ]);
  const { prepared } = await prepareContext(context, userId, parseSavedReview(context.posting.review_patch), { checkDuplicate: false });
  return jsonWithCors(request, responseBody({
    ...context,
    posting: { ...context.posting, command_id: commandId, status: "queued", queued_at: requestedAt, last_error: null, updated_at: requestedAt },
  }, prepared, { includeMasterOptions: false }));
}

export async function handlePrepareLiveContext(request: Request, id: string, userId: string, body: Record<string, unknown>) {
  const context = await loadContext(request, id, userId, typeof body.connectionId === "string" ? body.connectionId : null, typeof body.companyName === "string" ? body.companyName : null, body.liveMasters);
  if (!context.connection || !hasCompleteMasterSnapshot(context) || (body.allowStalePreview !== true && !isMasterSnapshotFresh(context))) {
    return jsonWithCors(request, { error: "The live Tally master read is incomplete or stale." }, { status: 409 });
  }
  const first = await prepareContext(context, userId, parseSavedReview(context.posting?.review_patch), { checkDuplicate: true });
  const draft = first.prepared.review;
  if (!draft) return jsonWithCors(request, responseBody(context, first.prepared, { includeMasterOptions: body.compactResponse !== true }));

  const supplierLedgerMatch = suggestSupplierLedger({ supplierName: draft.supplierName, supplierGstin: draft.supplierGstin, ledgers: dedupeLedgerMasters(context.masters) });
  const lineMasterMatches = await matchLinesForContext(context, draft.supplierGstin, draft.buyerGstin, draft.lines);
  const byLine = new Map(lineMasterMatches.map((m) => [m.lineId, m]));
  const matchedReview: PurchasePostingReview = {
    ...draft,
    supplierLedgerName: draft.supplierLedgerName || (supplierLedgerMatch.matchType === "direct_match" ? supplierLedgerMatch.ledgerName ?? "" : ""),
    lines: draft.lines.map((line) => {
      const m = byLine.get(line.lineId);
      return {
        ...line,
        stockItemName: line.stockItemName || (m?.stockItem.matchType === "direct_match" ? m.stockItem.masterName ?? "" : ""),
        purchaseLedgerName: line.purchaseLedgerName || (m?.purchaseLedger.matchType === "direct_match" ? m.purchaseLedger.masterName ?? "" : ""),
      };
    }),
  };
  const final = await prepareContext(context, userId, matchedReview, { checkDuplicate: true });
  return jsonWithCors(request, {
    ...responseBody(context, final.prepared, { includeMasterOptions: body.compactResponse !== true }),
    supplierLedgerMatch, lineMasterMatches, liveMatchingComplete: true,
  });
}

export async function handleMatchPurchaseMasters(request: Request, id: string, userId: string, body: Record<string, unknown>) {
  const context = await loadContext(request, id, userId, typeof body.connectionId === "string" ? body.connectionId : null, typeof body.companyName === "string" ? body.companyName : null, body.liveMasters);
  if (!context.connection || !hasCompleteMasterSnapshot(context) || !isMasterSnapshotFresh(context)) {
    return jsonWithCors(request, { error: "Refresh the live Tally company data before matching invoice items." }, { status: 409 });
  }
  const review = parseSavedReview(body.review);
  const unresolved = (Array.isArray(review?.lines) ? review.lines.slice(0, 50) : []).filter((l) => !l.stockItemName?.trim() || !l.purchaseLedgerName?.trim());
  if (unresolved.length === 0) return jsonWithCors(request, { lineMasterMatches: [] });
  const lineMasterMatches = await matchLinesForContext(context, review?.supplierGstin, review?.buyerGstin, unresolved);
  return jsonWithCors(request, { lineMasterMatches });
}

export async function handleMatchSupplierLedger(request: Request, id: string, userId: string, body: Record<string, unknown>) {
  const context = await loadContext(request, id, userId, typeof body.connectionId === "string" ? body.connectionId : null, typeof body.companyName === "string" ? body.companyName : null, body.liveMasters);
  if (!context.connection || !hasCompleteMasterSnapshot(context) || !isMasterSnapshotFresh(context)) {
    return jsonWithCors(request, { error: "Refresh the selected Tally company's masters before matching the supplier." }, { status: 409 });
  }
  const supplierName = String(body.supplierName ?? "").trim().slice(0, 300);
  const supplierGstin = String(body.supplierGstin ?? "").trim().toUpperCase().slice(0, 30);
  if (!supplierName && !supplierGstin) return jsonWithCors(request, { error: "A supplier name or GSTIN is required for ledger matching." }, { status: 400 });
  return jsonWithCors(request, { supplierLedgerMatch: suggestSupplierLedger({ supplierName, supplierGstin, ledgers: dedupeLedgerMasters(context.masters) }) });
}

export async function handleApproveAndQueue(request: Request, id: string, userId: string, body: Record<string, unknown>) {
  const reqConn = optStr(body.connectionId), reqComp = optStr(body.companyName);
  const initial = await loadContext(request, id, userId, reqConn, reqComp, body.liveMasters, { permission: "purchases.post" });
  const context = initial.posting?.connection_id && isPostingLocked(initial.posting.status)
    ? await loadContext(request, id, userId, initial.posting.connection_id, reqComp, body.liveMasters, { permission: "purchases.post" })
    : initial;
  if (!context.posting) return jsonWithCors(request, { error: "Save the Tally review before approving it." }, { status: 409 });
  if (body.expectedRevision !== undefined && body.expectedRevision !== context.posting.revision) {
    return jsonWithCors(request, { error: "The reviewed voucher changed. Reopen it before approving." }, { status: 409 });
  }
  if (["queued", "creating", "created"].includes(context.posting.status)) {
    const { prepared } = await prepareContext(context, userId, parseSavedReview(context.posting.review_patch));
    return jsonWithCors(request, responseBody(context, prepared, { includeMasterOptions: body.compactResponse !== true }));
  }
  if (context.posting.status === "verification_required" || context.posting.tally_created_at) {
    return jsonWithCors(request, { error: "Tally may already contain this voucher. Verify or correct the existing voucher before creating another command." }, { status: 409 });
  }
  const { prepared, duplicate } = await prepareContext(context, userId, parseSavedReview(context.posting.review_patch));
  if (!prepared.source || !prepared.review || !prepared.tallyPayload) {
    return jsonWithCors(request, { error: "This case does not have one eligible invoice." }, { status: 409 });
  }

  const blockerKey = (b: typeof prepared.blockers[number]) => `${b.code}:${b.lineId ?? b.scope}`;
  const allowedKeys = new Set(Array.isArray(body.allowedBlockerKeys) ? body.allowedBlockerKeys.filter((k: unknown): k is string => typeof k === "string" && Boolean(k.trim())) : []);
  for (const b of prepared.blockers) if (!OVERRIDABLE_BLOCKER_CODES.has(b.code)) allowedKeys.delete(blockerKey(b));
  const allowedBlockers = prepared.blockers.filter((b) => allowedKeys.has(blockerKey(b)));
  const unallowedBlockers = prepared.blockers.filter((b) => !allowedKeys.has(blockerKey(b)));
  if (unallowedBlockers.length > 0) return jsonWithCors(request, { error: "Resolve every Tally posting blocker before approval.", blockers: unallowedBlockers }, { status: 409 });

  const ackCodes = new Set(Array.isArray(body.acknowledgedWarningCodes) ? body.acknowledgedWarningCodes.filter((c: unknown): c is string => typeof c === "string" && Boolean(c.trim())) : []);
  const ackWarnings = prepared.warnings.filter((w) => w.requiresAcknowledgement);
  const unacked = ackWarnings.filter((w) => !ackCodes.has(w.code));
  if (unacked.length > 0) return jsonWithCors(request, { error: "Acknowledge every configured validation warning before approval.", warnings: unacked }, { status: 409 });
  if (!context.connection || !duplicate) return jsonWithCors(request, { error: "An active Tally company and invoice identity are required." }, { status: 409 });
  if (Number(prepared.tallyPayload?.canonicalVersion || 0) >= 2 && !context.connectionStatus?.agentCapabilities?.includes("purchase-canonical-v2")) {
    return jsonWithCors(request, { error: "Update and reconnect the Kalika Local Agent before posting this Purchase voucher." }, { status: 409 });
  }

  const now = new Date().toISOString();
  const idem = idempotencyKey(id, context.posting.revision, duplicate);
  const sourceFile = getSourceFile(context.documents, context.files, prepared.source.documentId);
  let sourceDocument: { id: string; name: string; downloadUrl: string } | null = null;
  if (sourceFile) {
    const signed = await context.supabase.storage.from(sourceFile.storage_bucket).createSignedUrl(sourceFile.storage_path, 7 * 24 * 60 * 60);
    if (signed.error || !signed.data?.signedUrl) throw signed.error ?? new Error("Could not prepare the source invoice for Tally.");
    sourceDocument = { id: sourceFile.id, name: sourceFile.original_name, downloadUrl: signed.data.signedUrl };
  }

  const calculationDigest = createHash("sha256").update(JSON.stringify({
    version: prepared.calculation?.calculationVersion ?? 1, calculation: prepared.calculation,
    items: prepared.tallyPayload?.items, charges: prepared.tallyPayload?.charges,
    withholdings: prepared.tallyPayload?.withholdings, finalPayableAmount: prepared.tallyPayload?.finalPayableAmount,
  })).digest("hex");

  const team = process.env.TEAM_ACCESS_ENFORCEMENT === "true" ? await requireResourceAccess(request, "case", id, "purchases.post") : null;
  if (team && team.access.purchaseApprovalRequired !== false && !Number.isSafeInteger(body.workflowRevision)) {
    return jsonWithCors(request, { error: "Reload the approved purchase revision before posting." }, { status: 409 });
  }
  const sourceDocumentFolder = await readPurchaseDocumentFolder(
    team?.access.organizationId ?? userId,
    purchaseDocumentCompanyKeys(context.postingCompanyId ?? undefined, context.connection.id, context.selectedCompanyName || "", context.liveCompanyProfile?.guid)
  );
  if (sourceDocumentFolder && !context.connectionStatus?.agentCapabilities?.includes("purchase-shared-folder-v1")) {
    return jsonWithCors(request, { error: "Update and reconnect the connector to use the configured shared invoice folder." }, { status: 409 });
  }

  const frozenPayload = {
    ...prepared.tallyPayload, calculationDigest,
    catalogueIdentity: recordValue(recordValue(body.liveMasters)?.catalogueIdentity),
    postingId: context.posting.id, caseId: id, sourceFileId: sourceFile?.id ?? null, sourceDocument, sourceDocumentFolder,
    revision: context.posting.revision, idempotencyKey: idem, duplicateKey: duplicate, masterSyncRunId: null,
    purchaseMasterCommandId: context.liveMasterCommandId, approvedAt: now,
    validationAcknowledgement: ackWarnings.length > 0 ? { acknowledgedBy: userId, acknowledgedAt: now, warnings: ackWarnings.map((w) => ({ code: w.code, label: w.label, policyRule: w.policyRule ?? null })) } : null,
    validationOverrides: allowedBlockers.length > 0 ? { allowedBy: userId, allowedAt: now, blockers: allowedBlockers.map((b) => ({ code: b.code, label: b.label, scope: b.scope, lineId: b.lineId ?? null })) } : null,
  };
  const approvedPayloadHash = createHash("sha256").update(JSON.stringify(frozenPayload)).digest("hex");
  const queueArgs = {
    p_posting_id: context.posting.id, p_owner_user_id: userId, p_connection_id: context.connection.id,
    p_master_sync_run_id: null, p_duplicate_key: duplicate, p_idempotency_key: idem,
    p_approved_payload_hash: approvedPayloadHash, p_approved_at: now, p_tally_payload: frozenPayload, p_revision: context.posting.revision,
  };
  const cmdRes = team
    ? await context.supabase.rpc("access_enqueue_purchase", {
        p_actor: userId, p_org: team.access.organizationId, p_case: id,
        p_workflow_revision: body.workflowRevision ?? 0, p_source_revision: team.scope.source_revision,
        p_financial_digest: purchaseFinancialDigest(context.documents.map(({ id: dId, document_type, extracted_fields, markdown }) => ({ id: dId, document_type, extracted_fields, markdown })), context.posting.review_patch, { companyId: team.scope.company_id, connectionId: context.connection.id }),
        p_args: queueArgs,
      })
    : await context.supabase.rpc("queue_purchase_invoice_tally_posting", queueArgs);
  if (cmdRes.error) {
    if (/duplicate|unique/i.test(serializeError(cmdRes.error))) return jsonWithCors(request, { error: "This supplier invoice is already claimed by another Tally posting." }, { status: 409 });
    throw cmdRes.error;
  }

  const commandId = String(cmdRes.data);
  await Promise.all([
    context.supabase.from("tally_connection_events").insert({
      connection_id: context.connection.id, owner_user_id: userId, event_type: "command_queued",
      message: "Purchase voucher creation queued from packet review.",
      payload: {
        commandType: "create_purchase_voucher", commandId, caseId: id, postingId: context.posting.id,
        validationAcknowledgement: ackWarnings.length > 0 ? { warningCodes: ackWarnings.map((w) => w.code), policyRules: ackWarnings.map((w) => w.policyRule).filter(Boolean) } : null,
        validationOverrides: allowedBlockers.length > 0 ? { blockerKeys: allowedBlockers.map(blockerKey) } : null,
      },
    }),
    wakeTallyConnector(context.connection.id),
  ]);

  const queuedContext: LoadedContext = {
    ...context,
    posting: { ...context.posting, connection_id: context.connection.id, command_id: commandId, status: "queued", duplicate_key: duplicate, idempotency_key: idem, approved_payload_hash: approvedPayloadHash, approved_at: now, queued_at: now, last_error: null, updated_at: now },
  };
  return jsonWithCors(request, { ...responseBody(queuedContext, prepared, { includeMasterOptions: body.compactResponse !== true }), liveMatchingComplete: Boolean(body.liveMasters) });
}
