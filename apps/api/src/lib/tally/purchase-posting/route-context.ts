import { createHash } from "node:crypto";
import { accessFailureResponse } from "@/lib/access/failures";
import { listAccessPredicate } from "@/lib/access/list-scope";
import { requireResourceAccess } from "@/lib/access/resources";
import { AccessError } from "@/lib/access/server";
import { jsonWithCors } from "@/lib/api/cors";
import {
  getPurchaseAccountingSettingsOrDefaults,
  type PurchaseAccountingSettings,
} from "@/lib/purchase-accounting-settings";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { OVERRIDABLE_BLOCKER_CODES } from "@/lib/tally/purchase-posting/types";
import { readCompanyMappings } from "@/lib/tally/company-mappings";
import {
  serializeTallyConnectionStatus,
  TALLY_CONNECTION_SELECT,
  type TallyConnectionRow,
} from "@/lib/tally/connections";
import {
  dedupeLedgerMasters,
  getCanonicalInvoiceDocuments,
  getPurchaseInvoiceCandidates,
  normalizePurchaseDuplicatePart,
  normalizePurchasePostingDate,
  preparePurchasePosting,
  selectPurchaseInvoice,
  type PurchasePostingDocumentInput,
  type PurchasePostingMappingInput,
  type PurchasePostingMasterInput,
  type PurchasePostingReview,
} from "@/lib/tally/purchase-posting";

