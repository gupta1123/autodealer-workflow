"use client";

import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { canAccess } from "@autodealer/shared/lib/access";
import type { usePurchaseApproval } from "@/components/access/PurchaseApprovalControls";
import { runCashDiscountLiveRequest } from "@/lib/cash-discount-live";
import {
  matchTallyPurchaseLineMasters,
  matchTallyPurchaseSupplierLedger,
  prepareLiveTallyCatalogue,
  prepareTallyPurchasePostingFromLive,
  type PurchaseLineMasterSuggestion,
  type SupplierLedgerMatch,
  type TallyPostingResponse,
  type TallyPostingReview,
} from "@/lib/tally-purchase-posting";

const CATALOGUE_PAYLOAD = {
  moduleName: "purchase",
  persist: false,
  requestedMasterTypes: ["ledger", "group", "stock_item", "unit", "gst_ledger", "tax_ledger"],
  includeInventoryLocations: true,
};

const servedFromCache = (liveMasters: unknown) => {
  const record = liveMasters as { validation?: { mode?: unknown }; cache?: { source?: unknown } } | null;
  return record?.validation?.mode === "incremental_alter_id" || record?.cache?.source === "encrypted_local_agent_incremental";
};

export type UsePurchaseCatalogueArgs = {
  caseId: string;
  approval: ReturnType<typeof usePurchaseApproval>;
  payload: TallyPostingResponse | null;
  review: TallyPostingReview | null;
  selectedConnectionId: string;
  selectedCompanyName: string;
  locked: boolean;
  currentReviewRef: MutableRefObject<TallyPostingReview | null>;
  editedFields: MutableRefObject<Set<string>>;
  invoiceSelectionRevisionRef: MutableRefObject<number>;
  liveMasterResultRef: MutableRefObject<unknown>;
  fullLiveMasterResultRef: MutableRefObject<unknown>;
  liveMasterOptionsRef: MutableRefObject<TallyPostingResponse["masterOptions"] | null>;
  withLiveMasterOptions: (next: TallyPostingResponse) => TallyPostingResponse;
  applyPreparedReview: (incoming: TallyPostingReview | null) => void;
  load: (quiet?: boolean, connectionId?: string | null, replaceReview?: boolean, companyName?: string | null) => Promise<TallyPostingResponse | null>;
  setPayload: Dispatch<SetStateAction<TallyPostingResponse | null>>;
  setReview: Dispatch<SetStateAction<TallyPostingReview | null>>;
  setDirty: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setNotice: Dispatch<SetStateAction<string | null>>;
  setReadTimes: Dispatch<SetStateAction<Record<string, number>>>;
  onRefreshReady?: (refresh: () => Promise<void>) => void;
};

