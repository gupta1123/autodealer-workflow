"use client";

import { memo, useMemo, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Loader2,
  PackageSearch,
  Search,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  isPurchaseWithholdingOption,
  searchPurchaseMasterOptions,
  selectedMasterOption,
  type PurchaseWithholdingRole,
} from "@/lib/purchase-master-performance";
import type {
  TallyMasterOption,
  TallyPostingIssue,
} from "@/lib/tally-purchase-posting";
import { closingBalanceLabel, formatDateTime } from "./formatters";

export const inputClass =
  "h-10 w-full rounded-lg border border-slate-200 bg-white px-3 text-sm text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500";

export type MasterContextProps = {
  companyName: string;
  syncedAt?: string | null;
  syncing?: boolean;
};

export function FieldIssues({ issues, onUse }: { issues?: TallyPostingIssue[]; onUse?: (value: string) => void }) {
  if (!issues?.length) return null;
  return (
    <div className="space-y-1">
      {issues.map((issue) => (
        <p className="text-[11px] leading-4 text-rose-600" key={issue.code}>
          {issue.message}
          {issue.suggestion && onUse ? (
            <button
              className="ml-1.5 rounded border border-emerald-300 bg-emerald-50 px-1.5 py-0.5 font-semibold text-emerald-800 hover:bg-emerald-100"
              onClick={() => onUse(issue.suggestion!)}
              type="button"
            >
              Use {issue.suggestion}
            </button>
          ) : null}
        </p>
      ))}
    </div>
  );
}

export function ReviewWarnings({ warnings }: { warnings?: TallyPostingIssue[] }) {
  if (!warnings?.length) return null;
  return (
    <div className="space-y-2">
      {warnings.map((warning, index) => (
        <div
          className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 text-xs text-amber-900"
          key={`${warning.code}:${warning.lineId ?? index}`}
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
          <div>
            <strong className="block">{warning.label}</strong>
            <span className="mt-0.5 block leading-5 text-amber-800">{warning.message}</span>
          </div>
        </div>
      ))}
    </div>
  );
}

export function Field({
  id,
  label,
  value,
  onChange,
  type = "text",
  disabled = false,
  issues,
  sourceValue,
  compact = false,
  hideLabel = false,
}: {
  id?: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  disabled?: boolean;
  issues?: TallyPostingIssue[];
  sourceValue?: string | null;
  compact?: boolean;
  hideLabel?: boolean;
}) {
  const sourceChanged = Boolean(
    sourceValue &&
      sourceValue.trim() &&
      sourceValue.trim() !== value.trim()
  );
  return (
    <label className={`scroll-mt-24 ${hideLabel ? "block" : compact ? "space-y-1" : "space-y-1.5"}`} id={id}>
      {!hideLabel ? (
        <span className={`flex items-center justify-between gap-2 font-medium text-slate-600 ${compact ? "text-[11px]" : "text-xs"}`}>
          <span>{label}</span>
          {sourceChanged ? (
            <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-amber-700">
              Edited
            </span>
          ) : null}
        </span>
      ) : null}
      <input
        aria-label={hideLabel ? label : undefined}
        aria-invalid={Boolean(issues?.length)}
        className={`${
          compact
            ? "h-8 w-full rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-900 outline-none transition placeholder:text-slate-400 focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500"
            : inputClass
        } ${issues?.length ? "border-rose-300 focus:border-rose-400 focus:ring-rose-100" : ""}`}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
        type={type}
        value={value}
      />
      {sourceChanged ? (
        <p className="truncate text-[10px] leading-4 text-slate-400" title={sourceValue ?? ""}>
          Extracted: {sourceValue}
        </p>
      ) : null}
      <FieldIssues issues={issues} />
    </label>
  );
}

export function useWithholdingOptions(options: TallyMasterOption[], role: PurchaseWithholdingRole, current?: string) {
  const eligible = useMemo(() => options.filter((option) => isPurchaseWithholdingOption(option, role)), [options, role]);
  return useMemo(() => {
    const selected = current ? selectedMasterOption(options, current) : null;
    if (selected && !isPurchaseWithholdingOption(selected, role)) return [...eligible, selected];
    return eligible.length ? eligible : options;
  }, [current, eligible, options, role]);
}

