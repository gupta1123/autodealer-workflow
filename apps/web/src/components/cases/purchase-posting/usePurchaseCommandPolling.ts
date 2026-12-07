"use client";

import { useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react";
import { canAccess } from "@autodealer/shared/lib/access";
import type { usePurchaseApproval } from "@/components/access/PurchaseApprovalControls";
import {
  approveAndQueueTallyPurchasePosting,
  fetchTallyPurchasePosting,
  prepareLiveTallyApprovalContext,
  verifyExistingTallyPurchaseVoucher,
  waitForTallyCommand,
  type TallyPostingIssue,
  type TallyPostingResponse,
  type TallyPostingReview,
} from "@/lib/tally-purchase-posting";
import {
  postingProgressMessage,
  purchasePostingFailureMessage,
  purchaseStageMessage,
} from "./formatters";

export type UsePurchaseCommandPollingArgs = {
  caseId: string;
  approval: ReturnType<typeof usePurchaseApproval>;
  payload: TallyPostingResponse | null;
  review: TallyPostingReview | null;
  selectedConnectionId: string;
  selectedCompanyName: string;
  dirty: boolean;
  connectionDirty: boolean;
  postingLocked: boolean;
  refreshingMasters: boolean;
  effectivelyReadyForApproval: boolean;
  allowedBlockerKeys: string[];
  acknowledgementWarnings: TallyPostingIssue[];
  warningsAcknowledged: boolean;
  liveMasterResultRef: MutableRefObject<unknown>;
  liveMasterOptionsRef: MutableRefObject<TallyPostingResponse["masterOptions"] | null>;
  withLiveMasterOptions: (next: TallyPostingResponse) => TallyPostingResponse;
  load: (quiet?: boolean, connectionId?: string | null, replaceReview?: boolean, companyName?: string | null) => Promise<TallyPostingResponse | null>;
  setPayload: Dispatch<SetStateAction<TallyPostingResponse | null>>;
  setReview: Dispatch<SetStateAction<TallyPostingReview | null>>;
  setDirty: Dispatch<SetStateAction<boolean>>;
  setConnectionDirty: Dispatch<SetStateAction<boolean>>;
  setConfirmOpen: Dispatch<SetStateAction<boolean>>;
  setError: Dispatch<SetStateAction<string | null>>;
  setNotice: Dispatch<SetStateAction<string | null>>;
  setReadTimes: Dispatch<SetStateAction<Record<string, number>>>;
};

export function usePurchaseCommandPolling(args: UsePurchaseCommandPollingArgs) {
  const {
    caseId, approval, payload, review, selectedConnectionId, selectedCompanyName,
    dirty, connectionDirty, postingLocked, refreshingMasters, effectivelyReadyForApproval,
    allowedBlockerKeys, acknowledgementWarnings, warningsAcknowledged,
    liveMasterResultRef, liveMasterOptionsRef, withLiveMasterOptions, load,
    setPayload, setReview, setDirty, setConnectionDirty, setConfirmOpen, setError, setNotice, setReadTimes,
  } = args;

  const [queueing, setQueueing] = useState(false);
  const queueingRef = useRef(false);
  const lastPostingStatusRef = useRef<string | null>(null);

  useEffect(() => { lastPostingStatusRef.current = null; }, [caseId]);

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
          try {
            const terminal = await waitForTallyCommand(connectionId, commandId, {
              attempts: 1,
              intervalMs: Math.min(1500 + pollAttempt * 500, 4000),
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
            if (!terminal || cancelled) continue;

            if (runStartedAt !== null) {
              setReadTimes((t) => ({ ...t, "Posting command": Date.now() - runStartedAt! }));
            }
            if (terminal.status !== "succeeded") {
              const saved = await fetchTallyPurchasePosting(caseId, connectionId, payload?.selectedCompanyName).catch(() => null);
              if (cancelled) return;
              if (saved?.posting?.status === "verification_required" || saved?.posting?.status === "created") {
                setPayload((cur) => cur ? { ...cur, posting: saved.posting } : withLiveMasterOptions(saved));
                setNotice(null);
                return;
              }
              const failureMessage = purchasePostingFailureMessage(terminal.error, terminal.result);
              setPayload((cur) => cur?.posting ? {
                ...cur,
                posting: {
                  ...cur.posting,
                  status: saved?.posting?.status ?? "failed",
                  lastError: failureMessage,
                  updatedAt: terminal.updatedAt ?? cur.posting.updatedAt,
                },
              } : cur);
              setNotice(null);
              setError(failureMessage);
              return;
            }
            const result = terminal.result ?? {};
            if (result.verificationOnly === true) {
              await load(true, connectionId, false, payload?.selectedCompanyName);
              setError(null);
              setNotice(result.verifiedAbsent === true
                ? "No matching voucher was found. The approved purchase can now be sent again safely."
                : "The existing Purchase voucher was found and verified in Tally.");
              return;
            }
            const textResult = (key: string) => typeof result[key] === "string" && result[key].trim() ? result[key].trim() : null;
            setPayload((cur) => cur?.posting ? {
              ...cur,
              blockers: [],
              warnings: [],
              readyForApproval: true,
              posting: {
                ...cur.posting,
                status: "created",
                tallyVoucherNumber: textResult("voucherNumber") ?? cur.posting.tallyVoucherNumber,
                tallyMasterId: textResult("masterId") ?? cur.posting.tallyMasterId,
                tallyGuid: textResult("guid") ?? cur.posting.tallyGuid,
                tallyCreatedAt: terminal.completedAt ?? cur.posting.tallyCreatedAt,
                verifiedAt: terminal.completedAt ?? cur.posting.verifiedAt,
                verificationResult: { verificationStatus: textResult("verificationStatus") ?? "verified" },
                lastError: null,
                updatedAt: terminal.updatedAt ?? cur.posting.updatedAt,
              },
            } : cur);
            setError(null);
            setNotice("Purchase voucher created and verified in Tally.");
            return;
          } catch {
            consecutiveErrors += 1;
            if (consecutiveErrors >= 5) {
              if (!cancelled) fallbackTimer = window.setTimeout(() => void load(true, connectionId, false, payload?.selectedCompanyName), 5000);
              return;
            }
            await new Promise((r) => window.setTimeout(r, Math.min(2000 * consecutiveErrors, 8000)));
          }
        }
      })();
    } else {
      fallbackTimer = window.setTimeout(() => void load(true, connectionId, false, payload?.selectedCompanyName), 3000);
    }

    return () => {
      cancelled = true;
      if (fallbackTimer !== null) window.clearTimeout(fallbackTimer);
    };
  }, [caseId, load, payload?.posting?.commandId, payload?.posting?.status, payload?.selectedCompanyName, payload?.selectedConnectionId, setError, setNotice, setPayload, setReadTimes, withLiveMasterOptions]);

  useEffect(() => {
    const status = payload?.posting?.status ?? null;
    const prev = lastPostingStatusRef.current;
    lastPostingStatusRef.current = status;
    if (!status || !prev || status === prev) return;
    if (status === "failed") {
      setNotice(null);
      setError(purchasePostingFailureMessage(payload?.posting?.lastError, payload?.posting?.verificationResult));
      return;
    }
    const msg = postingProgressMessage(status, payload?.posting?.verificationResult?.verificationStatus, payload?.posting?.tallyMasterId);
    if (msg) { setError(null); setNotice(msg); }
  }, [payload?.posting?.lastError, payload?.posting?.status, payload?.posting?.tallyMasterId, payload?.posting?.verificationResult, setError, setNotice]);

  async function handleApproveAndQueue() {
    if (
      queueingRef.current || !effectivelyReadyForApproval || dirty || connectionDirty || postingLocked ||
      (approval.enabled && !canAccess(approval.snapshot, "purchases.post")) ||
      (approval.required && approval.workflow?.state !== "approved") ||
      refreshingMasters || (acknowledgementWarnings.length > 0 && !warningsAcknowledged)
    ) return;
    queueingRef.current = true;
    try {
      setQueueing(true);
      setError(null);
      if (!selectedConnectionId || !selectedCompanyName) throw new Error("Select the active Tally company before posting.");
      if (!liveMasterResultRef.current || !liveMasterOptionsRef.current || !review) throw new Error("Refresh the live Tally data once before posting.");
      const approvalContext = prepareLiveTallyApprovalContext(liveMasterResultRef.current, review, liveMasterOptionsRef.current);
      setNotice("Validating the selected masters and sending to Tally…");
      const next = await approveAndQueueTallyPurchasePosting(
        caseId, acknowledgementWarnings.map((w) => w.code), allowedBlockerKeys,
        selectedConnectionId, selectedCompanyName, approvalContext,
        approval.required ? approval.workflow?.revision : undefined, payload?.posting?.revision
      );
      const hydrated = withLiveMasterOptions(next);
      setPayload(hydrated);
      setReview(hydrated.review);
      setDirty(false);
      setConnectionDirty(false);
      setConfirmOpen(false);
      setNotice(postingProgressMessage(hydrated.posting?.status, hydrated.posting?.verificationResult?.verificationStatus, hydrated.posting?.tallyMasterId) || "Voucher approved. Preparing the Tally command…");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not send the Purchase voucher to Tally.");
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
      const next = await verifyExistingTallyPurchaseVoucher(caseId, payload.posting.connectionId, payload.posting.companyName);
      const hydrated = withLiveMasterOptions(next);
      setPayload(hydrated);
      setReview(hydrated.review);
      setNotice("Read-only verification queued. Kalika will not create another voucher.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not verify the existing voucher.");
    } finally {
      queueingRef.current = false;
      setQueueing(false);
    }
  }

  return { queueing, handleApproveAndQueue, handleVerifyExisting };
}