export function usePurchaseCatalogue(args: UsePurchaseCatalogueArgs) {
  const {
    caseId, approval, payload, review, selectedConnectionId, selectedCompanyName, locked,
    currentReviewRef, editedFields, invoiceSelectionRevisionRef,
    liveMasterResultRef, fullLiveMasterResultRef, liveMasterOptionsRef,
    withLiveMasterOptions, applyPreparedReview, load,
    setPayload, setReview, setDirty, setError, setNotice, setReadTimes, onRefreshReady,
  } = args;

  const [refreshingMasters, setRefreshingMasters] = useState(false);
  const [liveMastersReady, setLiveMastersReady] = useState(false);
  const [supplierLedgerMatch, setSupplierLedgerMatch] = useState<SupplierLedgerMatch | null>(null);
  const [matchingSupplierLedger, setMatchingSupplierLedger] = useState(false);
  const [supplierLedgerMatchError, setSupplierLedgerMatchError] = useState<string | null>(null);
  const [lineMasterMatches, setLineMasterMatches] = useState<PurchaseLineMasterSuggestion[]>([]);
  const [matchingLineMasters, setMatchingLineMasters] = useState(false);
  const [lineMasterMatchError, setLineMasterMatchError] = useState<string | null>(null);
  const [catalogueAttempt, setCatalogueAttempt] = useState(0);

  const automaticSupplierMatchKeyRef = useRef("");
  const automaticLineMasterMatchKeyRef = useRef("");
  const automaticLiveRefreshRef = useRef<string | null>(null);
  const lastWorkflowStateRef = useRef<string | null>(null);

  const resetSupplierMatch = useCallback(() => {
    setSupplierLedgerMatch(null);
    setSupplierLedgerMatchError(null);
    automaticSupplierMatchKeyRef.current = "";
  }, []);

  useEffect(() => {
    automaticSupplierMatchKeyRef.current = "";
    automaticLineMasterMatchKeyRef.current = "";
    automaticLiveRefreshRef.current = null;
    lastWorkflowStateRef.current = null;
    setLiveMastersReady(false);
    setCatalogueAttempt(0);
  }, [caseId]);

  // If a submitted purchase returns for correction, unlock live catalogue loading.
  useEffect(() => {
    const state = approval.workflow?.state ?? null;
    const prev = lastWorkflowStateRef.current;
    lastWorkflowStateRef.current = state;
    if (approval.required && state === "draft" && prev && prev !== "draft" && !liveMastersReady) {
      automaticLiveRefreshRef.current = null;
      setCatalogueAttempt((n) => n + 1);
    }
  }, [approval.required, approval.workflow?.state, liveMastersReady]);

  // Show cached mappings first, then validate changes with the connector.
  useEffect(() => {
    if (approval.required && approval.loading) return;
    if (automaticLiveRefreshRef.current === caseId) return;
    automaticLiveRefreshRef.current = caseId;
    setLiveMastersReady(false);
    let cancelled = false;
    let loadCompleted = false;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const retry = () => {
      if (catalogueAttempt >= 3 || cancelled) return;
      retryTimer = setTimeout(() => {
        automaticLiveRefreshRef.current = null;
        setCatalogueAttempt((n) => n + 1);
      }, 5000 * (catalogueAttempt + 1));
    };
    const controller = new AbortController();
    const selectionRevision = invoiceSelectionRevisionRef.current;

    void (async () => {
      const next = await load(false, null, true);
      if (cancelled) return;
      const postingStatus = next?.posting?.status ?? "";
      const isVerificationRequired = postingStatus === "verification_required";
      if (
        ["approved", "queued", "creating", "created"].includes(postingStatus) ||
        (approval.enabled && !canAccess(approval.snapshot, "purchases.prepare")) ||
        (approval.required && (approval.error || (approval.workflow?.state ?? "draft") !== "draft"))
      ) return;
      const conn = next?.connection;
      if (!next?.selectedConnectionId || !next.selectedCompanyName || !conn?.bridgeConnected || !conn.tallyReachable || !conn.companyLoaded) {
        retry();
        return;
      }
      const { selectedConnectionId: connectionId, selectedCompanyName: companyName } = next;

      const applyMasters = async (liveMasters: unknown, allowStale: boolean) => {
        fullLiveMasterResultRef.current = liveMasters;
        const catalogue = prepareLiveTallyCatalogue(liveMasters, currentReviewRef.current ?? next.review, next.source?.lines);
        liveMasterResultRef.current = catalogue.compactResult;
        liveMasterOptionsRef.current = catalogue.masterOptions;
        if (allowStale) {
          setPayload((cur) => cur ? { ...cur, masterOptions: catalogue.masterOptions } : cur);
          setLiveMastersReady(true);
        }
        const matchStarted = performance.now();
        const prepared = await prepareTallyPurchasePostingFromLive(caseId, connectionId, companyName, catalogue.compactResult, allowStale);
        if (cancelled || invoiceSelectionRevisionRef.current !== selectionRevision) return null;
        const hydrated = withLiveMasterOptions(prepared);
        if (allowStale && !hydrated.review) throw new Error("The cached Tally catalogue did not return a purchase review.");
        setReadTimes((t) => ({ ...t, "Prepare and match": performance.now() - matchStarted }));
        setPayload(hydrated);
        applyPreparedReview(hydrated.review);
        setSupplierLedgerMatch(hydrated.supplierLedgerMatch ?? null);
        setLineMasterMatches(hydrated.lineMasterMatches ?? []);
        if (!allowStale) {
          setSupplierLedgerMatchError(null);
          setLineMasterMatchError(null);
          setLiveMastersReady(true);
        }
        return hydrated;
      };

      try {
        setRefreshingMasters(true);
        setNotice("Loading saved Tally catalogue…");
        const started = performance.now();
        const cachedMasters = await runCashDiscountLiveRequest({
          connectionId, companyName, operation: "ledger_masters", payload: CATALOGUE_PAYLOAD,
          signal: controller.signal, onProgress: (m) => { if (!cancelled) setNotice(m); },
        });
        if (cancelled) return;
        setReadTimes({ "Connector catalogue": performance.now() - started });
        setError(null);
        if (!servedFromCache(cachedMasters)) {
          await applyMasters(cachedMasters, false);
          setNotice(null);
          return;
        }
        try {
          const cached = await applyMasters(cachedMasters, true);
          if (
            cached?.connection?.masterSnapshotFresh &&
            cached.connection.masterSnapshotComplete &&
            cached.selectedConnectionId === connectionId &&
            cached.selectedCompanyName === companyName
          ) {
            setNotice(null);
            return;
          }
        } catch {
          // Continue with authoritative validation.
        }
        if (cancelled) return;
        setNotice("Validating the saved catalogue with Tally...");
        const valStarted = performance.now();
        const fresh = await runCashDiscountLiveRequest({
          connectionId, companyName, operation: "ledger_masters",
          payload: { ...CATALOGUE_PAYLOAD, requireFresh: true }, signal: controller.signal,
        });
        if (cancelled) return;
        setReadTimes((t) => ({ ...t, "Catalogue validation": performance.now() - valStarted }));
        await applyMasters(fresh, false);
        setNotice(null);
      } catch (refreshError) {
        if (cancelled) return;
        if (isVerificationRequired) {
          setNotice(null);
          return;
        }
        if (catalogueAttempt < 3 && refreshError instanceof Error && refreshError.message === "The live Tally master read is incomplete or stale.") {
          setNotice("Rechecking Tally catalogue...");
          retry();
        } else {
          retry();
          setError(refreshError instanceof Error ? refreshError.message : "Saved Tally catalogue is unavailable.");
          setNotice(null);
        }
      } finally {
        if (!cancelled) setRefreshingMasters(false);
      }
    })().finally(() => { loadCompleted = true; });

    return () => {
      cancelled = true;
      clearTimeout(retryTimer);
      controller.abort();
      if (!loadCompleted && automaticLiveRefreshRef.current === caseId) automaticLiveRefreshRef.current = null;
    };
  }, [caseId, approval.enabled, approval.required, approval.loading, catalogueAttempt]); // eslint-disable-line react-hooks/exhaustive-deps

  // Optional encrypted local agent suggestions for unresolved supplier.
  useEffect(() => {
    if (
      !liveMastersReady || refreshingMasters || !payload?.liveMatchingComplete ||
      !payload.connection?.masterSnapshotFresh || !payload.connection.masterSnapshotComplete ||
      !selectedConnectionId || !selectedCompanyName || !review?.supplierName ||
      review.supplierLedgerName?.trim() || supplierLedgerMatch?.matchType === "direct_match"
    ) return;
    let cancelled = false;
    const controller = new AbortController();
    void runCashDiscountLiveRequest<{ matches?: Record<string, { suggestions?: Array<{ ledger?: { name?: string } }> }> }>({
      connectionId: selectedConnectionId, companyName: selectedCompanyName, operation: "ledger_suggestions",
      signal: controller.signal,
      payload: { moduleName: "purchase", id: "supplier", name: review.supplierName, gstin: review.supplierGstin },
    }).then((result) => {
      if (cancelled) return;
      const names = (result.matches?.supplier?.suggestions || []).map((e) => e.ledger?.name?.trim()).filter((n): n is string => Boolean(n));
      if (!names.length) return;
      setSupplierLedgerMatch((cur) => cur?.matchType === "direct_match" ? cur : {
        matchType: "close_match",
        ledgerName: cur?.ledgerName || null,
        candidateLedgerNames: Array.from(new Set([...(cur?.candidateLedgerNames || []), ...names])).slice(0, 8),
        confidence: Math.max(cur?.confidence || 0, 0.6),
        reason: cur?.reason || "Closest ledger names from the encrypted Local Agent index.",
      });
    }).catch(() => {});
    return () => { cancelled = true; controller.abort(); };
  }, [
    caseId, liveMastersReady, refreshingMasters, payload?.liveMatchingComplete,
    payload?.connection?.masterSnapshotFresh, payload?.connection?.masterSnapshotComplete,
    review?.supplierLedgerName, review?.supplierGstin, review?.supplierName,
    supplierLedgerMatch?.matchType === "direct_match", selectedCompanyName, selectedConnectionId,
  ]);

  // Debounced & cancellable automatic supplier ledger match.
  useEffect(() => {
    const supplierName = review?.supplierName?.trim() ?? "";
    const supplierGstin = review?.supplierGstin?.trim() ?? "";
    if (
      locked || refreshingMasters || payload?.liveMatchingComplete || review?.supplierLedgerName?.trim() ||
      (!supplierName && !supplierGstin) || !payload?.connection?.masterSnapshotFresh || !payload.connection.masterSnapshotComplete ||
      !liveMastersReady || !selectedConnectionId || !selectedCompanyName
    ) return;
    const key = [selectedConnectionId, selectedCompanyName, payload.connection.masterSyncRunId ?? "", supplierName, supplierGstin].join("::");
    if (automaticSupplierMatchKeyRef.current === key) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      automaticSupplierMatchKeyRef.current = key;
      setMatchingSupplierLedger(true);
      setSupplierLedgerMatchError(null);
      void matchTallyPurchaseSupplierLedger(caseId, {
        connectionId: selectedConnectionId, companyName: selectedCompanyName, supplierName, supplierGstin,
        liveMasters: liveMasterResultRef.current,
      })
        .then((match) => {
          if (cancelled) return;
          setSupplierLedgerMatch(match);
          if (match.matchType === "direct_match" && match.ledgerName) {
            setReview((cur) => cur && !editedFields.current.has("supplierLedgerName") && !cur.supplierLedgerName && cur.supplierName.trim() === supplierName && cur.supplierGstin.trim() === supplierGstin
              ? { ...cur, supplierLedgerName: match.ledgerName ?? "" } : cur);
            setDirty(true);
          }
        })
        .catch((err) => { if (!cancelled) setSupplierLedgerMatchError(err instanceof Error ? err.message : "Supplier ledger matching failed."); })
        .finally(() => { if (!cancelled) setMatchingSupplierLedger(false); });
    }, 350);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [
    caseId, locked, refreshingMasters, payload?.liveMatchingComplete, payload?.connection?.masterSnapshotComplete,
    payload?.connection?.masterSnapshotFresh, payload?.connection?.masterSyncRunId, liveMastersReady,
    review?.supplierGstin, review?.supplierLedgerName, review?.supplierName, selectedCompanyName, selectedConnectionId,
  ]);

  // Debounced & cancellable automatic line master match.
  useEffect(() => {
    if (
      locked || refreshingMasters || payload?.liveMatchingComplete || !review || !selectedConnectionId || !selectedCompanyName ||
      !payload?.connection?.masterSnapshotFresh || !payload.connection.masterSnapshotComplete || !liveMastersReady ||
      !review.lines.some((line) => !line.stockItemName.trim() || !line.purchaseLedgerName.trim())
    ) return;
    const key = [
      selectedConnectionId, selectedCompanyName, payload.connection.masterSyncRunId ?? "",
      ...review.lines.map((l) => [l.lineId, l.description, l.hsn, l.unit, l.stockItemName, l.purchaseLedgerName].join("|")),
    ].join("::");
    if (automaticLineMasterMatchKeyRef.current === key) return;
    let cancelled = false;
    const snapshot = review;
    const timer = window.setTimeout(() => {
      automaticLineMasterMatchKeyRef.current = key;
      setMatchingLineMasters(true);
      setLineMasterMatchError(null);
      void matchTallyPurchaseLineMasters(caseId, {
        connectionId: selectedConnectionId, companyName: selectedCompanyName, review: snapshot,
        liveMasters: liveMasterResultRef.current,
      })
        .then((matches) => {
          if (cancelled) return;
          setLineMasterMatches(matches);
          const byLine = new Map(matches.map((m) => [m.lineId, m]));
          if (!matches.some((m) => m.stockItem.matchType === "direct_match" || m.purchaseLedger.matchType === "direct_match")) return;
          setReview((cur) => cur ? {
            ...cur,
            lines: cur.lines.map((line) => {
              const m = byLine.get(line.lineId);
              if (!m) return line;
              return {
                ...line,
                stockItemName: line.stockItemName || (m.stockItem.matchType === "direct_match" ? m.stockItem.masterName ?? "" : ""),
                purchaseLedgerName: line.purchaseLedgerName || (m.purchaseLedger.matchType === "direct_match" ? m.purchaseLedger.masterName ?? "" : ""),
              };
            }),
          } : cur);
          setDirty(true);
        })
        .catch((err) => { if (!cancelled) setLineMasterMatchError(err instanceof Error ? err.message : "Purchase master matching failed."); })
        .finally(() => { if (!cancelled) setMatchingLineMasters(false); });
    }, 350);
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [
    caseId, locked, refreshingMasters, payload?.liveMatchingComplete, payload?.connection?.masterSnapshotComplete,
    payload?.connection?.masterSnapshotFresh, payload?.connection?.masterSyncRunId, liveMastersReady,
    review, selectedCompanyName, selectedConnectionId,
  ]);

  const handleRefreshMasters = useCallback(async (automatic = false) => {
    const conn = payload?.connection;
    if (!conn?.id || !conn.companyName) return;
    try {
      setRefreshingMasters(true);
      setError(null);
      setNotice(automatic ? `Reading the latest data from ${conn.companyName}…` : "Reading live company data from Tally…");
      const liveMasters = await runCashDiscountLiveRequest({
        connectionId: conn.id, companyName: conn.companyName, operation: "ledger_masters",
        payload: { ...CATALOGUE_PAYLOAD, requireFresh: true },
        onProgress: (m) => setNotice(m),
      });
      const catalogue = prepareLiveTallyCatalogue(liveMasters, currentReviewRef.current ?? review, payload?.source?.lines);
      fullLiveMasterResultRef.current = liveMasters;
      liveMasterResultRef.current = catalogue.compactResult;
      liveMasterOptionsRef.current = catalogue.masterOptions;
      const prepared = await prepareTallyPurchasePostingFromLive(caseId, conn.id, conn.companyName, catalogue.compactResult);
      const hydrated = withLiveMasterOptions(prepared);
      setPayload(hydrated);
      applyPreparedReview(hydrated.review);
      setSupplierLedgerMatch(hydrated.supplierLedgerMatch ?? null);
      setLineMasterMatches(hydrated.lineMasterMatches ?? []);
      setLiveMastersReady(true);
      setNotice("Latest company data loaded from Tally.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not refresh data from Tally.");
    } finally {
      setRefreshingMasters(false);
    }
  }, [applyPreparedReview, caseId, currentReviewRef, fullLiveMasterResultRef, liveMasterOptionsRef, liveMasterResultRef, payload?.connection, payload?.source?.lines, review, setError, setNotice, setPayload, withLiveMasterOptions]);

  useEffect(() => {
    onRefreshReady?.(() => handleRefreshMasters(false));
    return () => onRefreshReady?.(() => Promise.resolve());
  }, [handleRefreshMasters, onRefreshReady]);

  return {
    refreshingMasters, liveMastersReady, supplierLedgerMatch, matchingSupplierLedger,
    supplierLedgerMatchError, lineMasterMatches, matchingLineMasters, lineMasterMatchError,
    resetSupplierMatch, handleRefreshMasters,
  };
}