export const MasterCombobox = memo(function MasterCombobox({
  id,
  label,
  value,
  options,
  onChange,
  disabled = false,
  placeholder = "Select from Tally",
  issues,
  companyName,
  syncedAt,
  syncing = false,
  compact = false,
  hideLabel = false,
  hideSourceBadge = false,
  sourceHint,
  emptyMessage = "No matching option was returned by Tally.",
  suggestedNames = [],
  suggestedLabel = "Suggested",
}: {
  id?: string;
  label: string;
  value: string;
  options: TallyMasterOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  placeholder?: string;
  issues?: TallyPostingIssue[];
  companyName: string;
  syncedAt?: string | null;
  syncing?: boolean;
  compact?: boolean;
  hideLabel?: boolean;
  hideSourceBadge?: boolean;
  sourceHint?: string;
  emptyMessage?: string;
  suggestedNames?: string[];
  suggestedLabel?: string;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const selected = useMemo(() => selectedMasterOption(options, value), [options, value]);
  const visibleState = useMemo(
    () => open ? searchPurchaseMasterOptions(options, suggestedNames, search) : { visibleOptions: [], hasMore: false },
    [open, options, search, suggestedNames]
  );
  const visibleOptions = useMemo(() => {
    const current = visibleState.visibleOptions;
    if (search.trim() || !selected || current.some((option) => option.id === selected.id)) {
      return current;
    }
    return [selected, ...current.slice(0, 79)];
  }, [search, selected, visibleState.visibleOptions]);

  const detail = (option: TallyMasterOption) =>
    option.type === "ledger"
      ? [option.groupPath || option.parent, closingBalanceLabel(option)].filter(Boolean)
      : [
          option.groupPath || option.parent,
          option.hsnCode ? `HSN ${option.hsnCode}` : null,
          option.unitName ? `Unit ${option.unitName}` : null,
          option.taxRate !== null ? `${option.taxRate}%` : null,
        ].filter(Boolean);
  const optionTags = (option: TallyMasterOption) =>
    option.type === "ledger"
      ? [closingBalanceLabel(option)].filter(Boolean)
      : [
          option.hsnCode ? `HSN ${option.hsnCode}` : null,
          option.unitName ? `Unit ${option.unitName}` : null,
          option.taxRate !== null ? `${option.taxRate}%` : null,
        ].filter(Boolean);
  const suggestedNameSet = useMemo(
    () => new Set(suggestedNames.map((name) => name.trim().toLowerCase())),
    [suggestedNames]
  );

  return (
    <div className={`scroll-mt-24 ${compact ? `w-full max-w-[280px] ${hideLabel ? "" : "space-y-1"}` : "space-y-1.5"}`} id={id}>
      {!hideLabel ? (
        <span className={`flex items-center justify-between gap-2 font-medium text-slate-600 ${compact ? "text-[11px]" : "text-xs"}`}>
          <span>{label}</span>
          {!hideSourceBadge ? (
            <span className={`${compact ? "text-[8px]" : "text-[9px]"} font-semibold uppercase tracking-wide text-emerald-700`}>
              From Tally
            </span>
          ) : null}
        </span>
      ) : null}
      <Popover
        onOpenChange={(nextOpen) => {
          setOpen(nextOpen);
          if (!nextOpen) setSearch("");
        }}
        open={open}
      >
        <PopoverTrigger asChild>
          <button
            aria-label={hideLabel ? label : undefined}
            aria-expanded={open}
            className={`${compact
              ? "w-full rounded-lg border border-slate-200 bg-white px-2.5 text-xs text-slate-900 outline-none transition focus:border-emerald-500 focus:ring-2 focus:ring-emerald-100 disabled:cursor-not-allowed disabled:bg-slate-50 disabled:text-slate-500"
              : inputClass
            } flex h-auto items-center justify-between text-left ${
              compact ? "min-h-8 gap-2 py-1.5" : "min-h-10 gap-3 py-2"
            } ${
              issues?.length || (!disabled && value && !selected)
                ? "border-rose-300 focus:border-rose-400 focus:ring-rose-100"
                : ""
            }`}
            disabled={disabled}
            type="button"
          >
            <span className="min-w-0 flex-1">
              <span className={`block truncate ${value ? "font-medium text-slate-900" : "text-slate-400"}`}>
                {value || (syncing ? "Refreshing Tally data…" : placeholder)}
              </span>
              {selected && detail(selected).length > 0 ? (
                <span className={`${compact ? "text-[9px]" : "text-[10px]"} mt-0.5 block truncate text-slate-400`}>
                  {detail(selected).join(" · ")}
                </span>
              ) : null}
            </span>
            {syncing ? (
              <Loader2 className={`${compact ? "h-3.5 w-3.5" : "h-4 w-4"} shrink-0 animate-spin text-emerald-600`} />
            ) : (
              <ChevronDown className={`${compact ? "h-3.5 w-3.5" : "h-4 w-4"} shrink-0 text-slate-400`} />
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          collisionPadding={16}
          className={`${compact
            ? "w-[max(var(--radix-popover-trigger-width),360px)] max-w-[calc(100vw-2rem)]"
            : "w-[min(430px,calc(100vw-2rem))]"
          } z-[100] flex max-h-[min(26rem,var(--radix-popover-content-available-height))] flex-col overflow-hidden rounded-xl border-slate-200 p-0 shadow-xl`}
          sideOffset={6}
        >
          <div className={`shrink-0 border-b border-slate-100 ${compact ? "p-2.5" : "p-3"}`}>
            <div className="relative">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
              <input
                autoFocus
                className={`${compact ? "h-8 text-xs" : "h-9 text-sm"} w-full rounded-lg border border-slate-200 bg-slate-50 pl-9 pr-3 outline-none focus:border-emerald-500 focus:bg-white focus:ring-2 focus:ring-emerald-100`}
                onChange={(event) => setSearch(event.target.value)}
                placeholder={`Search ${options.length.toLocaleString("en-IN")} live masters`}
                value={search}
              />
            </div>
            <div className="mt-2 flex items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="truncate text-[10px] font-semibold text-slate-600">{companyName || "No Tally company selected"}</div>
                <div className="mt-0.5 text-[9px] leading-4 text-slate-400">
                  {suggestedNameSet.size > 0 ? `${suggestedNameSet.size} ${suggestedLabel.toLowerCase()} first · ` : ""}
                  {syncedAt ? `Synced ${formatDateTime(syncedAt)}` : "Not synced"}
                </div>
              </div>
              {value ? (
                <button
                  className="shrink-0 text-[10px] font-semibold text-slate-500 hover:text-rose-700"
                  onClick={() => {
                    onChange("");
                    setOpen(false);
                  }}
                  type="button"
                >
                  Clear selection
                </button>
              ) : null}
            </div>
          </div>
          <div
            className="min-h-0 flex-1 overflow-y-auto overscroll-contain [scrollbar-gutter:stable]"
            onWheel={(event) => event.stopPropagation()}
            style={{ maxHeight: "min(20rem, calc(var(--radix-popover-content-available-height) - 7rem))" }}
          >
            <div className="p-1.5">
              {visibleOptions.length > 0 ? (
                <>
                  {visibleOptions.map((option) => (
                    <button
                      className={`w-full rounded-lg text-left transition hover:bg-emerald-50 ${compact ? "px-2.5 py-2" : "px-3 py-2.5"} ${
                        selected?.id === option.id ? "bg-emerald-50" : ""
                      }`}
                      key={`${option.type}:${option.id}`}
                      onClick={() => {
                        onChange(option.name);
                        setOpen(false);
                      }}
                      type="button"
                    >
                      <span className="flex items-start justify-between gap-3">
                        <span className="min-w-0">
                          <span className={`block truncate font-semibold text-slate-900 ${compact ? "text-xs" : "text-sm"}`}>
                            {option.name}
                          </span>
                          {option.groupPath || option.parent ? (
                            <span
                              className={`${compact ? "text-[9px]" : "text-[10px]"} mt-0.5 block w-full overflow-hidden text-ellipsis whitespace-nowrap text-slate-400`}
                              title={option.groupPath || option.parent || undefined}
                            >
                              {option.groupPath || option.parent}
                            </span>
                          ) : null}
                          <span className="mt-1 flex flex-wrap gap-1">
                            {suggestedNameSet.has(option.name.trim().toLowerCase()) ? (
                              <span className={`rounded-full bg-emerald-100 px-2 py-0.5 font-semibold text-emerald-700 ${compact ? "text-[9px]" : "text-[10px]"}`}>
                                {suggestedLabel}
                              </span>
                            ) : null}
                            {optionTags(option).map((item) => (
                              <span
                                className={`rounded-full bg-slate-100 px-2 py-0.5 font-medium text-slate-500 ${compact ? "text-[9px]" : "text-[10px]"}`}
                                key={String(item)}
                              >
                                {item}
                              </span>
                            ))}
                          </span>
                        </span>
                        {selected?.id === option.id ? (
                          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
                        ) : null}
                      </span>
                    </button>
                  ))}
                  {visibleState.hasMore ? (
                    <p className="px-3 py-2 text-center text-[10px] text-slate-400">
                      Showing {visibleOptions.length.toLocaleString("en-IN")} for speed. Search checks all {options.length.toLocaleString("en-IN")} masters.
                    </p>
                  ) : null}
                </>
              ) : (
                <div className="px-3 py-8 text-center">
                  <PackageSearch className="mx-auto h-5 w-5 text-slate-300" />
                  <p className="mt-2 text-xs font-medium text-slate-600">{emptyMessage}</p>
                  <p className="mt-1 text-[10px] text-slate-400">
                    Refresh Tally data and try again.
                  </p>
                </div>
              )}
            </div>
          </div>
        </PopoverContent>
      </Popover>
      {sourceHint ? <p className="text-[10px] leading-4 text-slate-400">{sourceHint}</p> : null}
      {value && !selected ? (
        <p className="text-[11px] leading-4 text-rose-600">
          This selection is not available in the latest data from {companyName || "Tally"}.
        </p>
      ) : null}
      <FieldIssues issues={issues} onUse={disabled ? undefined : onChange} />
    </div>
  );
});