export type PostingRow = {
  id: string;
  case_id: string;
  invoice_document_id: string | null;
  owner_user_id: string;
  connection_id: string | null;
  master_sync_run_id: string | null;
  command_id: string | null;
  status: string;
  revision: number;
  duplicate_key: string | null;
  idempotency_key: string | null;
  review_patch: Record<string, unknown>;
  approved_payload_hash: string | null;
  approved_at: string | null;
  queued_at: string | null;
  tally_voucher_number: string | null;
  tally_master_id: string | null;
  tally_guid: string | null;
  tally_created_at: string | null;
  verified_at: string | null;
  verification_status: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

export type LoadedContext = {
  supabase: ReturnType<typeof createSupabaseAdminClient>;
  caseRow: { id: string; status: string; owner_user_id: string };
  documents: PurchasePostingDocumentInput[];
  files: Array<{ id: string; original_name: string; storage_bucket: string; storage_path: string }>;
  connections: TallyConnectionRow[];
  connection: TallyConnectionRow | null;
  connectionStatus: ReturnType<typeof serializeTallyConnectionStatus> | null;
  liveCompanies: Array<{ companyName: string; isActive: boolean }>;
  selectedCompanyName: string | null;
  postingCompanyId: string | null;
  masters: PurchasePostingMasterInput[];
  liveMasterCommandId: string | null;
  liveMasterFetchedAt: string | null;
  liveMasterValidatedAt: string | null;
  liveMasterValidation: Record<string, unknown> | null;
  liveMasterTotals: Record<string, unknown>;
  masterSource: "live_purchase" | "synced_fallback" | null;
  liveCompanyProfile: { name: string | null; guid: string | null; gstin: string | null; stateCode: string | null } | null;
  mappings: PurchasePostingMappingInput[];
  posting: PostingRow | null;
  sourceFileId: string | null;
  sourceDocumentReference: string | null;
  purchaseAccountingSettings: PurchaseAccountingSettings;
};

export type PurchaseMappingProposal = PurchasePostingMappingInput & {
  source_label: string;
  target_master_type: string;
  target_master_key: string;
};

const MASTER_SNAPSHOT_MAX_AGE_MS = 15 * 60 * 1000;

export const isPostingLocked = (status: string | null | undefined) =>
  ["approved", "queued", "creating", "created", "verification_required"].includes(status ?? "");

export const normalizeCompanyName = (value: unknown) =>
  String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");

export const recordValue = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const textValue = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

const numberValue = (value: unknown) => {
  const n = typeof value === "number" ? value : Number(String(value ?? "").replace(/%/g, ""));
  return Number.isFinite(n) ? n : null;
};

export function isMasterSnapshotFresh(context: Pick<LoadedContext, "liveMasterValidatedAt">) {
  if (!context.liveMasterValidatedAt) return false;
  const ts = new Date(context.liveMasterValidatedAt).getTime();
  return Number.isFinite(ts) && Date.now() - ts <= MASTER_SNAPSHOT_MAX_AGE_MS;
}

export function hasCompleteMasterSnapshot(
  context: Pick<LoadedContext, "liveMasterFetchedAt" | "liveMasterValidatedAt" | "liveMasterValidation" | "liveMasterTotals" | "liveCompanyProfile" | "masters">
) {
  if (!context.liveMasterFetchedAt || !context.liveMasterValidatedAt) return false;
  const totals = context.liveMasterTotals ?? {};
  const val = context.liveMasterValidation ?? {};
  const completeTypes = Array.isArray(val.completeTypes) ? val.completeTypes.map(String) : [];
  const proofGuid = typeof val.companyGuid === "string" ? val.companyGuid.trim() : "";
  const profileGuid = context.liveCompanyProfile?.guid?.trim() ?? "";
  return (
    Number(val.version || 0) >= 1 &&
    ["incremental_alter_id", "full_live_read"].includes(String(val.mode || "")) &&
    Boolean(proofGuid && profileGuid && proofGuid === profileGuid && typeof val.financialYear === "string" && val.financialYear.trim()) &&
    ["ledger", "group", "stock_item", "unit"].every((t) => Object.prototype.hasOwnProperty.call(totals, t) && completeTypes.includes(t)) &&
    /^[a-f0-9]{64}$/i.test(typeof val.catalogueDigest === "string" ? val.catalogueDigest : "") &&
    context.masters.some((m) => m.master_type === "ledger")
  );
}

export function serializeError(error: unknown) {
  if (error instanceof Error) return error.message;
  if (!error || typeof error !== "object") return String(error ?? "Unknown error");
  const r = error as Record<string, unknown>;
  return [r.message, r.details, r.hint, r.error].filter((v): v is string => typeof v === "string" && v.trim().length > 0).join(" ") || JSON.stringify(error);
}

export function handlePurchaseRouteError(request: Request, method: string, error: unknown) {
  const denied = accessFailureResponse(request, error);
  if (denied) return denied;
  const msg = serializeError(error);
  if (msg === "CASE_NOT_FOUND") return jsonWithCors(request, { error: "Case not found." }, { status: 404 });
  if (msg === "TALLY_CONNECTION_NOT_FOUND") return jsonWithCors(request, { error: "The selected Tally connection is unavailable." }, { status: 409 });
  if (/purchase_invoice_tally_postings|company_gstin|company_name.*tally_masters|schema cache|does not exist/i.test(msg)) {
    return jsonWithCors(request, {
      error: "Purchase posting schema is not installed. Run supabase/migrations/202607270001_purchase_invoice_tally_posting.sql.",
      migrationRequired: true,
    }, { status: 409 });
  }
  console.error(`Error in ${method} /api/cases/[id]/tally-posting:`, error);
  return jsonWithCors(request, { error: msg }, { status: 500 });
}

export async function recycledCaseResponse(request: Request, caseId: string) {
  const { data } = await createSupabaseAdminClient().from("packet_cases").select("deleted_at").eq("id", caseId).maybeSingle();
  return data?.deleted_at
    ? jsonWithCors(request, { error: "This case is in the recycle bin. Restore it before posting to Tally." }, { status: 409 })
    : null;
}

export function parseSavedReview(value: unknown): Partial<PurchasePostingReview> | null {
  const input = recordValue(value);
  if (!input) return null;
  const out: Record<string, unknown> = {};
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
      out[key] = key === "invoiceDate" || key === "voucherDate" ? normalizePurchasePostingDate(clean) : clean;
    }
  }
  for (const key of ["applyTds194q", "applyTransportTds", "applyGstTds", "tcsReceivable", "sourceReferenceApproved"] as const) {
    if (typeof input[key] === "boolean") out[key] = input[key];
  }
  const eway = recordValue(input.ewayBill);
  if (eway) {
    const clean: Record<string, unknown> = {};
    if (typeof eway.record === "boolean") clean.record = eway.record;
    for (const key of [
      "number", "date", "fromAddress", "fromName", "fromGstin", "fromRegisteredState", "toName", "toGstin",
      "toRegisteredState", "transporterId", "transportDocumentDate", "subType", "toAddress", "transporterName",
      "transportDocumentNumber", "fromPlace", "fromPincode", "fromState", "toPlace", "toPincode", "toState",
      "transportMode", "vehicleNumber", "distanceKm",
    ] as const) {
      if (typeof eway[key] === "string") {
        const v = eway[key].trim().slice(0, key.endsWith("Address") ? 300 : 80);
        clean[key] = key === "date" || key === "transportDocumentDate" ? normalizePurchasePostingDate(v) : v;
      }
    }
    out.ewayBill = clean;
  }
  if (Array.isArray(input.lines)) {
    const lineKeys = ["lineId", "description", "hsn", "quantity", "unit", "rate", "taxableAmount", "taxRate", "stockItemName", "purchaseLedgerName", "godownName", "batchName"] as const;
    out.lines = input.lines.slice(0, 100).flatMap((cand) => {
      const rec = recordValue(cand);
      if (!rec || typeof rec.lineId !== "string" || !rec.lineId.trim()) return [];
      const line: Record<string, string> = {};
      for (const k of lineKeys) if (typeof rec[k] === "string") line[k] = rec[k].trim().slice(0, k === "description" ? 500 : 300);
      return [line];
    });
  }
  return out as Partial<PurchasePostingReview>;
}

const normFile = (v: string | null | undefined) => String(v ?? "").toLowerCase().replace(/[^a-z0-9.]+/g, "");

export function getSourceFile(documents: PurchasePostingDocumentInput[], files: LoadedContext["files"], selectedInvoiceDocumentId?: string | null) {
  const canonical = getCanonicalInvoiceDocuments(documents);
  const invoice = canonical.find((c) => selectedInvoiceDocumentId && c.id === selectedInvoiceDocumentId) ?? canonical[0];
  if (!invoice) return null;
  const srcName = normFile(invoice.source_file_name);
  if (srcName) {
    const match = files.find((f) => normFile(f.original_name) === srcName) ??
      files.find((f) => { const n = normFile(f.original_name); return srcName.includes(n) || n.includes(srcName); });
    if (match) return match;
  }
  return files.length === 1 ? files[0] : null;
}

