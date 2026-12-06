"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { canAccess } from "@autodealer/shared/lib/access";
import {
  calculatePurchaseVoucher,
  calculateScrapGstTds,
} from "@autodealer/shared/lib/purchase-voucher";
import { usePurchaseApproval } from "@/components/access/PurchaseApprovalControls";
import { fetchCaseFileSignedUrl } from "@/lib/case-persistence";
import { runCashDiscountLiveRequest } from "@/lib/cash-discount-live";
import { rankPurchaseLedgerRole as rankLedgerRole } from "@/lib/purchase-master-performance";
import {
  approveAndQueueTallyPurchasePosting,
  fetchTallyPurchasePosting,
  matchTallyPurchaseLineMasters,
  matchTallyPurchaseSupplierLedger,
  prepareLiveTallyApprovalContext,
  prepareLiveTallyCatalogue,
  prepareTallyPurchasePostingFromLive,
  saveTallyPurchasePosting,
  selectTallyPurchaseInvoice,
  verifyExistingTallyPurchaseVoucher,
  waitForTallyCommand,
  withSelectedLiveMasters,
  type PurchaseLineMasterSuggestion,
  type SupplierLedgerMatch,
  type TallyPostingIssue,
  type TallyPostingLine,
  type TallyPostingResponse,
  type TallyPostingReview,
} from "@/lib/tally-purchase-posting";
import {
  areLineValuesReady,
  dedupeMasterOptions,
  isValidDateInput,
  issueAnchor,
  issueFieldChanged,
  money,
  parseNumericInput,
  postingProgressMessage,
  purchasePostingFailureMessage,
  purchaseStageMessage,
} from "./formatters";
import { useWithholdingOptions } from "./PurchaseFieldControls";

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
  const [queueing, setQueueing] = useState(false);
  const [refreshingMasters, setRefreshingMasters] = useState(false);
  const [liveMastersReady, setLiveMastersReady] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [warningsAcknowledged, setWarningsAcknowledged] = useState(false);
  const [editingGstRate, setEditingGstRate] = useState(false);
  const [supplierLedgerMatch, setSupplierLedgerMatch] = useState<SupplierLedgerMatch | null>(null);
  const [matchingSupplierLedger, setMatchingSupplierLedger] = useState(false);
  const [supplierLedgerMatchError, setSupplierLedgerMatchError] = useState<string | null>(null);
  const [lineMasterMatches, setLineMasterMatches] = useState<PurchaseLineMasterSuggestion[]>([]);
  const [matchingLineMasters, setMatchingLineMasters] = useState(false);
  const [lineMasterMatchError, setLineMasterMatchError] = useState<string | null>(null);
  const [catalogueAttempt, setCatalogueAttempt] = useState(0);
  const [readTimes, setReadTimes] = useState<Record<string, number>>({});

  const automaticSupplierMatchKeyRef = useRef("");
  const automaticLineMasterMatchKeyRef = useRef("");
  const lastPostingStatusRef = useRef<string | null>(null);
  const lastWorkflowStateRef = useRef<string | null>(null);
  const automaticLiveRefreshRef = useRef<string | null>(null);
  const liveMasterResultRef = useRef<unknown>(null);
  const fullLiveMasterResultRef = useRef<unknown>(null);
  const liveMasterOptionsRef = useRef<TallyPostingResponse["masterOptions"] | null>(null);
  const editedFields = useRef(new Set<string>());
  const savedReviewRef = useRef<TallyPostingReview | null>(null);
  const saveInFlight = useRef(false);
  const queueingRef = useRef(false);
  const discreteEdit = useRef(false);
  const currentReviewRef = useRef<TallyPostingReview | null>(null);
  const autoSaveFailedReviewRef = useRef<TallyPostingReview | null>(null);
  const invoiceSelectionRevisionRef = useRef(0);

  function applyPreparedReview(incoming: TallyPostingReview | null) {
    setReview((current) => {
      if (!incoming || !current || incoming.selectedInvoiceDocumentId !== current.selectedInvoiceDocumentId) return incoming;
      const fields = Object.fromEntries(Object.entries(current).filter(([key]) => editedFields.current.has(key)));
      return {
        ...incoming,
        ...fields,
        lines: incoming.lines.map((line) => {
          const previous = current.lines.find((row) => row.lineId === line.lineId);
          if (!previous) return line;
          return {
            ...line,
            ...Object.fromEntries(
              Object.entries(previous).filter(([key]) => editedFields.current.has(`${line.lineId}.${key}`))
            ),
          };
        }),
      };
    });
  }

  const withLiveMasterOptions = useCallback(
    (next: TallyPostingResponse) =>
      liveMasterOptionsRef.current
        ? { ...next, masterOptions: liveMasterOptionsRef.current }
        : next,
    []
  );

  const load = useCallback(async (
    quiet = false,
    connectionId?: string | null,
    replaceReview = false,
    companyName?: string | null
  ) => {
    if (!quiet) setState("loading");
    try {
      const next = await fetchTallyPurchasePosting(caseId, connectionId, companyName);
      const hydrated = withLiveMasterOptions(next);
      setPayload(hydrated);
      setSelectedConnectionId(hydrated.selectedConnectionId ?? connectionId ?? "");
      setSelectedCompanyName(hydrated.selectedCompanyName ?? companyName ?? "");
      if (replaceReview || (!dirty && !currentReviewRef.current)) {
        applyPreparedReview(hydrated.review);
      }
      setError(null);
      setSaveConflict(false);
      setState("ready");
      return hydrated;
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "Failed to load Tally posting review.");
      setState("error");
      return null;
    }
  }, [caseId, dirty, withLiveMasterOptions]);

  // Reset per-case refs whenever navigating to a different case.
  useEffect(() => {
    editedFields.current.clear();
    automaticSupplierMatchKeyRef.current = "";
    automaticLineMasterMatchKeyRef.current = "";
    lastPostingStatusRef.current = null;
    lastWorkflowStateRef.current = null;
    automaticLiveRefreshRef.current = null;
    liveMasterResultRef.current = null;
    fullLiveMasterResultRef.current = null;
    liveMasterOptionsRef.current = null;
    savedReviewRef.current = null;
    autoSaveFailedReviewRef.current = null;
    setLiveMastersReady(false);
    setReadTimes({});
    setSaveConflict(false);
    setCatalogueAttempt(0);
  }, [caseId]);

  // If a submitted purchase is returned for correction (workflow transitions back to "draft"),
  // release the catalogue lock so live masters load automatically for editing.
  useEffect(() => {
    const currentWorkflowState = approval.workflow?.state ?? null;
    const prevWorkflowState = lastWorkflowStateRef.current;
    lastWorkflowStateRef.current = currentWorkflowState;
    if (
      approval.required &&
      currentWorkflowState === "draft" &&
      prevWorkflowState &&
      prevWorkflowState !== "draft" &&
      !liveMastersReady
    ) {
      automaticLiveRefreshRef.current = null;
      setCatalogueAttempt((attempt) => attempt + 1);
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
        setCatalogueAttempt((attempt) => attempt + 1);
      }, 5000 * (catalogueAttempt + 1));
    };
    const controller = new AbortController();
    const selectionRevision = invoiceSelectionRevisionRef.current;
    void (async () => {
      const next = await load(false, null, true);
      if (cancelled) return;
      // New cases have no approval row until submission; they are still drafts.
      if (
        (approval.enabled && !canAccess(approval.snapshot, "purchases.prepare")) ||
        (approval.required && (approval.error || (approval.workflow?.state ?? "draft") !== "draft"))
      ) return;
      const connection = next?.connection;
      if (
        !next ||
        !next.selectedConnectionId ||
        !next.selectedCompanyName ||
        !connection?.bridgeConnected ||
        !connection.tallyReachable ||
        !connection.companyLoaded
      ) {
        retry();
        return;
      }
      const cataloguePayload = {
        moduleName: "purchase",
        persist: false,
        requestedMasterTypes: ["ledger", "group", "stock_item", "unit", "gst_ledger", "tax_ledger"],
        includeInventoryLocations: true,
      };
      const connectionId = next.selectedConnectionId;
      const companyName = next.selectedCompanyName;
      const applyCatalogue = async (liveMasters: unknown, noticeText: string) => {
        fullLiveMasterResultRef.current = liveMasters;
        const activeReview = currentReviewRef.current ?? next.review;
        const liveCatalogue = prepareLiveTallyCatalogue(liveMasters, activeReview, next.source?.lines);
        liveMasterResultRef.current = liveCatalogue.compactResult;
        liveMasterOptionsRef.current = liveCatalogue.masterOptions;
        const matchStarted = performance.now();
        const prepared = await prepareTallyPurchasePostingFromLive(
          caseId,
          connectionId,
          companyName,
          liveCatalogue.compactResult
        );
        if (cancelled || invoiceSelectionRevisionRef.current !== selectionRevision) return false;
        setReadTimes((times) => ({ ...times, "Prepare and match": performance.now() - matchStarted }));
        const hydrated = withLiveMasterOptions(prepared);
        setPayload(hydrated);
        applyPreparedReview(hydrated.review);
        setSupplierLedgerMatch(hydrated.supplierLedgerMatch ?? null);
        setLineMasterMatches(hydrated.lineMasterMatches ?? []);
        setSupplierLedgerMatchError(null);
        setLineMasterMatchError(null);
        setLiveMastersReady(true);
        setNotice(noticeText === "Latest live Tally data loaded." ? null : noticeText);
        return true;
      };
      const applyCachedOptions = async (liveMasters: unknown) => {
        fullLiveMasterResultRef.current = liveMasters;
        const activeReview = currentReviewRef.current ?? next.review;
        const liveCatalogue = prepareLiveTallyCatalogue(liveMasters, activeReview, next.source?.lines);
        liveMasterResultRef.current = liveCatalogue.compactResult;
        liveMasterOptionsRef.current = liveCatalogue.masterOptions;
        setPayload((current) => current ? { ...current, masterOptions: liveCatalogue.masterOptions } : current);
        setLiveMastersReady(true);
        try {
          const matchStarted = performance.now();
          const prepared = await prepareTallyPurchasePostingFromLive(
            caseId,
            connectionId,
            companyName,
            liveCatalogue.compactResult,
            true
          );
          if (cancelled || invoiceSelectionRevisionRef.current !== selectionRevision) return;
          const hydrated = withLiveMasterOptions(prepared);
          if (!hydrated.review) {
            throw new Error("The cached Tally catalogue did not return a purchase review.");
          }
          setReadTimes((times) => ({ ...times, "Prepare and match": performance.now() - matchStarted }));
          setPayload(hydrated);
          applyPreparedReview(hydrated.review);
          setSupplierLedgerMatch(hydrated.supplierLedgerMatch ?? null);
          setLineMasterMatches(hydrated.lineMasterMatches ?? []);
          return hydrated.connection?.masterSnapshotFresh === true &&
            hydrated.connection.masterSnapshotComplete === true &&
            hydrated.selectedConnectionId === connectionId &&
            hydrated.selectedCompanyName === companyName;
        } catch {
          // Continue to authoritative incremental Tally validation below.
        }
      };
      const servedFromCache = (liveMasters: unknown) => {
        const record = liveMasters as { validation?: { mode?: unknown }; cache?: { source?: unknown } } | null;
        return (
          record?.validation?.mode === "incremental_alter_id" ||
          record?.cache?.source === "encrypted_local_agent_incremental"
        );
      };
      try {
        setRefreshingMasters(true);
        setNotice("Loading saved Tally catalogue…");
        const started = performance.now();
        const cachedMasters = await runCashDiscountLiveRequest({
          connectionId,
          companyName,
          operation: "ledger_masters",
          payload: cataloguePayload,
          signal: controller.signal,
          onProgress: (message) => { if (!cancelled) setNotice(message); },
        });
        if (cancelled) return;
        setReadTimes({ "Connector catalogue": performance.now() - started });
        setError(null);
        if (!servedFromCache(cachedMasters)) {
          await applyCatalogue(cachedMasters, "Latest live Tally data loaded.");
          return;
        }
        try {
          if (await applyCachedOptions(cachedMasters)) {
            setNotice(null);
            return;
          }
        } catch {
          // Continue with authoritative catalogue if preview is unusable.
        }
        if (cancelled) return;
        setNotice("Validating the saved catalogue with Tally...");
        const validationStarted = performance.now();
        const fresh = await runCashDiscountLiveRequest({
          connectionId,
          companyName,
          operation: "ledger_masters",
          payload: { ...cataloguePayload, requireFresh: true },
          signal: controller.signal,
        });
        if (cancelled) return;
        setReadTimes((times) => ({ ...times, "Catalogue validation": performance.now() - validationStarted }));
        await applyCatalogue(fresh, "Latest live Tally data loaded.");
      } catch (refreshError) {
        if (cancelled) return;
        if (
          catalogueAttempt < 3 &&
          refreshError instanceof Error &&
          refreshError.message === "The live Tally master read is incomplete or stale."
        ) {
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
      if (!loadCompleted && automaticLiveRefreshRef.current === caseId) {
        automaticLiveRefreshRef.current = null;
      }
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
    void runCashDiscountLiveRequest<{
      matches?: Record<string, { suggestions?: Array<{ ledger?: { name?: string } }> }>;
    }>({
      connectionId: selectedConnectionId,
      companyName: selectedCompanyName,
      operation: "ledger_suggestions",
      signal: controller.signal,
      payload: {
        moduleName: "purchase",
        id: "supplier",
        name: review.supplierName,
        gstin: review.supplierGstin,
      },
    }).then((result) => {
      if (cancelled) return;
      const names = (result.matches?.supplier?.suggestions || [])
        .map((entry) => entry.ledger?.name?.trim()).filter((name): name is string => Boolean(name));
      if (!names.length) return;
      setSupplierLedgerMatch((current) => {
        if (current?.matchType === "direct_match") return current;
        const candidateLedgerNames = Array.from(new Set([...(current?.candidateLedgerNames || []), ...names])).slice(0, 8);
        return {
          matchType: "close_match",
          ledgerName: current?.ledgerName || null,
          candidateLedgerNames,
          confidence: Math.max(current?.confidence || 0, 0.6),
          reason: current?.reason || "Closest ledger names from the encrypted Local Agent index.",
        };
      });
    }).catch(() => {});
    return () => { cancelled = true; controller.abort(); };
  }, [
    caseId, liveMastersReady, refreshingMasters, payload?.liveMatchingComplete,
    payload?.connection?.masterSnapshotFresh, payload?.connection?.masterSnapshotComplete,
    review?.supplierLedgerName, review?.supplierGstin, review?.supplierName,
    supplierLedgerMatch?.matchType === "direct_match", selectedCompanyName, selectedConnectionId,
  ]);

  // Resilient command polling loop while a purchase command is in flight.
  useEffect(() => {
    const postingStatus = payload?.posting?.status;
    if (!["approved", "queued", "creating"].includes(postingStatus ?? "")) return;
    const connectionId = payload?.selectedConnectionId;
    const commandId = payload?.posting?.commandId;
    let cancelled = false;
    let fallbackTimer: number | null = null;

    if (connectionId && commandId) {
      void (async () => {
        let pollAttempt = 0;
        let consecutiveErrors = 0;
        let runStartedAt: number | null = null;
        while (!cancelled) {
          if (runStartedAt !== null && Date.now() - runStartedAt > 6 * 60_000) {
            setNotice("Tally is taking longer than expected. Refresh status to verify the existing command; do not submit it again.");
            return;
          }
          const intervalMs = Math.min(1500 + pollAttempt * 500, 4000);
          try {
            const terminal = await waitForTallyCommand(connectionId, commandId, {
              attempts: 1,
              intervalMs,
              onProgress: (phase) => { if (!cancelled) setNotice(purchaseStageMessage(phase)); },
              onQueue: (queue, status) => {
                if (cancelled) return;
                if (status === "claimed" && runStartedAt === null) {
                  runStartedAt = queue?.startedAt ? new Date(queue.startedAt).getTime() : Date.now();
                }
                if (status === "queued" && queue) {
                  setNotice(queue.ahead > 0
                    ? `In line for Tally: ${queue.ahead} purchase ${queue.ahead === 1 ? "post" : "posts"} ahead${queue.runningInvoiceNumber ? ` (now saving ${queue.runningInvoiceNumber})` : ""}. You can open other cases; this post continues on its own.`
                    : "Next in line for Tally. You can open other cases; this post continues on its own.");
                }
              },
            });
            consecutiveErrors = 0;
            pollAttempt += 1;
            if (!terminal) continue;
            if (cancelled) return;

            if (runStartedAt !== null) {
              setReadTimes((times) => ({ ...times, "Posting command": Date.now() - runStartedAt! }));
            }
            if (terminal.status !== "succeeded") {
              // Fetch the authoritative persisted status without wiping validated blockers
              // if the command failed cleanly before touching Tally.
              const saved = await fetchTallyPurchasePosting(caseId, connectionId, payload?.selectedCompanyName)
                .catch(() => null);
              if (cancelled) return;
              if (saved?.posting?.status === "verification_required" || saved?.posting?.status === "created") {
                setPayload((current) => current
                  ? { ...current, posting: saved.posting }
                  : withLiveMasterOptions(saved));
                setNotice(null);
                return;
              }
              const failureMessage = purchasePostingFailureMessage(terminal.error, terminal.result);
              setPayload((current) => {
                if (!current?.posting) return current;
                return {
                  ...current,
                  posting: {
                    ...current.posting,
                    status: saved?.posting?.status ?? "failed",
                    lastError: failureMessage,
                    updatedAt: terminal.updatedAt ?? current.posting.updatedAt,
                  },
                };
              });
              setNotice(null);
              setError(failureMessage);
              return;
            }
            const result = terminal.result ?? {};
            if (result.verificationOnly === true) {
              await load(true, connectionId, false, payload?.selectedCompanyName);
              setError(null);
              setNotice(
                result.verifiedAbsent === true
                  ? "No matching voucher was found. The approved purchase can now be sent again safely."
                  : "The existing Purchase voucher was found and verified in Tally."
              );
              return;
            }
            const textResult = (key: string) =>
              typeof result[key] === "string" && result[key].trim()
                ? result[key].trim()
                : null;
            setPayload((current) => {
              if (!current?.posting) return current;
              return {
                ...current,
                blockers: [],
                warnings: [],
                readyForApproval: true,
                posting: {
                  ...current.posting,
                  status: "created",
                  tallyVoucherNumber: textResult("voucherNumber") ?? current.posting.tallyVoucherNumber,
                  tallyMasterId: textResult("masterId") ?? current.posting.tallyMasterId,
                  tallyGuid: textResult("guid") ?? current.posting.tallyGuid,
                  tallyCreatedAt: terminal.completedAt ?? current.posting.tallyCreatedAt,
                  verifiedAt: terminal.completedAt ?? current.posting.verifiedAt,
                  verificationResult: {
                    verificationStatus: textResult("verificationStatus") ?? "verified",
                  },
                  lastError: null,
                  updatedAt: terminal.updatedAt ?? current.posting.updatedAt,
                },
              };
            });
            setError(null);
            setNotice("Purchase voucher created and verified in Tally.");
            return;
          } catch {
            consecutiveErrors += 1;
            if (consecutiveErrors >= 5) {
              if (!cancelled) {
                fallbackTimer = window.setTimeout(
                  () => void load(true, connectionId, false, payload?.selectedCompanyName),
                  5000
                );
              }
              return;
            }
            await new Promise((resolve) => window.setTimeout(resolve, Math.min(2000 * consecutiveErrors, 8000)));
          }
        }
      })();
    } else {
      fallbackTimer = window.setTimeout(
        () => void load(true, connectionId, false, payload?.selectedCompanyName),
        3000
      );
    }

    return () => {
      cancelled = true;
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
    };
  }, [
    caseId,
    load,
    payload?.posting?.commandId,
    payload?.posting?.status,
    payload?.selectedCompanyName,
    payload?.selectedConnectionId,
    withLiveMasterOptions,
  ]);

  useEffect(() => {
    if (!dirty && !connectionDirty) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [connectionDirty, dirty]);

  // Keep important ongoing or timeout notices visible instead of auto-dismissing after 5s.
  useEffect(() => {
    if (
      !notice ||
      refreshingMasters ||
      /waiting|refreshing|queued|creating|sending|preparing|in line|next in line|tally is busy|longer than expected|do not submit|verification/i.test(notice)
    ) return;
    const timeout = window.setTimeout(() => setNotice(null), 5000);
    return () => window.clearTimeout(timeout);
  }, [notice, refreshingMasters]);

  useEffect(() => {
    const status = payload?.posting?.status ?? null;
    const previousStatus = lastPostingStatusRef.current;
    lastPostingStatusRef.current = status;
    if (!status || !previousStatus || status === previousStatus) return;

    if (status === "failed") {
      setNotice(null);
      setError(purchasePostingFailureMessage(
        payload?.posting?.lastError,
        payload?.posting?.verificationResult
      ));
      return;
    }

    const progressMessage = postingProgressMessage(
      status,
      payload?.posting?.verificationResult?.verificationStatus,
      payload?.posting?.tallyMasterId
    );
    if (progressMessage) {
      setError(null);
      setNotice(progressMessage);
    }
  }, [
    payload?.posting?.lastError,
    payload?.posting?.status,
    payload?.posting?.tallyMasterId,
    payload?.posting?.verificationResult,
  ]);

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

  const postingLocked = ["approved", "queued", "creating", "created", "verification_required"].includes(payload?.posting?.status ?? "");
  const locked = postingLocked || (approval.enabled && !canAccess(approval.snapshot, "purchases.prepare")) || (approval.required && (approval.loading || Boolean(approval.error) || Boolean(approval.workflow && approval.workflow.state !== "draft")));

  const ledgerOptions = useMemo(
    () => dedupeMasterOptions(payload?.masterOptions.ledgers ?? []),
    [payload?.masterOptions.ledgers]
  );
  const stockItemOptions = useMemo(
    () => payload?.masterOptions.stockItems ?? [],
    [payload?.masterOptions.stockItems]
  );
  const godownOptions = useMemo(
    () => payload?.masterOptions.godowns ?? [],
    [payload?.masterOptions.godowns]
  );
  const supplierLedgerOptions = useMemo(() => {
    const preferredNames = new Set(
      (supplierLedgerMatch?.candidateLedgerNames ?? []).map((name) => name.trim().toLowerCase())
    );
    return [...ledgerOptions].sort((left, right) => {
      const rightSuggested = Number(preferredNames.has(right.name.trim().toLowerCase()));
      const leftSuggested = Number(preferredNames.has(left.name.trim().toLowerCase()));
      const rightGstinMatch = Number(
        Boolean(review?.supplierGstin) &&
          right.gstin?.toUpperCase() === review?.supplierGstin.toUpperCase()
      );
      const leftGstinMatch = Number(
        Boolean(review?.supplierGstin) &&
          left.gstin?.toUpperCase() === review?.supplierGstin.toUpperCase()
      );
      const rightCreditor = Number(/sundry\s+creditors?|trade\s+payables?/i.test(right.parent ?? ""));
      const leftCreditor = Number(/sundry\s+creditors?|trade\s+payables?/i.test(left.parent ?? ""));
      return rightSuggested - leftSuggested ||
        rightGstinMatch - leftGstinMatch ||
        rightCreditor - leftCreditor ||
        left.name.localeCompare(right.name);
    });
  }, [ledgerOptions, review?.supplierGstin, supplierLedgerMatch?.candidateLedgerNames]);

  // Debounced & cancellable automatic supplier ledger match.
  useEffect(() => {
    const supplierName = review?.supplierName?.trim() ?? "";
    const supplierGstin = review?.supplierGstin?.trim() ?? "";
    if (
      locked ||
      refreshingMasters ||
      payload?.liveMatchingComplete ||
      review?.supplierLedgerName?.trim() ||
      (!supplierName && !supplierGstin) ||
      !payload?.connection?.masterSnapshotFresh ||
      !payload.connection.masterSnapshotComplete ||
      !liveMastersReady ||
      !selectedConnectionId ||
      !selectedCompanyName
    ) {
      return;
    }
    const key = [
      selectedConnectionId,
      selectedCompanyName,
      payload.connection.masterSyncRunId ?? "",
      supplierName,
      supplierGstin,
    ].join("::");
    if (automaticSupplierMatchKeyRef.current === key) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      automaticSupplierMatchKeyRef.current = key;
      setMatchingSupplierLedger(true);
      setSupplierLedgerMatchError(null);
      void matchTallyPurchaseSupplierLedger(caseId, {
        connectionId: selectedConnectionId,
        companyName: selectedCompanyName,
        supplierName,
        supplierGstin,
        liveMasters: liveMasterResultRef.current,
      })
        .then((match) => {
          if (cancelled) return;
          setSupplierLedgerMatch(match);
          if (match.matchType === "direct_match" && match.ledgerName) {
            setReview((current) =>
              current &&
              !editedFields.current.has("supplierLedgerName") &&
              !current.supplierLedgerName &&
              current.supplierName.trim() === supplierName &&
              current.supplierGstin.trim() === supplierGstin
                ? { ...current, supplierLedgerName: match.ledgerName ?? "" }
                : current
            );
            setDirty(true);
          }
        })
        .catch((matchError) => {
          if (cancelled) return;
          setSupplierLedgerMatchError(
            matchError instanceof Error ? matchError.message : "Supplier ledger matching failed."
          );
        })
        .finally(() => {
          if (!cancelled) setMatchingSupplierLedger(false);
        });
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    caseId, locked, refreshingMasters, payload?.liveMatchingComplete,
    payload?.connection?.masterSnapshotComplete, payload?.connection?.masterSnapshotFresh,
    payload?.connection?.masterSyncRunId, liveMastersReady,
    review?.supplierGstin, review?.supplierLedgerName, review?.supplierName,
    selectedCompanyName, selectedConnectionId,
  ]);

  // Debounced & cancellable automatic line master match.
  useEffect(() => {
    if (
      locked ||
      refreshingMasters ||
      payload?.liveMatchingComplete ||
      !review ||
      !selectedConnectionId ||
      !selectedCompanyName ||
      !payload?.connection?.masterSnapshotFresh ||
      !payload.connection.masterSnapshotComplete ||
      !liveMastersReady ||
      !review.lines.some((line) => !line.stockItemName.trim() || !line.purchaseLedgerName.trim())
    ) {
      return;
    }
    const key = [
      selectedConnectionId,
      selectedCompanyName,
      payload.connection.masterSyncRunId ?? "",
      ...review.lines.map((line) => [
        line.lineId, line.description, line.hsn, line.unit, line.stockItemName, line.purchaseLedgerName,
      ].join("|")),
    ].join("::");
    if (automaticLineMasterMatchKeyRef.current === key) return;
    let cancelled = false;
    const snapshotReview = review;
    const timer = window.setTimeout(() => {
      automaticLineMasterMatchKeyRef.current = key;
      setMatchingLineMasters(true);
      setLineMasterMatchError(null);
      void matchTallyPurchaseLineMasters(caseId, {
        connectionId: selectedConnectionId,
        companyName: selectedCompanyName,
        review: snapshotReview,
        liveMasters: liveMasterResultRef.current,
      })
        .then((matches) => {
          if (cancelled) return;
          setLineMasterMatches(matches);
          const directByLine = new Map(matches.map((match) => [match.lineId, match]));
          const hasDirect = matches.some((match) =>
            match.stockItem.matchType === "direct_match" ||
            match.purchaseLedger.matchType === "direct_match"
          );
          if (!hasDirect) return;
          setReview((current) => current ? {
            ...current,
            lines: current.lines.map((line) => {
              const match = directByLine.get(line.lineId);
              if (!match) return line;
              return {
                ...line,
                stockItemName:
                  line.stockItemName ||
                  (match.stockItem.matchType === "direct_match" ? match.stockItem.masterName ?? "" : ""),
                purchaseLedgerName:
                  line.purchaseLedgerName ||
                  (match.purchaseLedger.matchType === "direct_match" ? match.purchaseLedger.masterName ?? "" : ""),
              };
            }),
          } : current);
          setDirty(true);
        })
        .catch((matchError) => {
          if (cancelled) return;
          setLineMasterMatchError(
            matchError instanceof Error ? matchError.message : "Purchase master matching failed."
          );
        })
        .finally(() => {
          if (!cancelled) setMatchingLineMasters(false);
        });
    }, 350);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    caseId, locked, refreshingMasters, payload?.liveMatchingComplete,
    payload?.connection?.masterSnapshotComplete, payload?.connection?.masterSnapshotFresh,
    payload?.connection?.masterSyncRunId, liveMastersReady,
    review, selectedCompanyName, selectedConnectionId,
  ]);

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

  const masterValidationPending =
    !liveMastersReady || refreshingMasters || matchingSupplierLedger || matchingLineMasters;

  const correctionBlockers = useMemo(
    () => masterValidationPending || ["created", "verification_required"].includes(payload?.posting?.status ?? "")
      ? []
      : (payload?.blockers ?? []).filter((issue) => {
          if (issue.scope === "case" || issue.scope === "company") return false;
          if (issue.code === "INVOICE_DATE_REQUIRED" && isValidDateInput(review?.invoiceDate)) return false;
          if (issue.code === "VOUCHER_DATE_REQUIRED" && isValidDateInput(review?.voucherDate)) return false;
          if (
            issue.code === "ROUND_OFF_LEDGER_REQUIRED" &&
            roundOffOptions.some((option) => option.name === review?.roundOffLedgerName)
          ) return false;
          if (issueFieldChanged(issue, payload?.review ?? null, review, ledgerOptions)) return false;
          return true;
        }),
    [masterValidationPending, payload?.blockers, payload?.posting?.status, payload?.review, review, roundOffOptions, ledgerOptions]
  );

  const remainingCorrectionBlockers = useMemo(
    () => correctionBlockers.filter((item) =>
      item.code.startsWith("EWAY_BILL_") ||
      item.code === "POSSIBLE_DUPLICATE_LINE" ||
      !allowedBlockerKeys.includes(`${item.code}:${item.lineId ?? item.scope}`)
    ),
    [allowedBlockerKeys, correctionBlockers]
  );

  const acknowledgementWarnings = useMemo(
    () => (payload?.warnings ?? []).filter((warning) => warning.requiresAcknowledgement),
    [payload?.warnings]
  );
  const acknowledgementWarningKey = acknowledgementWarnings
    .map((warning) => warning.code)
    .sort()
    .join("|");
  useEffect(() => {
    setWarningsAcknowledged(false);
  }, [acknowledgementWarningKey, payload?.posting?.revision]);

  const warningsByScope = useMemo(() => {
    const map = new Map<string, TallyPostingIssue[]>();
    for (const warning of payload?.warnings ?? []) {
      const key = warning.lineId ? `line:${warning.lineId}` : warning.scope;
      map.set(key, [...(map.get(key) ?? []), warning]);
    }
    return map;
  }, [payload?.warnings]);

  const issuesByScope = useMemo(() => {
    const map = new Map<string, TallyPostingIssue[]>();
    for (const issue of correctionBlockers) {
      const key = issue.lineId ? `line:${issue.lineId}` : issue.scope;
      map.set(key, [...(map.get(key) ?? []), issue]);
    }
    return map;
  }, [correctionBlockers]);

  useEffect(() => {
    onValidationStateChange?.({
      blockers: correctionBlockers.map((item) => ({
        ...item,
        targetId: issueAnchor(item),
        overrideKey: `${item.code}:${item.lineId ?? item.scope}`,
      })),
      warnings: (payload?.warnings ?? []).map((item) => ({
        ...item,
        targetId: issueAnchor(item),
        overrideKey: `${item.code}:${item.lineId ?? item.scope}`,
      })),
      checking: masterValidationPending,
    });
  }, [correctionBlockers, masterValidationPending, onValidationStateChange, payload?.warnings]);

  const scopeIssues = useCallback(
    (scope: TallyPostingIssue["scope"], codes?: string[]) =>
      (issuesByScope.get(scope) ?? []).filter((issue) => !codes || codes.includes(issue.code)),
    [issuesByScope]
  );
  const lineIssues = useCallback(
    (lineId: string, codes?: string[]) =>
      (issuesByScope.get(`line:${lineId}`) ?? []).filter((issue) => !codes || codes.includes(issue.code)),
    [issuesByScope]
  );
  const scopeWarnings = useCallback(
    (scope: TallyPostingIssue["scope"]) => warningsByScope.get(scope) ?? [],
    [warningsByScope]
  );
  const lineWarnings = useCallback(
    (lineId: string) => warningsByScope.get(`line:${lineId}`) ?? [],
    [warningsByScope]
  );

  const updateReview = useCallback(<K extends keyof TallyPostingReview>(key: K, value: TallyPostingReview[K]) => {
    discreteEdit.current = key.endsWith("LedgerName");
    editedFields.current.add(key);
    setReview((current) => current ? { ...current, [key]: value } : current);
    if (key === "supplierName" || key === "supplierGstin") {
      setSupplierLedgerMatch(null);
      setSupplierLedgerMatchError(null);
      automaticSupplierMatchKeyRef.current = "";
    }
    setDirty(true);
    setNotice(null);
  }, []);

  async function persistReview(nextReview: TallyPostingReview) {
    if (!selectedConnectionId || !selectedCompanyName || locked || saveInFlight.current) return;
    saveInFlight.current = true;
    discreteEdit.current = false;
    try {
      setSaving(true);
      setError(null);
      setSaveConflict(false);
      const next = await saveTallyPurchasePosting(
        caseId,
        nextReview,
        selectedConnectionId,
        selectedCompanyName,
        withSelectedLiveMasters(liveMasterResultRef.current, nextReview, liveMasterOptionsRef.current),
        payload?.posting?.revision ?? 0,
        !connectionDirty && payload?.supportsLedgerEdits && payload.review === savedReviewRef.current &&
          payload?.posting?.caseId === caseId && payload.posting.connectionId === selectedConnectionId &&
          payload.posting.companyName === selectedCompanyName ? payload.review : null
      );
      const hydrated = withLiveMasterOptions(next);
      savedReviewRef.current = hydrated.review;
      // Edits made while this save ran stay on screen and are saved next.
      // Check before calling setPayload so newer edits aren't paired with stale blockers.
      if (currentReviewRef.current !== nextReview) {
        setPayload((current) => current ? { ...current, posting: hydrated.posting } : hydrated);
        return;
      }
      setPayload(hydrated);
      setSelectedConnectionId(hydrated.selectedConnectionId ?? selectedConnectionId);
      setSelectedCompanyName(hydrated.selectedCompanyName ?? selectedCompanyName);
      setConnectionDirty(false);
      editedFields.current.clear();
      setReview(hydrated.review);
      setDirty(false);
      setNotice(hydrated.readyForApproval
        ? "All changes saved. This voucher is ready to send to Tally."
        : "All changes saved. Complete the highlighted items before approval.");
      if (approval.required) {
        try {
          await approval.refresh();
        } catch {
          // Do not mark a saved voucher as failed if only the approval status refresh failed.
        }
      }
    } catch (saveError) {
      autoSaveFailedReviewRef.current = nextReview;
      const is409 = (saveError as { status?: number })?.status === 409;
      setSaveConflict(is409);
      setError(saveError instanceof Error
        ? `${saveError.message} ${is409 ? "Reload to get the latest saved version." : "Your changes are kept; use Retry."}`
        : "Could not save your changes. Use Retry.");
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  }

  async function handleAdjustmentToggle(
    key: "applyTds194q" | "applyTransportTds" | "applyGstTds" | "tcsReceivable"
  ) {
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
    const existingLine = currentReviewRef.current?.lines[index];
    if (existingLine) editedFields.current.add(`${existingLine.lineId}.${key}`);
    setReview((current) => {
      if (!current) return current;
      return {
        ...current,
        lines: current.lines.map((line, lineIndex) =>
          lineIndex === index ? { ...line, [key]: value } : line
        ),
      };
    });
    setDirty(true);
    setNotice(null);
  }, []);

  const updateGodown = useCallback((index: number, value: string) => {
    currentReviewRef.current?.lines.forEach((line, i) => {
      if (i === index || (value && !line.godownName)) editedFields.current.add(`${line.lineId}.godownName`);
    });
    setReview((current) => {
      if (!current) return current;
      return {
        ...current,
        lines: current.lines.map((line, lineIndex) =>
          lineIndex === index || (value && !line.godownName.trim()) ? { ...line, godownName: value } : line
        ),
      };
    });
    setDirty(true);
    setNotice(null);
  }, []);

  const removeLine = useCallback((index: number) => {
    setReview((current) => {
      if (!current || current.lines.length <= 1) return current;
      return {
        ...current,
        lines: current.lines.filter((_, lineIndex) => lineIndex !== index),
      };
    });
    setDirty(true);
    setNotice(null);
  }, []);

  async function handleSave() {
    if (!review || !selectedConnectionId || !selectedCompanyName || locked) return;
    if (saveConflict) {
      await load(false, selectedConnectionId, true, selectedCompanyName);
      return;
    }
    await persistReview(review);
  }

  async function handleInvoiceSelection(documentId: string) {
    if (!selectedConnectionId || !selectedCompanyName || locked || saving) return;
    invoiceSelectionRevisionRef.current += 1;
    editedFields.current.clear();
    setSelectingInvoiceId(documentId);
    setError(null);
    try {
      const next = await selectTallyPurchaseInvoice(
        caseId,
        documentId,
        selectedConnectionId,
        selectedCompanyName,
        liveMasterResultRef.current
      );
      const hydrated = withLiveMasterOptions(next);
      setPayload(hydrated);
      setReview(hydrated.review);
      setDirty(false);
      setNotice("Purchase invoice selected. Review the accounting before posting.");
      if (hydrated.review && fullLiveMasterResultRef.current) {
        const catalogue = prepareLiveTallyCatalogue(fullLiveMasterResultRef.current, hydrated.review, hydrated.source?.lines);
        liveMasterResultRef.current = catalogue.compactResult;
        liveMasterOptionsRef.current = catalogue.masterOptions;
        const matched = await prepareTallyPurchasePostingFromLive(
          caseId, selectedConnectionId, selectedCompanyName, catalogue.compactResult, true
        );
        const matchedReview = withLiveMasterOptions(matched);
        setPayload(matchedReview);
        setReview(matchedReview.review);
        setDirty(true);
      }
    } catch (selectionError) {
      setError(selectionError instanceof Error ? selectionError.message : "Failed to select the invoice.");
    } finally {
      setSelectingInvoiceId(null);
    }
  }

  async function handleApprovePacket() {
    if (!onApprovePacket || approvingPacket || locked) return;
    try {
      setApprovingPacket(true);
      setError(null);
      if (dirty && review && selectedConnectionId && selectedCompanyName && liveMastersReady && liveMasterResultRef.current) {
        await persistReview(review);
      }
      await onApprovePacket();
      const liveApprovalContext = liveMasterResultRef.current && liveMasterOptionsRef.current && review
        ? prepareLiveTallyApprovalContext(
            liveMasterResultRef.current,
            review,
            liveMasterOptionsRef.current
          )
        : null;
      const next = liveApprovalContext && selectedConnectionId && selectedCompanyName
        ? await prepareTallyPurchasePostingFromLive(
            caseId,
            selectedConnectionId,
            selectedCompanyName,
            liveApprovalContext,
            true
          )
        : await load(
            true,
            selectedConnectionId || null,
            false,
            selectedCompanyName || null
          );
      if (!next) return;
      const hydrated = withLiveMasterOptions(next);
      setPayload(hydrated);
      setReview(hydrated.review);
      setSelectedConnectionId(hydrated.selectedConnectionId ?? selectedConnectionId);
      setSelectedCompanyName(hydrated.selectedCompanyName ?? selectedCompanyName);
      setNotice("Packet approved. The Purchase voucher can now be sent to Tally.");
    } catch (approvalError) {
      setError(
        approvalError instanceof Error
          ? approvalError.message
          : "Could not approve the packet."
      );
    } finally {
      setApprovingPacket(false);
    }
  }

  const handleRefreshMasters = useCallback(async (automatic = false) => {
    const connection = payload?.connection;
    if (!connection?.id || !connection.companyName) return;
    try {
      setRefreshingMasters(true);
      setError(null);
      setNotice(automatic
        ? `Reading the latest data from ${connection.companyName}…`
        : "Reading live company data from Tally…");
      const liveMasters = await runCashDiscountLiveRequest({
        connectionId: connection.id,
        companyName: connection.companyName,
        operation: "ledger_masters",
        payload: {
          moduleName: "purchase",
          persist: false,
          requireFresh: true,
          requestedMasterTypes: ["ledger", "group", "stock_item", "unit", "gst_ledger", "tax_ledger"],
          includeInventoryLocations: true,
        },
        onProgress: (message) => setNotice(message),
      });
      const liveCatalogue = prepareLiveTallyCatalogue(liveMasters, currentReviewRef.current ?? review, payload?.source?.lines);
      fullLiveMasterResultRef.current = liveMasters;
      liveMasterResultRef.current = liveCatalogue.compactResult;
      liveMasterOptionsRef.current = liveCatalogue.masterOptions;
      const prepared = await prepareTallyPurchasePostingFromLive(
        caseId,
        connection.id,
        connection.companyName,
        liveCatalogue.compactResult
      );
      const hydrated = withLiveMasterOptions(prepared);
      setPayload(hydrated);
      applyPreparedReview(hydrated.review);
      setSupplierLedgerMatch(hydrated.supplierLedgerMatch ?? null);
      setLineMasterMatches(hydrated.lineMasterMatches ?? []);
      setLiveMastersReady(true);
      setNotice("Latest company data loaded from Tally.");
    } catch (refreshError) {
      setError(refreshError instanceof Error ? refreshError.message : "Could not refresh data from Tally.");
    } finally {
      setRefreshingMasters(false);
    }
  }, [caseId, payload?.connection, payload?.source?.lines, review, withLiveMasterOptions]);

  useEffect(() => {
    onRefreshReady?.(() => handleRefreshMasters(false));
    return () => onRefreshReady?.(() => Promise.resolve());
  }, [handleRefreshMasters, onRefreshReady]);

  const handleOpenSource = useCallback(async () => {
    if (!payload?.sourceFileId) return;
    try {
      const result = await fetchCaseFileSignedUrl(caseId, payload.sourceFileId);
      window.open(result.signedUrl, "_blank", "noopener,noreferrer");
    } catch (sourceError) {
      setError(sourceError instanceof Error ? sourceError.message : "Failed to open source invoice.");
    }
  }, [caseId, payload?.sourceFileId]);

  const hasUnsavedChanges = dirty || connectionDirty;
  const canSave = Boolean(
    review &&
    selectedConnectionId &&
    selectedCompanyName &&
    liveMastersReady &&
    Boolean(liveMasterResultRef.current) &&
    !locked &&
    !selectingInvoiceId &&
    !refreshingMasters &&
    (hasUnsavedChanges || !payload?.posting)
  );
  currentReviewRef.current = review;

  useEffect(() => {
    if (!(hasUnsavedChanges || !payload?.posting) || !canSave || saving || !review) return;
    if (autoSaveFailedReviewRef.current === review) return;
    const timer = window.setTimeout(() => { void persistReview(review); }, discreteEdit.current ? 0 : 800);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [review, hasUnsavedChanges, canSave, saving, payload?.posting]);

  const connection = payload?.connection;
  const connectionReadable = Boolean(
    connection?.bridgeConnected &&
      connection.tallyReachable &&
      connection.companyLoaded &&
      !connection.heartbeatStale
  );
  const mastersNeedSync = Boolean(
    connectionReadable &&
      connection?.id &&
      connection.companyName &&
      (!connection.masterSnapshotFresh || !connection.masterSnapshotComplete)
  );
  const deterministicMastersLoading = refreshingMasters && !liveMastersReady;
  const masterSelectionDisabled = locked || deterministicMastersLoading;
  const selectedMatchesActive = Boolean(
    connectionReadable &&
      connection?.companyName &&
      connection.activeCompanyName &&
      connection.companyName.trim().toLowerCase() ===
        connection.activeCompanyName.trim().toLowerCase()
  );
  const tallyReviewRefreshing = refreshingMasters;
  const staleMastersBlocking = Boolean(
    payload?.blockers.some((blocker) =>
      blocker.code === "TALLY_MASTERS_STALE" &&
      !allowedBlockerKeys.includes(`${blocker.code}:${blocker.lineId ?? blocker.scope}`)
    )
  );
  const allBlockersAllowed = Boolean(
    payload?.blockers.length && payload.blockers.every((blocker) =>
      !blocker.code.startsWith("EWAY_BILL_") &&
      blocker.code !== "POSSIBLE_DUPLICATE_LINE" &&
      allowedBlockerKeys.includes(`${blocker.code}:${blocker.lineId ?? blocker.scope}`)
    )
  );
  const effectivelyReadyForApproval = Boolean(payload?.readyForApproval || allBlockersAllowed);
  const canApprove = Boolean(
    effectivelyReadyForApproval &&
    payload?.posting &&
    !hasUnsavedChanges &&
    !postingLocked &&
    (!approval.enabled || canAccess(approval.snapshot, "purchases.post")) &&
    (!approval.required || (!approval.loading && !approval.error && approval.workflow?.state === "approved")) &&
    !tallyReviewRefreshing &&
    connectionReadable &&
    selectedMatchesActive
  );
  const canOpenConfirmation = canApprove || Boolean(
    hasUnsavedChanges && canSave && !connectionDirty && !approval.required &&
    (!approval.enabled || canAccess(approval.snapshot, "purchases.post")) &&
    connectionReadable && selectedMatchesActive
  );

  async function handleApproveAndQueue() {
    if (
      queueingRef.current ||
      !effectivelyReadyForApproval ||
      dirty ||
      connectionDirty ||
      postingLocked ||
      (approval.enabled && !canAccess(approval.snapshot, "purchases.post")) ||
      (approval.required && approval.workflow?.state !== "approved") ||
      refreshingMasters ||
      (acknowledgementWarnings.length > 0 && !warningsAcknowledged)
    ) {
      return;
    }
    queueingRef.current = true;
    try {
      setQueueing(true);
      setError(null);
      if (!selectedConnectionId || !selectedCompanyName) {
        throw new Error("Select the active Tally company before posting.");
      }
      if (!liveMasterResultRef.current || !liveMasterOptionsRef.current || !review) {
        throw new Error("Refresh the live Tally data once before posting.");
      }
      const approvalContext = prepareLiveTallyApprovalContext(
        liveMasterResultRef.current,
        review,
        liveMasterOptionsRef.current
      );
      setNotice("Validating the selected masters and sending to Tally…");
      const next = await approveAndQueueTallyPurchasePosting(
        caseId,
        acknowledgementWarnings.map((warning) => warning.code),
        allowedBlockerKeys,
        selectedConnectionId,
        selectedCompanyName,
        approvalContext,
        approval.required ? approval.workflow?.revision : undefined,
        payload?.posting?.revision
      );
      const hydrated = withLiveMasterOptions(next);
      setPayload(hydrated);
      setReview(hydrated.review);
      setDirty(false);
      setConnectionDirty(false);
      setConfirmOpen(false);
      setNotice(
        postingProgressMessage(
          hydrated.posting?.status,
          hydrated.posting?.verificationResult?.verificationStatus,
          hydrated.posting?.tallyMasterId
        ) || "Voucher approved. Preparing the Tally command…"
      );
    } catch (queueError) {
      setError(queueError instanceof Error ? queueError.message : "Could not send the Purchase voucher to Tally.");
    } finally {
      queueingRef.current = false;
      setQueueing(false);
    }
  }

  async function handleVerifyExisting() {
    if (!payload?.posting || payload.posting.status !== "verification_required" || queueingRef.current) return;
    queueingRef.current = true;
    try {
      setQueueing(true);
      setError(null);
      setNotice("Checking Tally for the previously issued voucher…");
      const next = await verifyExistingTallyPurchaseVoucher(
        caseId,
        payload.posting.connectionId,
        payload.posting.companyName
      );
      const hydrated = withLiveMasterOptions(next);
      setPayload(hydrated);
      setReview(hydrated.review);
      setNotice("Read-only verification queued. Kalika will not create another voucher.");
    } catch (verificationError) {
      setError(verificationError instanceof Error ? verificationError.message : "Could not verify the existing voucher.");
    } finally {
      queueingRef.current = false;
      setQueueing(false);
    }
  }

  // Live calculation derived from the current review & shared purchase-voucher math.
  const derived = useMemo(() => {
    if (!payload || !review) return null;
    const deductionSettings = payload.accountingSettings;
    const supplierState = review.supplierGstin.match(/^\d{2}/)?.[0] ?? null;
    const buyerState = (review.buyerGstin || payload.connection?.companyGstin || "").match(/^\d{2}/)?.[0] ?? null;
    const localTaxMode = supplierState && buyerState
      ? (supplierState === buyerState ? "cgst_sgst" as const : "igst" as const)
      : "unknown" as const;

    const scrapGstTds = calculateScrapGstTds({
      enabled: deductionSettings.gstTdsEnabled,
      applied: review.applyGstTds,
      taxMode: localTaxMode,
      invoiceDate: review.invoiceDate,
      supplierGstin: review.supplierGstin,
      buyerGstin: review.buyerGstin || payload.connection?.companyGstin || "",
      lines: review.lines.map((line) => ({ hsn: line.hsn, taxableAmount: line.taxableAmount })),
      printedCgstTdsAmount: payload.source?.invoiceCgstTdsAmount ?? "",
      printedSgstTdsAmount: payload.source?.invoiceSgstTdsAmount ?? "",
      printedIgstTdsAmount: payload.source?.invoiceIgstTdsAmount ?? "",
    });

    const sourceWithholdingAmount = [
      payload.source?.invoiceTds194qAmount?.trim() ? Number(payload.calculation?.tds194qAmount || 0) : 0,
      payload.source?.invoiceTransportTdsAmount?.trim() ? Number(payload.calculation?.transportTdsAmount || 0) : 0,
      payload.source?.invoiceCgstTdsAmount?.trim() ? Number(scrapGstTds.cgstTdsAmount || 0) : 0,
      payload.source?.invoiceSgstTdsAmount?.trim() ? Number(scrapGstTds.sgstTdsAmount || 0) : 0,
      payload.source?.invoiceIgstTdsAmount?.trim() ? Number(scrapGstTds.igstTdsAmount || 0) : 0,
    ].reduce((total, amount) => total + (Number.isFinite(amount) ? amount : 0), 0);

    const liveCoreCalculation = calculatePurchaseVoucher({
      taxMode: localTaxMode,
      defaultGstRate: review.gstRate,
      lines: review.lines.map((line) => ({
        lineId: line.lineId,
        taxableAmount: line.taxableAmount,
        taxRate: line.taxRate || review.gstRate,
      })),
      freightAmount: review.freightAmount,
      freightGstRate: review.freightGstRate,
      invoiceGstAmount: payload.source?.invoiceTaxAmount ?? "",
      invoiceTotal: review.invoiceTotal,
      invoiceWithholdingAmount: String(sourceWithholdingAmount),
      sourceRoundOffAmount: payload.source?.invoiceRoundOffAmount ?? "",
      confirmedRoundOffAmount: review.roundOffAmount,
      tcsAmount: review.tcsReceivable ? review.tcsAmount : "0",
      tds194qEnabled: deductionSettings.purchaseGoodsTdsEnabled && review.applyTds194q,
      tds194qBasisAmount: review.tds194qBasisAmount,
      tds194qRate: review.tds194qRate,
      tds194qRounding: review.tds194qRounding,
      transportTdsEnabled: deductionSettings.transporterTdsEnabled && review.applyTransportTds,
      sourceTransportTdsAmount: payload.source?.invoiceTransportTdsAmount ?? "",
      transportTdsRate: review.transportTdsRate,
      cgstTdsAmount: scrapGstTds.cgstTdsAmount,
      sgstTdsAmount: scrapGstTds.sgstTdsAmount,
      igstTdsAmount: scrapGstTds.igstTdsAmount,
    });

    const calculation = payload.calculation
      ? {
          ...payload.calculation,
          ...liveCoreCalculation,
          taxMode: localTaxMode,
          supplierStateCode: supplierState,
          buyerStateCode: buyerState,
          gstRate: review.gstRate,
          tds194qRounding: review.tds194qRounding,
          gstTdsRate: scrapGstTds.gstTdsRate,
          gstTdsBasisAmount: scrapGstTds.gstTdsBasisAmount,
          gstTdsAutomatic: scrapGstTds.gstTdsAutomatic,
          scrapGstTdsEligible: scrapGstTds.scrapGstTdsEligible,
        }
      : null;

    const itemValuesReady = areLineValuesReady(review.lines);
    const calculationReady = Boolean(
      calculation &&
        itemValuesReady &&
        calculation.taxMode !== "unknown" &&
        Number(review.gstRate) > 0 &&
        Number(calculation.basicAmount) > 0
    );
    const purchaseGoodsTdsActive = deductionSettings.purchaseGoodsTdsEnabled && review.applyTds194q;
    const tds194qBasisPreview = Number(review.tds194qBasisAmount || calculation?.basicAmount || 0);
    const tds194qAmountPreview = Number(calculation?.tds194qAmount || 0);
    const cgstTdsActive = Number(calculation?.cgstTdsAmount || 0) > 0;
    const sgstTdsActive = Number(calculation?.sgstTdsAmount || 0) > 0;
    const igstTdsActive = Number(calculation?.igstTdsAmount || 0) > 0;
    const transporterTdsActive = deductionSettings.transporterTdsEnabled && review.applyTransportTds;
    const gstTdsOnWithoutAmount = Boolean(
      deductionSettings.gstTdsEnabled &&
        review.applyGstTds &&
        calculation &&
        !cgstTdsActive &&
        !sgstTdsActive &&
        !igstTdsActive
    );
    const invoiceFreightPresent = Number(payload.source?.invoiceFreightAmount) > 0;
    const showFreight =
      invoiceFreightPresent ||
      Number(review.freightAmount) > 0 ||
      scopeIssues("tax", ["FREIGHT_LEDGER_REQUIRED", "FREIGHT_GST_RATE_REQUIRED"]).length > 0;
    const tallyRoundOff = Number(calculation?.roundOffAmount || 0);
    const showRoundOff = tallyRoundOff !== 0;
    const signedRoundOff = `${tallyRoundOff > 0 ? "+" : "−"} ${money(String(Math.abs(tallyRoundOff)))}`;
    const reviewedTcsValue = parseNumericInput(review.tcsAmount);
    const liveTcsAmount = review.tcsReceivable && reviewedTcsValue !== null ? Math.abs(reviewedTcsValue) : 0;
    const liveCalculatedInvoiceTotal = Number(calculation?.calculatedInvoiceTotal || 0);
    const liveCalculatedPayable = Number(calculation?.calculatedPayable || 0);
    const liveWithholdingTotal = Number(calculation?.totalWithholdingAmount || 0);
    const liveTotalDifference = Number(calculation?.totalDifference || 0);
    const applicableTaxOptions =
      calculation?.taxMode === "cgst_sgst"
        ? [...rankedLedgerRoles.cgst.options, ...rankedLedgerRoles.sgst.options]
        : calculation?.taxMode === "igst"
          ? rankedLedgerRoles.igst.options
          : [];
    const missingApplicableTaxMasters =
      connectionReadable &&
      !mastersNeedSync &&
      (calculation?.taxMode === "cgst_sgst"
        ? rankedLedgerRoles.cgst.options.length === 0 || rankedLedgerRoles.sgst.options.length === 0
        : calculation?.taxMode === "igst"
          ? applicableTaxOptions.length === 0
          : false);

    return {
      deductionSettings,
      calculation,
      calculationReady,
      purchaseGoodsTdsActive,
      tds194qBasisPreview,
      tds194qAmountPreview,
      cgstTdsActive,
      sgstTdsActive,
      igstTdsActive,
      transporterTdsActive,
      gstTdsOnWithoutAmount,
      showFreight,
      tallyRoundOff,
      showRoundOff,
      signedRoundOff,
      liveTcsAmount,
      liveCalculatedInvoiceTotal,
      liveCalculatedPayable,
      liveWithholdingTotal,
      liveTotalDifference,
      missingApplicableTaxMasters,
    };
  }, [connectionReadable, mastersNeedSync, payload, rankedLedgerRoles, review, scopeIssues]);

  const masterContext = useMemo(
    () => ({
      companyName: connection?.companyName ?? selectedCompanyName,
      syncedAt: connection?.masterSyncedAt,
      syncing: deterministicMastersLoading,
    }),
    [connection?.companyName, connection?.masterSyncedAt, deterministicMastersLoading, selectedCompanyName]
  );

  return {
    payload,
    approval,
    review,
    selectedConnectionId,
    selectedCompanyName,
    state,
    error,
    saveConflict,
    notice,
    saving,
    selectingInvoiceId,
    approvingPacket,
    queueing,
    refreshingMasters,
    liveMastersReady,
    confirmOpen,
    setConfirmOpen,
    warningsAcknowledged,
    setWarningsAcknowledged,
    editingGstRate,
    setEditingGstRate,
    supplierLedgerMatch,
    matchingSupplierLedger,
    supplierLedgerMatchError,
    lineMasterMatches,
    matchingLineMasters,
    lineMasterMatchError,
    readTimes,
    editedFields,
    locked,
    postingLocked,
    hasUnsavedChanges,
    canSave,
    canApprove,
    canOpenConfirmation,
    effectivelyReadyForApproval,
    staleMastersBlocking,
    tallyReviewRefreshing,
    masterValidationPending,
    masterSelectionDisabled,
    mastersNeedSync,
    masterContext,
    ledgerOptions,
    stockItemOptions,
    godownOptions,
    supplierLedgerOptions,
    rankedLedgerRoles,
    tds194qOptions,
    transportTdsOptions,
    cgstTdsOptions,
    sgstTdsOptions,
    igstTdsOptions,
    tcsOptions,
    roundOffOptions,
    correctionBlockers,
    remainingCorrectionBlockers,
    acknowledgementWarnings,
    derived,
    load,
    scopeIssues,
    lineIssues,
    scopeWarnings,
    lineWarnings,
    updateReview,
    updateLine,
    updateGodown,
    removeLine,
    handleAdjustmentToggle,
    handleSave,
    handleInvoiceSelection,
    handleApprovePacket,
    handleApproveAndQueue,
    handleVerifyExisting,
    handleRefreshMasters,
    handleOpenSource,
  };
}
