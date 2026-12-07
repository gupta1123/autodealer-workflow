"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { canAccess } from "@autodealer/shared/lib/access";
import { usePurchaseApproval } from "@/components/access/PurchaseApprovalControls";
import { fetchCaseFileSignedUrl } from "@/lib/case-persistence";
import { rankPurchaseLedgerRole as rankLedgerRole } from "@/lib/purchase-master-performance";
import {
  fetchTallyPurchasePosting,
  prepareLiveTallyApprovalContext,
  prepareLiveTallyCatalogue,
  prepareTallyPurchasePostingFromLive,
  saveTallyPurchasePosting,
  selectTallyPurchaseInvoice,
  withSelectedLiveMasters,
  type TallyPostingIssue,
  type TallyPostingLine,
  type TallyPostingResponse,
  type TallyPostingReview,
} from "@/lib/tally-purchase-posting";
import { derivePurchaseView, groupIssuesByScope } from "./derivePurchaseView";
import {
  dedupeMasterOptions,
  isValidDateInput,
  issueAnchor,
  issueFieldChanged,
} from "./formatters";
import { useWithholdingOptions } from "./PurchaseFieldControls";
import { usePurchaseCatalogue } from "./usePurchaseCatalogue";
import { usePurchaseCommandPolling } from "./usePurchaseCommandPolling";

export type PanelState = "loading" | "ready" | "error";

export type TallyPurchaseHeaderState = {
  selectedConnectionId: string | null;
  connection: TallyPostingResponse["connection"];
  connectionOptions: TallyPostingResponse["connectionOptions"];
  buyerGstin: string | null;
  postingStatus: string | null;
  tallyVoucherNumber: string | null;
  invoiceNumber: string | null;
  verifiedAt: string | null;
};

export type TallyPurchaseValidationItem = TallyPostingIssue & {
  targetId: string;
  overrideKey: string;
};

export type TallyPurchaseValidationState = {
  blockers: TallyPurchaseValidationItem[];
  warnings: TallyPurchaseValidationItem[];
  checking: boolean;
};

export type UsePurchasePostingControllerArgs = {
  caseId: string;
  onApprovePacket?: () => Promise<void>;
  onHeaderStateChange?: (state: TallyPurchaseHeaderState) => void;
  onRefreshReady?: (refresh: () => Promise<void>) => void;
  onValidationStateChange?: (state: TallyPurchaseValidationState) => void;
  allowedBlockerKeys: string[];
};

