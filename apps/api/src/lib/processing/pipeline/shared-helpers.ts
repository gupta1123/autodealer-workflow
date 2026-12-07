


export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  handler: (item: T, index: number) => Promise<R>
) {
  if (!items.length) return [] as R[];

  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), items.length) },
    async () => {
      while (nextIndex < items.length) {
        const currentIndex = nextIndex;
        nextIndex += 1;
        results[currentIndex] = await handler(items[currentIndex], currentIndex);
      }
    }
  );
  await Promise.all(workers);
  return results;
}


export function safeJsonParse<T>(raw: string, fallback: T): T {
  try {
    const trimmed = raw.trim();
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    const jsonString = start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
    return JSON.parse(jsonString) as T;
  } catch {
    return fallback;
  }
}


export function toText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map((entry) => toText(entry)).filter(Boolean).join("\n");
  if (value && typeof value === "object") {
    return Object.values(value).map((entry) => toText(entry)).filter(Boolean).join("\n");
  }
  if (value === null || value === undefined) return "";
  return String(value).trim();
}


export function compactPromptText(value: string, maxLength: number) {
  const compact = value.replace(/\s+/g, " ").trim();
  if (compact.length <= maxLength) return compact;
  return `${compact.slice(0, maxLength - 20).trim()} ... [truncated]`;
}


export function getVisibleTextFromMarkdown(markdown: string | undefined) {
  const raw = String(markdown ?? "");
  const marker = "## Visible Text";
  const markerIndex = raw.indexOf(marker);
  if (markerIndex >= 0) {
    return raw.slice(markerIndex + marker.length).replace(/^#+\s+Page\s+\d+\s*$/gim, "").trim();
  }
  return raw.trim();
}


export function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}


export function parseLooseNumber(value: string | number | null | undefined) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (!value) return null;

  const compact = String(value).replace(/[₹$€£,\s]/g, "");
  const match = compact.match(/-?\d+(?:\.\d+)?/);
  if (!match) return null;

  const parsed = Number(match[0]);
  return Number.isFinite(parsed) ? parsed : null;
}


export function normalizeWeightForDisplay(value: string | number | null | undefined) {
  const parsed = parseLooseNumber(value);
  if (parsed === null) return null;

  const raw = String(value ?? "").toLowerCase();
  const kg = /\b(?:m\.?t\.?s?\.?|metric\s*ton(?:ne)?s?|tonnes?|tons?)\b/i.test(raw) ? parsed * 1000 : parsed;
  return {
    raw: String(value ?? ""),
    kg,
  };
}


export function formatNumberForField(value: number) {
  const rounded = Math.round(value * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/\.?0+$/, "");
}


export function numbersClose(left: number, right: number, tolerance = 0.01) {
  return Math.abs(left - right) <= Math.max(tolerance, Math.abs(right) * 0.001);
}


export function isClearMagnitudeError(current: number, expected: number) {
  if (expected <= 0 || current <= 0) return false;
  if (numbersClose(current, expected)) return false;

  const ratio = current / expected;
  return [10, 100, 1000, 0.1, 0.01, 0.001].some((factor) => Math.abs(ratio - factor) <= factor * 0.02);
}