export function sourceReference(caseId: string, sourceFile: { id: string } | null) {
  const base = String(process.env.WEB_BASE_URL || process.env.NEXT_PUBLIC_WEB_BASE_URL || "http://localhost:3000").replace(/\/$/, "");
  return sourceFile ? `${base}/cases/${caseId}?sourceFileId=${encodeURIComponent(sourceFile.id)}` : null;
}

export const duplicateKey = (companyName: string, supplierGstin: string, invoiceNumber: string) =>
  createHash("sha256").update([companyName, supplierGstin, invoiceNumber].map(normalizePurchaseDuplicatePart).join(":").replace(/:+/g, ":")).digest("hex");

export const idempotencyKey = (caseId: string, revision: number, duplicate: string) =>
  createHash("sha256").update(`purchase-voucher:${caseId}:${revision}:${duplicate}`).digest("hex");

function livePurchaseMasters(resultValue: unknown) {
  const result = recordValue(resultValue);
  const mastersValue = recordValue(result?.masters);
  if (!result || result.source !== "live_tally" || !mastersValue) return null;

  const parentMap = new Map<string, string | null>();
  for (const v of Array.isArray(mastersValue.groups) ? mastersValue.groups : []) {
    const r = recordValue(v);
    const name = textValue(r?.name);
    if (name) parentMap.set(normalizeCompanyName(name), textValue(r?.parent));
  }
  const groupPath = (p: unknown) => {
    const path: string[] = [];
    const seen = new Set<string>();
    let cur = textValue(p);
    while (cur && path.length < 20) {
      const k = normalizeCompanyName(cur);
      if (!k || seen.has(k)) break;
      seen.add(k);
      path.unshift(cur);
      cur = parentMap.get(k) ?? null;
    }
    return path.join(" > ") || null;
  };
  const convert = (values: unknown, type: "ledger" | "group" | "stock_item" | "unit" | "godown") =>
    (Array.isArray(values) ? values : []).flatMap((v, i) => {
      const row = recordValue(v);
      const name = textValue(row?.name);
      if (!row || !name) return [];
      const raw = recordValue(row.raw) ?? {};
      const guid = textValue(row.guid);
      return [{
        id: guid || `live:${type}:${i}:${normalizeCompanyName(name)}`,
        master_type: type, master_key: guid || normalizeCompanyName(name), tally_name: name,
        parent_name: textValue(row.parent), gstin: textValue(row.gstin), hsn_code: textValue(row.hsnCode),
        unit_name: textValue(row.unitName), tax_rate: numberValue(row.taxRate),
        group_path: textValue(row.groupPath) ?? groupPath(row.parent),
        raw_payload: { ...raw, ...(row.decimalPlaces !== undefined ? { decimalPlaces: row.decimalPlaces } : {}), closingBalance: row.closingBalance ?? raw.closingBalance, closingBalanceType: row.closingBalanceType ?? raw.closingBalanceType },
        is_active: true,
      } satisfies PurchasePostingMasterInput];
    });
  const profile = recordValue(result.companyProfile);
  const validation = recordValue(result.validation);
  return {
    companyName: textValue(result.companyName),
    fetchedAt: textValue(result.fetchedAt),
    validatedAt: textValue(result.validatedAt) ?? textValue(validation?.validatedAt),
    validation,
    totals: recordValue(result.totals) ?? {},
    companyProfile: profile ? { name: textValue(profile.name), guid: textValue(profile.guid), gstin: textValue(profile.gstin), stateCode: textValue(profile.stateCode) } : null,
    masters: [
      ...convert(mastersValue.ledgers, "ledger"), ...convert(mastersValue.groups, "group"),
      ...convert(mastersValue.stockItems, "stock_item"), ...convert(mastersValue.units, "unit"),
      ...convert(mastersValue.godowns, "godown"),
    ],
  };
}