export function usePurchasePostingController({
  caseId,
  onApprovePacket,
  onHeaderStateChange,
  onRefreshReady,
  onValidationStateChange,
  allowedBlockerKeys,
}: UsePurchasePostingControllerArgs) {
  const [payload, setPayload] = useState<TallyPostingResponse | null>(null);
  const approval = usePurchaseApproval(caseId);
  const [review, setReview] = useState<TallyPostingReview | null>(null);
  const [selectedConnectionId, setSelectedConnectionId] = useState("");
  const [selectedCompanyName, setSelectedCompanyName] = useState("");
  const [state, setState] = useState<PanelState>("loading");
  const [error, setError] = useState<string | null>(null);
  const [saveConflict, setSaveConflict] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [connectionDirty, setConnectionDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [selectingInvoiceId, setSelectingInvoiceId] = useState<string | null>(null);
  const [approvingPacket, setApprovingPacket] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [warningsAcknowledged, setWarningsAcknowledged] = useState(false);
  const [editingGstRate, setEditingGstRate] = useState(false);
  const [readTimes, setReadTimes] = useState<Record<string, number>>({});

  const liveMasterResultRef = useRef<unknown>(null);
  const fullLiveMasterResultRef = useRef<unknown>(null);
  const liveMasterOptionsRef = useRef<TallyPostingResponse["masterOptions"] | null>(null);
  const editedFields = useRef(new Set<string>());
  const savedReviewRef = useRef<TallyPostingReview | null>(null);
  const saveInFlight = useRef(false);
  const discreteEdit = useRef(false);
  const currentReviewRef = useRef<TallyPostingReview | null>(null);
  const autoSaveFailedReviewRef = useRef<TallyPostingReview | null>(null);
  const invoiceSelectionRevisionRef = useRef(0);

  const applyPreparedReview = useCallback((incoming: TallyPostingReview | null) => {
    setReview((current) => {
      if (!incoming || !current || incoming.selectedInvoiceDocumentId !== current.selectedInvoiceDocumentId) return incoming;
      const fields = Object.fromEntries(Object.entries(current).filter(([k]) => editedFields.current.has(k)));
      return {
        ...incoming,
        ...fields,
        lines: incoming.lines.map((line) => {
          const prev = current.lines.find((row) => row.lineId === line.lineId);
          return prev
            ? { ...line, ...Object.fromEntries(Object.entries(prev).filter(([k]) => editedFields.current.has(`${line.lineId}.${k}`))) }
            : line;
        }),
      };
    });
  }, []);

  const withLiveMasterOptions = useCallback(
    (next: TallyPostingResponse) => liveMasterOptionsRef.current ? { ...next, masterOptions: liveMasterOptionsRef.current } : next,
    []
  );

  const load = useCallback(async (quiet = false, connectionId?: string | null, replaceReview = false, companyName?: string | null) => {
    if (!quiet) setState("loading");
    try {
      const hydrated = withLiveMasterOptions(await fetchTallyPurchasePosting(caseId, connectionId, companyName));
      setPayload(hydrated);
      setSelectedConnectionId(hydrated.selectedConnectionId ?? connectionId ?? "");
      setSelectedCompanyName(hydrated.selectedCompanyName ?? companyName ?? "");
      if (replaceReview || (!dirty && !currentReviewRef.current)) applyPreparedReview(hydrated.review);
      setError(null);
      setSaveConflict(false);
      setState("ready");
      return hydrated;
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load Tally posting review.");
      setState("error");
      return null;
    }
  }, [applyPreparedReview, caseId, dirty, withLiveMasterOptions]);

  useEffect(() => {
    editedFields.current.clear();
    liveMasterResultRef.current = null;
    fullLiveMasterResultRef.current = null;
    liveMasterOptionsRef.current = null;
    savedReviewRef.current = null;
    autoSaveFailedReviewRef.current = null;
    setReadTimes({});
    setSaveConflict(false);
  }, [caseId]);

  const postingLocked = ["approved", "queued", "creating", "created", "verification_required"].includes(payload?.posting?.status ?? "");
  const locked = postingLocked || (approval.enabled && !canAccess(approval.snapshot, "purchases.prepare")) || (approval.required && (approval.loading || Boolean(approval.error) || Boolean(approval.workflow && approval.workflow.state !== "draft")));

  const catalogue = usePurchaseCatalogue({
    caseId, approval, payload, review, selectedConnectionId, selectedCompanyName, locked,
    currentReviewRef, editedFields, invoiceSelectionRevisionRef,
    liveMasterResultRef, fullLiveMasterResultRef, liveMasterOptionsRef,
    withLiveMasterOptions, applyPreparedReview, load,
    setPayload, setReview, setDirty, setError, setNotice, setReadTimes, onRefreshReady,
  });

  useEffect(() => {
    if (!dirty && !connectionDirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [connectionDirty, dirty]);

  useEffect(() => {
    if (!notice || catalogue.refreshingMasters || /waiting|refreshing|queued|creating|sending|preparing|in line|next in line|tally is busy|longer than expected|do not submit|verification/i.test(notice)) return;
    const t = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(t);
  }, [notice, catalogue.refreshingMasters]);

  useEffect(() => {
    if (!payload) return;
    onHeaderStateChange?.({
      selectedConnectionId: payload.selectedConnectionId,
      connection: payload.connection,
      connectionOptions: payload.connectionOptions,
      buyerGstin: payload.review?.buyerGstin || payload.source?.buyerGstin || null,
      postingStatus: payload.posting?.status ?? null,
      tallyVoucherNumber: payload.posting?.tallyVoucherNumber ?? null,
      invoiceNumber: payload.posting?.invoiceNumber ?? payload.review?.invoiceNumber ?? null,
      verifiedAt: payload.posting?.verifiedAt ?? null,
    });
  }, [onHeaderStateChange, payload]);

  const ledgerOptions = useMemo(() => dedupeMasterOptions(payload?.masterOptions.ledgers ?? []), [payload?.masterOptions.ledgers]);
  const stockItemOptions = useMemo(() => payload?.masterOptions.stockItems ?? [], [payload?.masterOptions.stockItems]);
  const godownOptions = useMemo(() => payload?.masterOptions.godowns ?? [], [payload?.masterOptions.godowns]);

  const supplierLedgerOptions = useMemo(() => {
    const preferred = new Set((catalogue.supplierLedgerMatch?.candidateLedgerNames ?? []).map((n) => n.trim().toLowerCase()));
    const gstin = review?.supplierGstin.toUpperCase();
    return [...ledgerOptions].sort((a, b) =>
      Number(preferred.has(b.name.trim().toLowerCase())) - Number(preferred.has(a.name.trim().toLowerCase())) ||
      Number(Boolean(gstin) && b.gstin?.toUpperCase() === gstin) - Number(Boolean(gstin) && a.gstin?.toUpperCase() === gstin) ||
      Number(/sundry\s+creditors?|trade\s+payables?/i.test(b.parent ?? "")) - Number(/sundry\s+creditors?|trade\s+payables?/i.test(a.parent ?? "")) ||
      a.name.localeCompare(b.name)
    );
  }, [ledgerOptions, review?.supplierGstin, catalogue.supplierLedgerMatch?.candidateLedgerNames]);

  const rankedLedgerRoles = useMemo(() => ({
    cgst: rankLedgerRole(ledgerOptions, "cgst", Number(review?.gstRate || 0) / 2),
    sgst: rankLedgerRole(ledgerOptions, "sgst", Number(review?.gstRate || 0) / 2),
    igst: rankLedgerRole(ledgerOptions, "igst", Number(review?.gstRate || 0)),
    freight: rankLedgerRole(ledgerOptions, "freight", Number(review?.freightGstRate || 0)),
    tds194q: rankLedgerRole(ledgerOptions, "tds_194q"),
    transportTds: rankLedgerRole(ledgerOptions, "transport_tds"),
    cgstTds: rankLedgerRole(ledgerOptions, "cgst_tds"),
    sgstTds: rankLedgerRole(ledgerOptions, "sgst_tds"),
    igstTds: rankLedgerRole(ledgerOptions, "igst_tds"),
    tcs: rankLedgerRole(ledgerOptions, "tcs"),
    roundOff: rankLedgerRole(ledgerOptions, "round_off"),
  }), [ledgerOptions, review?.freightGstRate, review?.gstRate]);

  const tds194qOptions = useWithholdingOptions(rankedLedgerRoles.tds194q.options, "194q", review?.tds194qLedgerName);
  const transportTdsOptions = useWithholdingOptions(rankedLedgerRoles.transportTds.options, "transport", review?.transportTdsLedgerName);
  const cgstTdsOptions = useWithholdingOptions(rankedLedgerRoles.cgstTds.options, "cgst_tds", review?.cgstTdsLedgerName);
  const sgstTdsOptions = useWithholdingOptions(rankedLedgerRoles.sgstTds.options, "sgst_tds", review?.sgstTdsLedgerName);
  const igstTdsOptions = useWithholdingOptions(rankedLedgerRoles.igstTds.options, "igst_tds", review?.igstTdsLedgerName);
  const tcsOptions = useWithholdingOptions(rankedLedgerRoles.tcs.options, "tcs", review?.tcsLedgerName);
  const roundOffOptions = rankedLedgerRoles.roundOff.options;

  const masterValidationPending = !locked && (!catalogue.liveMastersReady || catalogue.refreshingMasters || catalogue.matchingSupplierLedger || catalogue.matchingLineMasters);

  const correctionBlockers = useMemo(
    () => masterValidationPending || ["created", "verification_required"].includes(payload?.posting?.status ?? "")
      ? []
      : (payload?.blockers ?? []).filter((issue) => {
          if (issue.scope === "case" || issue.scope === "company") return false;
          if (issue.code === "INVOICE_DATE_REQUIRED" && isValidDateInput(review?.invoiceDate)) return false;
          if (issue.code === "VOUCHER_DATE_REQUIRED" && isValidDateInput(review?.voucherDate)) return false;
          if (issue.code === "ROUND_OFF_LEDGER_REQUIRED" && roundOffOptions.some((o) => o.name === review?.roundOffLedgerName)) return false;
          return !issueFieldChanged(issue, payload?.review ?? null, review, ledgerOptions);
        }),
    [masterValidationPending, payload?.blockers, payload?.posting?.status, payload?.review, review, roundOffOptions, ledgerOptions]
  );

  const remainingCorrectionBlockers = useMemo(
    () => correctionBlockers.filter((i) => i.code.startsWith("EWAY_BILL_") || i.code === "POSSIBLE_DUPLICATE_LINE" || !allowedBlockerKeys.includes(`${i.code}:${i.lineId ?? i.scope}`)),
    [allowedBlockerKeys, correctionBlockers]
  );

  const acknowledgementWarnings = useMemo(() => (payload?.warnings ?? []).filter((w) => w.requiresAcknowledgement), [payload?.warnings]);
  const ackKey = acknowledgementWarnings.map((w) => w.code).sort().join("|");
  useEffect(() => { setWarningsAcknowledged(false); }, [ackKey, payload?.posting?.revision]);

  const warningsByScope = useMemo(() => groupIssuesByScope(payload?.warnings ?? []), [payload?.warnings]);
  const issuesByScope = useMemo(() => groupIssuesByScope(correctionBlockers), [correctionBlockers]);

  useEffect(() => {
    onValidationStateChange?.({
      blockers: correctionBlockers.map((i) => ({ ...i, targetId: issueAnchor(i), overrideKey: `${i.code}:${i.lineId ?? i.scope}` })),
      warnings: (payload?.warnings ?? []).map((i) => ({ ...i, targetId: issueAnchor(i), overrideKey: `${i.code}:${i.lineId ?? i.scope}` })),
      checking: masterValidationPending,
    });
  }, [correctionBlockers, masterValidationPending, onValidationStateChange, payload?.warnings]);

  const scopeIssues = useCallback((scope: TallyPostingIssue["scope"], codes?: string[]) => (issuesByScope.get(scope) ?? []).filter((i) => !codes || codes.includes(i.code)), [issuesByScope]);
  const lineIssues = useCallback((lineId: string, codes?: string[]) => (issuesByScope.get(`line:${lineId}`) ?? []).filter((i) => !codes || codes.includes(i.code)), [issuesByScope]);
  const scopeWarnings = useCallback((scope: TallyPostingIssue["scope"]) => warningsByScope.get(scope) ?? [], [warningsByScope]);
  const lineWarnings = useCallback((lineId: string) => warningsByScope.get(`line:${lineId}`) ?? [], [warningsByScope]);

  const updateReview = useCallback(<K extends keyof TallyPostingReview>(key: K, value: TallyPostingReview[K]) => {
    discreteEdit.current = key.endsWith("LedgerName");
    editedFields.current.add(key);
    setReview((cur) => cur ? { ...cur, [key]: value } : cur);
    if (key === "supplierName" || key === "supplierGstin") catalogue.resetSupplierMatch();
    setDirty(true);
    setNotice(null);
  }, [catalogue]);

  async function persistReview(nextReview: TallyPostingReview) {
    if (!selectedConnectionId || !selectedCompanyName || locked || saveInFlight.current) return;
    saveInFlight.current = true;
    discreteEdit.current = false;
    try {
      setSaving(true);
      setError(null);
      setSaveConflict(false);
      const next = await saveTallyPurchasePosting(
        caseId, nextReview, selectedConnectionId, selectedCompanyName,
        withSelectedLiveMasters(liveMasterResultRef.current, nextReview, liveMasterOptionsRef.current),
        payload?.posting?.revision ?? 0,
        !connectionDirty && payload?.supportsLedgerEdits && payload.review === savedReviewRef.current &&
          payload?.posting?.caseId === caseId && payload.posting.connectionId === selectedConnectionId &&
          payload.posting.companyName === selectedCompanyName ? payload.review : null
      );
      const hydrated = withLiveMasterOptions(next);
      savedReviewRef.current = hydrated.review;
      if (currentReviewRef.current !== nextReview) {
        setPayload((cur) => cur ? { ...cur, posting: hydrated.posting } : hydrated);
        return;
      }
      setPayload(hydrated);
      setSelectedConnectionId(hydrated.selectedConnectionId ?? selectedConnectionId);
      setSelectedCompanyName(hydrated.selectedCompanyName ?? selectedCompanyName);
      setConnectionDirty(false);
      editedFields.current.clear();
      setReview(hydrated.review);
      setDirty(false);
      setNotice(hydrated.readyForApproval ? "All changes saved. This voucher is ready to send to Tally." : "All changes saved. Complete the highlighted items before approval.");
      if (approval.required) { try { await approval.refresh(); } catch { /* keep saved state */ } }
    } catch (err) {
      autoSaveFailedReviewRef.current = nextReview;
      const is409 = (err as { status?: number })?.status === 409;
      setSaveConflict(is409);
      setError(err instanceof Error ? `${err.message} ${is409 ? "Reload to get the latest saved version." : "Your changes are kept; use Retry."}` : "Could not save your changes. Use Retry.");
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }

  async function handleAdjustmentToggle(key: "applyTds194q" | "applyTransportTds" | "applyGstTds" | "tcsReceivable") {
    if (!review || locked || saving) return;
    editedFields.current.add(key);
    const nextReview = { ...review, [key]: !review[key] };
    setReview(nextReview);
    setDirty(true);
    setNotice("Recalculating voucher…");
    await persistReview(nextReview);
  }

  const updateLine = useCallback((index: number, key: keyof TallyPostingLine, value: string) => {
    discreteEdit.current = ["purchaseLedgerName", "stockItemName", "godownName"].includes(key);
    const existing = currentReviewRef.current?.lines[index];
    if (existing) editedFields.current.add(`${existing.lineId}.${key}`);
    setReview((cur) => cur ? { ...cur, lines: cur.lines.map((l, i) => i === index ? { ...l, [key]: value } : l) } : cur);
    setDirty(true);
    setNotice(null);
  }, []);

  const updateGodown = useCallback((index: number, value: string) => {
    currentReviewRef.current?.lines.forEach((l, i) => { if (i === index || (value && !l.godownName)) editedFields.current.add(`${l.lineId}.godownName`); });
    setReview((cur) => cur ? { ...cur, lines: cur.lines.map((l, i) => i === index || (value && !l.godownName.trim()) ? { ...l, godownName: value } : l) } : cur);
    setDirty(true);
    setNotice(null);
  }, []);

  const removeLine = useCallback((index: number) => {
    setReview((cur) => cur && cur.lines.length > 1 ? { ...cur, lines: cur.lines.filter((_, i) => i !== index) } : cur);
    setDirty(true);
    setNotice(null);
  }, []);

  async function handleSave() {
    if (!review || !selectedConnectionId || !selectedCompanyName || locked) return;
    if (saveConflict) { await load(false, selectedConnectionId, true, selectedCompanyName); return; }
    await persistReview(review);
  }

  async function handleInvoiceSelection(documentId: string) {
    if (!selectedConnectionId || !selectedCompanyName || locked || saving) return;
    invoiceSelectionRevisionRef.current += 1;
    editedFields.current.clear();
    setSelectingInvoiceId(documentId);
    setError(null);
    try {
      const hydrated = withLiveMasterOptions(await selectTallyPurchaseInvoice(caseId, documentId, selectedConnectionId, selectedCompanyName, liveMasterResultRef.current));
      setPayload(hydrated);
      setReview(hydrated.review);
      setDirty(false);
      setNotice("Purchase invoice selected. Review the accounting before posting.");
      if (hydrated.review && fullLiveMasterResultRef.current) {
        const nextCat = prepareLiveTallyCatalogue(fullLiveMasterResultRef.current, hydrated.review, hydrated.source?.lines);
        liveMasterResultRef.current = nextCat.compactResult;
        liveMasterOptionsRef.current = nextCat.masterOptions;
        const matched = withLiveMasterOptions(await prepareTallyPurchasePostingFromLive(caseId, selectedConnectionId, selectedCompanyName, nextCat.compactResult, true));
        setPayload(matched);
        setReview(matched.review);
        setDirty(true);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to select the invoice.");
    } finally {
      setSelectingInvoiceId(null);
    }
  }

  async function handleApprovePacket() {
    if (!onApprovePacket || approvingPacket || locked) return;
    try {
      setApprovingPacket(true);
      setError(null);
      if (dirty && review && selectedConnectionId && selectedCompanyName && catalogue.liveMastersReady && liveMasterResultRef.current) {
        await persistReview(review);
      }
      await onApprovePacket();
      const ctx = liveMasterResultRef.current && liveMasterOptionsRef.current && review
        ? prepareLiveTallyApprovalContext(liveMasterResultRef.current, review, liveMasterOptionsRef.current)
        : null;
      const next = ctx && selectedConnectionId && selectedCompanyName
        ? await prepareTallyPurchasePostingFromLive(caseId, selectedConnectionId, selectedCompanyName, ctx, true)
        : await load(true, selectedConnectionId || null, false, selectedCompanyName || null);
      if (!next) return;
      const hydrated = withLiveMasterOptions(next);
      setPayload(hydrated);
      setReview(hydrated.review);
      setSelectedConnectionId(hydrated.selectedConnectionId ?? selectedConnectionId);
      setSelectedCompanyName(hydrated.selectedCompanyName ?? selectedCompanyName);
      setNotice("Packet approved. The Purchase voucher can now be sent to Tally.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not approve the packet.");
    } finally {
      setApprovingPacket(false);
    }
  }

  const handleOpenSource = useCallback(async () => {
    if (!payload?.sourceFileId) return;
    try {
      const result = await fetchCaseFileSignedUrl(caseId, payload.sourceFileId);
      window.open(result.signedUrl, "_blank", "noopener,noreferrer");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to open source invoice.");
    }
  }, [caseId, payload?.sourceFileId]);

  const hasUnsavedChanges = dirty || connectionDirty;
  const canSave = Boolean(
    review && selectedConnectionId && selectedCompanyName && catalogue.liveMastersReady &&
    Boolean(liveMasterResultRef.current) && !locked && !selectingInvoiceId && !catalogue.refreshingMasters &&
    (hasUnsavedChanges || !payload?.posting)
  );
  currentReviewRef.current = review;

  useEffect(() => {
    if (!(hasUnsavedChanges || !payload?.posting) || !canSave || saving || !review) return;
    if (autoSaveFailedReviewRef.current === review) return;
    const t = window.setTimeout(() => { void persistReview(review); }, discreteEdit.current ? 0 : 800);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review, hasUnsavedChanges, canSave, saving, payload?.posting]);

  const connection = payload?.connection;
  const connectionReadable = Boolean(connection?.bridgeConnected && connection.tallyReachable && connection.companyLoaded && !connection.heartbeatStale);
  const mastersNeedSync = Boolean(connectionReadable && connection?.id && connection.companyName && (!connection.masterSnapshotFresh || !connection.masterSnapshotComplete));
  const deterministicMastersLoading = catalogue.refreshingMasters && !catalogue.liveMastersReady;
  const masterSelectionDisabled = locked || deterministicMastersLoading;
  const selectedMatchesActive = Boolean(connectionReadable && connection?.companyName && connection.activeCompanyName && connection.companyName.trim().toLowerCase() === connection.activeCompanyName.trim().toLowerCase());
  const tallyReviewRefreshing = catalogue.refreshingMasters;
  const staleMastersBlocking = Boolean(payload?.blockers.some((b) => b.code === "TALLY_MASTERS_STALE" && !allowedBlockerKeys.includes(`${b.code}:${b.lineId ?? b.scope}`)));
  const allBlockersAllowed = Boolean(payload?.blockers.length && payload.blockers.every((b) => !b.code.startsWith("EWAY_BILL_") && b.code !== "POSSIBLE_DUPLICATE_LINE" && allowedBlockerKeys.includes(`${b.code}:${b.lineId ?? b.scope}`)));
  const effectivelyReadyForApproval = Boolean(payload?.readyForApproval || allBlockersAllowed);
  const canApprove = Boolean(
    effectivelyReadyForApproval && payload?.posting && !hasUnsavedChanges && !postingLocked &&
    (!approval.enabled || canAccess(approval.snapshot, "purchases.post")) &&
    (!approval.required || (!approval.loading && !approval.error && approval.workflow?.state === "approved")) &&
    !tallyReviewRefreshing && connectionReadable && selectedMatchesActive
  );
  const canOpenConfirmation = canApprove || Boolean(
    hasUnsavedChanges && canSave && !connectionDirty && !approval.required &&
    (!approval.enabled || canAccess(approval.snapshot, "purchases.post")) &&
    connectionReadable && selectedMatchesActive
  );

  const polling = usePurchaseCommandPolling({
    caseId, approval, payload, review, selectedConnectionId, selectedCompanyName,
    dirty, connectionDirty, postingLocked, refreshingMasters: catalogue.refreshingMasters,
    effectivelyReadyForApproval, allowedBlockerKeys, acknowledgementWarnings, warningsAcknowledged,
    liveMasterResultRef, liveMasterOptionsRef, withLiveMasterOptions, load,
    setPayload, setReview, setDirty, setConnectionDirty, setConfirmOpen, setError, setNotice, setReadTimes,
  });

  const derived = useMemo(() => {
    if (!payload || !review) return null;
    return derivePurchaseView({
      payload, review, connectionReadable, mastersNeedSync,
      cgstOptions: rankedLedgerRoles.cgst.options,
      sgstOptions: rankedLedgerRoles.sgst.options,
      igstOptions: rankedLedgerRoles.igst.options,
      freightIssuesCount: scopeIssues("tax", ["FREIGHT_LEDGER_REQUIRED", "FREIGHT_GST_RATE_REQUIRED"]).length,
    });
  }, [connectionReadable, mastersNeedSync, payload, rankedLedgerRoles, review, scopeIssues]);

  const masterContext = useMemo(() => ({
    companyName: connection?.companyName ?? selectedCompanyName,
    syncedAt: connection?.masterSyncedAt,
    syncing: deterministicMastersLoading,
  }), [connection?.companyName, connection?.masterSyncedAt, deterministicMastersLoading, selectedCompanyName]);

  return {
    caseId, payload, approval, review, selectedConnectionId, selectedCompanyName, state, error, saveConflict,
    notice, saving, selectingInvoiceId, approvingPacket, confirmOpen, setConfirmOpen,
    warningsAcknowledged, setWarningsAcknowledged, editingGstRate, setEditingGstRate,
    readTimes, editedFields, locked, postingLocked, hasUnsavedChanges, canSave, canApprove,
    canOpenConfirmation, effectivelyReadyForApproval, staleMastersBlocking, tallyReviewRefreshing,
    masterValidationPending, masterSelectionDisabled, mastersNeedSync, masterContext,
    ledgerOptions, stockItemOptions, godownOptions, supplierLedgerOptions, rankedLedgerRoles,
    tds194qOptions, transportTdsOptions, cgstTdsOptions, sgstTdsOptions, igstTdsOptions, tcsOptions, roundOffOptions,
    correctionBlockers, remainingCorrectionBlockers, acknowledgementWarnings, derived,
    ...catalogue, ...polling,
    load, scopeIssues, lineIssues, scopeWarnings, lineWarnings,
    updateReview, updateLine, updateGodown, removeLine,
    handleAdjustmentToggle, handleSave, handleInvoiceSelection, handleApprovePacket, handleOpenSource,
  };
}

export type PurchasePostingController = ReturnType<typeof usePurchasePostingController>;