export function purchaseMappingProposals(
  context: LoadedContext,
  review: Partial<PurchasePostingReview>,
  prepared: ReturnType<typeof preparePurchasePosting>
): PurchaseMappingProposal[] {
  const proposals: PurchaseMappingProposal[] = [];
  const seen = new Set<string>();
  const byTypeAndName = new Map(context.masters.map((m) => [`${m.master_type}:${normalizeCompanyName(m.tally_name)}`, m]));
  const add = (mappingType: string, sourceKey: string, sourceLabel: string, targetName: unknown, allowedTypes = ["ledger", "gst_ledger", "tax_ledger"]) => {
    const target = allowedTypes.map((t) => byTypeAndName.get(`${t}:${normalizeCompanyName(targetName)}`)).find(Boolean);
    const cleanKey = String(sourceKey ?? "").trim().slice(0, 240);
    if (!target || !cleanKey) return;
    const dedupeKey = `${mappingType}:${normalizeCompanyName(cleanKey)}`;
    if (seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    proposals.push({ mapping_type: mappingType, source_key: cleanKey, source_label: sourceLabel.slice(0, 500), target_master_type: target.master_type, target_master_key: target.master_key, target_master_name: target.tally_name, status: "active" });
  };

  if (review.supplierLedgerName) add("supplier_gstin", review.supplierGstin || review.supplierName || "", review.supplierName || review.supplierGstin || "Invoice supplier", review.supplierLedgerName);
  const calc = prepared.calculation;
  const geo = calc?.taxMode === "cgst_sgst" ? "local" : calc?.taxMode === "igst" ? "interstate" : null;
  const hasAmt = (v: unknown) => { const n = Number(String(v ?? "").replace(/,/g, "")); return Number.isFinite(n) && Math.abs(n) > 0.000001; };
  for (const line of review.lines ?? []) {
    const hsn = String(line.hsn ?? "").replace(/\D/g, "").slice(0, 8);
    if (line.stockItemName) add(hsn ? "item_hsn" : "item_description", hsn || line.description, line.description || hsn || "Invoice item", line.stockItemName, ["stock_item"]);
    if (line.purchaseLedgerName && hsn.length >= 2 && geo) add("purchase_ledger", `hsn:${hsn}:${geo}`, `${line.description || hsn} · ${geo} purchase`, line.purchaseLedgerName);
  }
  const gstRate = Number(review.gstRate || 0);
  if (gstRate > 0 && calc?.taxMode === "cgst_sgst") {
    if (review.cgstLedgerName) add("gst_rate", `cgst:${gstRate / 2}`, `Input CGST ${gstRate / 2}%`, review.cgstLedgerName);
    if (review.sgstLedgerName) add("gst_rate", `sgst:${gstRate / 2}`, `Input SGST ${gstRate / 2}%`, review.sgstLedgerName);
  } else if (gstRate > 0 && calc?.taxMode === "igst" && review.igstLedgerName) {
    add("gst_rate", `igst:${gstRate}`, `Input IGST ${gstRate}%`, review.igstLedgerName);
  }
  const roleRows: Array<[boolean, string, string, string, unknown]> = [
    [hasAmt(calc?.freightAmount), "freight_ledger", "purchase", "Purchase freight", review.freightLedgerName],
    [hasAmt(calc?.tds194qAmount), "tds_ledger", "194q", "Purchase TDS 194Q", review.tds194qLedgerName],
    [hasAmt(calc?.transportTdsAmount), "tds_ledger", "transport", "Transport TDS", review.transportTdsLedgerName],
    [hasAmt(calc?.cgstTdsAmount), "tds_ledger", "cgst_tds", "CGST TDS", review.cgstTdsLedgerName],
    [hasAmt(calc?.sgstTdsAmount), "tds_ledger", "sgst_tds", "SGST TDS", review.sgstTdsLedgerName],
    [hasAmt(calc?.igstTdsAmount), "tds_ledger", "igst_tds", "IGST TDS", review.igstTdsLedgerName],
    [Boolean(review.tcsReceivable && hasAmt(calc?.tcsAmount)), "tcs_ledger", "receivable", "TCS receivable", review.tcsLedgerName],
    [hasAmt(calc?.roundOffAmount), "round_off_ledger", "purchase", "Purchase round-off", review.roundOffLedgerName],
  ];
  for (const [active, type, key, label, target] of roleRows) if (active && target) add(type, key, label, target);
  return proposals;
}

function invoiceBuyerName(documents: PurchasePostingDocumentInput[]) {
  const canonical = getCanonicalInvoiceDocuments(documents);
  const candidates = getPurchaseInvoiceCandidates(canonical);
  const preferred = candidates.find((c) => c.recommended) ?? candidates.find((c) => c.role !== "mother_bill");
  const invoice = (preferred ? canonical.find((d) => d.id === preferred.documentId) : null) ?? canonical[0];
  const fields = recordValue(invoice?.extracted_fields);
  return typeof fields?.buyerName === "string" ? fields.buyerName.trim() : "";
}

export async function loadContext(
  request: Request,
  caseId: string,
  ownerUserId: string,
  requestedConnectionId?: string | null,
  requestedCompanyName?: string | null,
  liveMasterResult?: unknown,
  options: { loadMappings?: boolean; permission?: "purchases.view" | "purchases.prepare" | "purchases.post" } = {}
): Promise<LoadedContext> {
  const supabase = createSupabaseAdminClient();
  const team = process.env.TEAM_ACCESS_ENFORCEMENT === "true"
    ? await requireResourceAccess(request, "case", caseId, "purchases.view") : null;
  const casePredicate = await listAccessPredicate(request, ownerUserId, "purchases.view");
  let connectionPredicate = `owner_user_id.eq.${JSON.stringify(ownerUserId)}`;
  if (team) {
    const links = await supabase.from("access_company_links").select("connection_id").eq("organization_id", team.access.organizationId).eq("company_id", team.scope.company_id!);
    if (links.error) throw new AccessError("Verified company routing is unavailable.", 503);
    const ids = [...new Set((links.data || []).map((r) => r.connection_id as string))];
    if (requestedConnectionId && !ids.includes(requestedConnectionId)) throw new AccessError("Connection is outside the purchase company.", 403);
    connectionPredicate = ids.length ? `id.in.(${ids.map((i) => JSON.stringify(i)).join(",")})` : "id.is.null";
  }

  const [caseRes, settings, docsRes, filesRes, connsRes, postingRes] = await Promise.all([
    supabase.from("packet_cases").select("id, status, owner_user_id").eq("id", caseId).or(casePredicate).maybeSingle(),
    getPurchaseAccountingSettingsOrDefaults(team?.access.organizationId ?? "default"),
    supabase.from("packet_documents").select("id, document_type, source_file_name, source_hint, title, extracted_fields, markdown").eq("case_id", caseId).order("created_at", { ascending: true }),
    supabase.from("packet_case_files").select("id, original_name, storage_bucket, storage_path").eq("case_id", caseId).order("created_at", { ascending: true }),
    supabase.from("tally_connections").select(TALLY_CONNECTION_SELECT).or(connectionPredicate).is("revoked_at", null).not("bridge_token_hash", "is", null).not("installation_id", "is", null).not("paired_at", "is", null).order("updated_at", { ascending: false }).limit(25),
    supabase.from("purchase_invoice_tally_postings").select("*").eq("case_id", caseId).or(team ? "id.not.is.null" : casePredicate).maybeSingle(),
  ]);
  if (caseRes.error) throw caseRes.error;
  if (!caseRes.data) throw new Error("CASE_NOT_FOUND");
  for (const r of [docsRes, filesRes, connsRes, postingRes]) if (r.error) throw r.error;

  const documents = (docsRes.data ?? []) as PurchasePostingDocumentInput[];
  const files = filesRes.data ?? [];
  const allConnections = (connsRes.data ?? []) as unknown as TallyConnectionRow[];
  const connections = allConnections.filter((r) => Boolean(r.bridge_token_hash && r.installation_id && r.paired_at && !r.revoked_at));
  const posting = postingRes.data as PostingRow | null;
  const usable = new Set(connections.map((c) => c.id));
  const buyerName = invoiceBuyerName(documents);
  const normBuyer = normalizeCompanyName(buyerName);
  const buyerMatched = normBuyer ? connections.find((c) => { const s = serializeTallyConnectionStatus(c); return s.bridgeConnected && s.tallyReachable && s.companyLoaded && normalizeCompanyName(s.lastCompanyName) === normBuyer; }) : null;
  const healthy = connections.filter((c) => { const s = serializeTallyConnectionStatus(c); return s.bridgeConnected && s.tallyReachable && s.companyLoaded && !s.heartbeatStale; });

  const selectedConnectionId =
    (isPostingLocked(posting?.status) && posting?.connection_id && usable.has(posting.connection_id) ? posting.connection_id : null) ||
    (requestedConnectionId && usable.has(requestedConnectionId) ? requestedConnectionId : null) ||
    (posting?.connection_id && usable.has(posting.connection_id) ? posting.connection_id : null) ||
    buyerMatched?.id ||
    (healthy.length === 1 ? healthy[0].id : null) ||
    (connections.length === 1 ? connections[0].id : null);
  const connection = selectedConnectionId ? allConnections.find((c) => c.id === selectedConnectionId) ?? null : null;
  if (selectedConnectionId && !connection) throw new Error("TALLY_CONNECTION_NOT_FOUND");
  const connectionStatus = connection ? serializeTallyConnectionStatus(connection) : null;

  const liveCompanies = connectionStatus?.bridgeConnected && connectionStatus.tallyReachable && connectionStatus.lastCompanyName
    ? [{ companyName: connectionStatus.lastCompanyName, isActive: true }] : [];
  const selectedCompanyName =
    liveCompanies.find((c) => normalizeCompanyName(c.companyName) === normalizeCompanyName(requestedCompanyName))?.companyName ??
    liveCompanies.find((c) => normalizeCompanyName(c.companyName) === normBuyer)?.companyName ??
    liveCompanies.find((c) => c.isActive)?.companyName ?? null;

  let postingCompanyId = team?.scope.company_id ?? null;
  if (team && connection && selectedCompanyName) {
    const requiredPermission = options.permission ?? (request.method === "GET" ? "purchases.view" : "purchases.prepare");
    const target = await supabase.rpc("access_purchase_posting_company", {
      p_actor: ownerUserId, p_org: team.access.organizationId, p_case: caseId,
      p_connection: connection.id, p_company_name: selectedCompanyName, p_permission: requiredPermission,
    });
    if (target.error && /Select one verified purchase company|different business from this case/.test(target.error.message || "")) {
      throw new AccessError(`This PC is not linked to the case's company for "${selectedCompanyName}" in Tally. Open the case's company in Tally on this PC, or ask an administrator to link it.`, 409);
    }
    if (target.error) throw target.error;
    if (typeof target.data !== "string") throw new AccessError("The Tally purchase company could not be verified.", 409);
    postingCompanyId = target.data;
  }

  let masters: PurchasePostingMasterInput[] = [];
  let mappings: PurchasePostingMappingInput[] = [];
  let liveMasterCommandId: string | null = null, liveMasterFetchedAt: string | null = null, liveMasterValidatedAt: string | null = null;
  let liveMasterValidation: Record<string, unknown> | null = null, liveMasterTotals: Record<string, unknown> = {};
  let liveCompanyProfile: LoadedContext["liveCompanyProfile"] = null, masterSource: LoadedContext["masterSource"] = null;
  if (connection && selectedCompanyName) {
    const live = livePurchaseMasters(liveMasterResult);
    if (live && normalizeCompanyName(live.companyName) === normalizeCompanyName(selectedCompanyName)) {
      masters = live.masters;
      liveMasterCommandId = `live:${live.validatedAt ?? live.fetchedAt ?? new Date().toISOString()}`;
      liveMasterFetchedAt = live.fetchedAt;
      liveMasterValidatedAt = live.validatedAt;
      liveMasterValidation = live.validation;
      liveMasterTotals = live.totals;
      liveCompanyProfile = live.companyProfile;
      masterSource = "live_purchase";
    }
    if (options.loadMappings !== false) {
      const scope = team && postingCompanyId ? { organizationId: team.access.organizationId, companyId: postingCompanyId } : undefined;
      mappings = (await readCompanyMappings(supabase, { connectionId: connection.id, companyName: selectedCompanyName, scope })) as PurchasePostingMappingInput[];
    }
  }

  const sourceFile = getSourceFile(documents, files, parseSavedReview(posting?.review_patch)?.selectedInvoiceDocumentId ?? posting?.invoice_document_id);
  return {
    supabase, caseRow: caseRes.data, documents, files, connections, connection, connectionStatus, liveCompanies,
    selectedCompanyName, postingCompanyId, masters, liveMasterCommandId, liveMasterFetchedAt, liveMasterValidatedAt,
    liveMasterValidation, liveMasterTotals, masterSource, liveCompanyProfile, mappings, posting,
    sourceFileId: sourceFile?.id ?? null, sourceDocumentReference: sourceReference(caseId, sourceFile),
    purchaseAccountingSettings: settings,
  };
}

function withPostedInvoiceSelection(context: LoadedContext, savedReview?: Partial<PurchasePostingReview> | null) {
  if (savedReview?.selectedInvoiceDocumentId || !context.posting?.invoice_document_id) return savedReview;
  return { ...(savedReview ?? {}), selectedInvoiceDocumentId: context.posting.invoice_document_id };
}

function selectedDocument(context: LoadedContext, review?: Partial<PurchasePostingReview> | null) {
  const effectiveReview = withPostedInvoiceSelection(context, review);
  const invoices = getCanonicalInvoiceDocuments(context.documents);
  const gstin = isPostingLocked(context.posting?.status) ? "" : (context.liveCompanyProfile?.gstin ?? "");
  const { selectedCandidate } = selectPurchaseInvoice(invoices, getPurchaseInvoiceCandidates(invoices, gstin), gstin, effectiveReview?.selectedInvoiceDocumentId);
  return invoices.find((d) => d.id === selectedCandidate?.documentId);
}

export function prepareLoadedContext(context: LoadedContext, savedReview: Partial<PurchasePostingReview> | null | undefined, duplicateExists: boolean) {
  const effectiveReview = withPostedInvoiceSelection(context, savedReview);
  const companyName = context.selectedCompanyName ?? "";
  const selected = selectedDocument(context, effectiveReview);
  const selectedFile = selected ? getSourceFile(context.documents, context.files, selected.id) : null;
  return preparePurchasePosting({
    documents: context.documents, masters: context.masters, mappings: context.mappings, savedReview: effectiveReview,
    caseStatus: context.caseRow.status,
    connectionReady: Boolean(context.connectionStatus?.bridgeConnected && context.connectionStatus?.tallyReachable && context.connectionStatus?.companyLoaded && companyName && normalizeCompanyName(companyName) === normalizeCompanyName(context.connectionStatus?.lastCompanyName ?? "")),
    masterDataReady: Boolean(context.liveMasterCommandId && isMasterSnapshotFresh(context) && hasCompleteMasterSnapshot(context)),
    companyName, companyGstin: isPostingLocked(context.posting?.status) ? "" : (context.liveCompanyProfile?.gstin ?? ""),
    sourceDocumentReference: sourceReference(context.caseRow.id, selectedFile),
    duplicateExists, accountingSettings: context.purchaseAccountingSettings,
  });
}

export async function prepareContext(context: LoadedContext, ownerUserId: string, savedReview?: Partial<PurchasePostingReview> | null, options: { checkDuplicate?: boolean } = {}) {
  const companyGstin = context.liveCompanyProfile?.gstin ?? "";
  const sourceFields = recordValue(selectedDocument(context, savedReview)?.extracted_fields) ?? {};
  const draftInvoice = String(savedReview?.invoiceNumber ?? sourceFields.invoiceNumber ?? "");
  const supplierIdentity = String(savedReview?.supplierGstin ?? sourceFields.supplierGstin ?? "") || String(savedReview?.supplierLedgerName ?? sourceFields.supplierName ?? sourceFields.vendorName ?? "");
  const companyIdentity = companyGstin || context.selectedCompanyName || "";
  const duplicate = companyIdentity && draftInvoice && supplierIdentity ? duplicateKey(companyIdentity, supplierIdentity, draftInvoice) : null;
  let duplicateExists = false;
  if (options.checkDuplicate !== false && duplicate) {
    let q = context.supabase.from("purchase_invoice_tally_postings").select("id").eq("duplicate_key", duplicate)
      .in("status", ["approved", "queued", "creating", "created", "verification_required"]).neq("case_id", context.caseRow.id).limit(1);
    if (process.env.TEAM_ACCESS_ENFORCEMENT !== "true") q = q.eq("owner_user_id", ownerUserId);
    const { data, error } = await q;
    if (error) throw error;
    duplicateExists = (data ?? []).length > 0;
  }
  return { prepared: prepareLoadedContext(context, savedReview, duplicateExists), duplicate, duplicateExists };
}

export async function hydrateLockedReviewFromCommand(
  context: LoadedContext,
  review: PurchasePostingReview | null
): Promise<PurchasePostingReview | null> {
  if (!review || !context.posting || !isPostingLocked(context.posting.status) || !context.posting.command_id) {
    return review;
  }
  const { data, error } = await context.supabase
    .from("tally_bridge_commands")
    .select("payload")
    .eq("id", context.posting.command_id)
    .maybeSingle();
  if (error || !data?.payload || typeof data.payload !== "object") {
    return review;
  }
  const payload = data.payload as Record<string, unknown>;
  const pick = (current: string | undefined, fallback: unknown) =>
    current && current.trim() ? current : typeof fallback === "string" && fallback.trim() ? fallback.trim() : (current ?? "");

  const ledgers = recordValue(payload.ledgers) ?? {};
  const ledgerName = (key: string) => {
    const entry = recordValue(ledgers[key]);
    return typeof entry?.name === "string" ? entry.name : "";
  };
  const charges = Array.isArray(payload.charges) ? payload.charges : [];
  const chargeName = (kind: string) => {
    const match = charges.find((entry) => recordValue(entry)?.kind === kind);
    const name = recordValue(match)?.name;
    return typeof name === "string" ? name : "";
  };
  const withholdings = Array.isArray(payload.withholdings) ? payload.withholdings : [];
  const withholdingName = (kind: string) => {
    const match = withholdings.find((entry) => recordValue(entry)?.kind === kind);
    const name = recordValue(match)?.name;
    return typeof name === "string" ? name : "";
  };

  const payloadItems = Array.isArray(payload.items) ? payload.items : [];
  const itemByLineId = new Map<string, Record<string, unknown>>();
  for (const rawItem of payloadItems) {
    const rec = recordValue(rawItem);
    if (rec && typeof rec.lineId === "string" && rec.lineId.trim()) {
      itemByLineId.set(rec.lineId.trim(), rec);
    }
  }

  return {
    ...review,
    voucherDate: pick(review.voucherDate, payload.voucherDate),
    narration: pick(review.narration, payload.narration),
    supplierLedgerName: pick(review.supplierLedgerName, payload.supplierLedgerName),
    cgstLedgerName: pick(review.cgstLedgerName, ledgerName("cgst") || chargeName("cgst")),
    sgstLedgerName: pick(review.sgstLedgerName, ledgerName("sgst") || chargeName("sgst")),
    igstLedgerName: pick(review.igstLedgerName, ledgerName("igst") || chargeName("igst")),
    freightLedgerName: pick(review.freightLedgerName, chargeName("freight")),
    roundOffLedgerName: pick(review.roundOffLedgerName, ledgerName("roundOff")),
    tcsLedgerName: pick(review.tcsLedgerName, ledgerName("tcs")),
    tdsLedgerName: pick(review.tdsLedgerName, ledgerName("tds")),
    tds194qLedgerName: pick(review.tds194qLedgerName, withholdingName("tds_194q")),
    transportTdsLedgerName: pick(review.transportTdsLedgerName, withholdingName("transport_tds")),
    cgstTdsLedgerName: pick(review.cgstTdsLedgerName, withholdingName("cgst_tds")),
    sgstTdsLedgerName: pick(review.sgstTdsLedgerName, withholdingName("sgst_tds")),
    igstTdsLedgerName: pick(review.igstTdsLedgerName, withholdingName("igst_tds")),
    lines: review.lines.map((line, index) => {
      const postedItem = itemByLineId.get(line.lineId) ?? recordValue(payloadItems[index]);
      if (!postedItem) return line;
      return {
        ...line,
        stockItemName: pick(line.stockItemName, postedItem.stockItemName),
        purchaseLedgerName: pick(line.purchaseLedgerName, postedItem.purchaseLedgerName),
        godownName: pick(line.godownName, postedItem.godownName),
        batchName: pick(line.batchName, postedItem.batchName),
      };
    }),
  };
}

function masterOption(m: PurchasePostingMasterInput) {
  const raw = m.raw_payload ?? {};
  const bal = raw.closingBalance === null || raw.closingBalance === undefined ? Number.NaN : Number(raw.closingBalance);
  return {
    id: m.id, type: m.master_type, key: m.master_key, name: m.tally_name, parent: m.parent_name,
    gstin: m.gstin, hsnCode: m.hsn_code, unitName: m.unit_name, taxRate: m.tax_rate,
    groupPath: m.group_path ?? m.parent_name,
    taxType: typeof raw.taxType === "string" ? raw.taxType : null,
    gstDutyHead: typeof raw.gstDutyHead === "string" ? raw.gstDutyHead : null,
    closingBalance: Number.isFinite(bal) ? bal : null,
    closingBalanceType: raw.closingBalanceType === "Dr" || raw.closingBalanceType === "Cr" ? raw.closingBalanceType : null,
  };
}

export function responseBody(context: LoadedContext, prepared: Awaited<ReturnType<typeof prepareContext>>["prepared"], options: { includeMasterOptions?: boolean } = {}) {
  const previewFile = prepared.source ? getSourceFile(context.documents, context.files, prepared.source.documentId) : null;
  const postingVerified = context.posting?.status === "created";
  const blockers = postingVerified ? [] : prepared.blockers.map((b) => ({ ...b, overridable: OVERRIDABLE_BLOCKER_CODES.has(b.code) }));
  const warnings = postingVerified ? [] : prepared.warnings;
  const cs = context.connectionStatus;
  return {
    caseStatus: context.caseRow.status,
    hasSavedReview: Boolean(context.posting?.review_patch),
    posting: context.posting ? {
      id: context.posting.id, caseId: context.posting.case_id, invoiceDocumentId: context.posting.invoice_document_id,
      connectionId: context.posting.connection_id, masterSyncRunId: context.posting.master_sync_run_id,
      commandId: context.posting.command_id, status: context.posting.status, revision: context.posting.revision,
      companyName: context.selectedCompanyName ?? null, companyGstin: context.liveCompanyProfile?.gstin ?? null,
      invoiceNumber: prepared.review?.invoiceNumber ?? null, supplierGstin: prepared.review?.supplierGstin ?? null,
      approvedAt: context.posting.approved_at, queuedAt: context.posting.queued_at,
      tallyVoucherNumber: context.posting.tally_voucher_number, tallyMasterId: context.posting.tally_master_id,
      tallyGuid: context.posting.tally_guid, tallyCreatedAt: context.posting.tally_created_at,
      verifiedAt: context.posting.verified_at,
      verificationResult: context.posting.verification_status ? { verificationStatus: context.posting.verification_status } : {},
      lastError: context.posting.last_error, createdAt: context.posting.created_at, updatedAt: context.posting.updated_at,
    } : null,
    eligibility: { eligible: prepared.eligible, canonicalInvoiceCount: prepared.canonicalInvoiceCount, invoiceCandidates: prepared.invoiceCandidates },
    selectedConnectionId: context.connection?.id ?? null,
    selectedCompanyName: context.selectedCompanyName,
    connectionOptions: context.connection && cs ? context.liveCompanies.map((c) => ({
      id: `${context.connection!.id}::${encodeURIComponent(c.companyName)}`, connectionId: context.connection!.id,
      displayName: cs.displayName, machineName: cs.bridgeMachineName, status: cs.status,
      companyName: c.companyName, isActive: c.isActive, bridgeConnected: cs.bridgeConnected,
      tallyReachable: cs.tallyReachable, companyLoaded: cs.companyLoaded, heartbeatStale: cs.heartbeatStale,
      connectorUpdateRequired: cs.connectorUpdateRequired, lastHeartbeatAt: cs.lastHeartbeatAt, lastError: cs.lastError,
    })) : [],
    connection: context.connection && cs ? {
      id: context.connection.id, displayName: cs.displayName, machineName: cs.bridgeMachineName, status: cs.status,
      bridgeConnected: cs.bridgeConnected, heartbeatStale: cs.heartbeatStale, connectorUpdateRequired: cs.connectorUpdateRequired,
      lastError: cs.lastError, companyName: context.selectedCompanyName, activeCompanyName: cs.lastCompanyName,
      tallyReachable: cs.tallyReachable, companyLoaded: cs.companyLoaded, lastHeartbeatAt: cs.lastHeartbeatAt,
      masterSyncRunId: context.liveMasterCommandId, masterSyncedAt: context.liveMasterFetchedAt, masterValidatedAt: context.liveMasterValidatedAt,
      masterSnapshotFresh: isMasterSnapshotFresh(context), masterSnapshotComplete: hasCompleteMasterSnapshot(context),
      masterTotals: context.liveMasterTotals, masterSource: context.masterSource,
      companyGstin: context.liveCompanyProfile?.gstin ?? null, companyStateCode: context.liveCompanyProfile?.stateCode ?? null,
    } : null,
    sourceFileId: previewFile?.id ?? null,
    sourceDocumentReference: sourceReference(context.caseRow.id, previewFile),
    accountingSettings: context.purchaseAccountingSettings,
    source: prepared.source, review: prepared.review, calculation: prepared.calculation,
    blockers, warnings, tallyPayload: prepared.tallyPayload,
    readyForApproval: postingVerified || blockers.length === 0,
    masterOptions: options.includeMasterOptions === false
      ? { ledgers: [], stockItems: [], units: [], godowns: [] }
      : {
          ledgers: dedupeLedgerMasters(context.masters).map(masterOption),
          stockItems: context.masters.filter((m) => m.master_type === "stock_item").map(masterOption),
          units: context.masters.filter((m) => m.master_type === "unit").map(masterOption),
          godowns: context.masters.filter((m) => m.master_type === "godown").map(masterOption),
        },
    events: [],
  };
}
