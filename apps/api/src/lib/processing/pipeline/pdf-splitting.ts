import { planImageBatches, mergeOverlappingPageGroups, runWithImageSizeFallback } from "../image-request-budget";
import type { DocType } from "@/types/pipeline";
import { callOpenRouter, getQualityExtractionModel, getQualityExtractionReasoning, withFastModel } from "../openrouter";
import { PACKET_AI_CONCURRENCY, SUPPORTED_DOC_TYPES } from "./constants";
import { inferDocTypeFromFilename, normaliseDocType, refineDocTypeFromVisibleText } from "./doc-refinement";
import { type PageImageSource, getPageImageRange, hasMeaningfulTextPages, isPageImageBlank, pageImageBudgetInputs, pageImageCount } from "./pdf-media";
import { mapWithConcurrency, safeJsonParse, toText } from "./shared-helpers";


export async function classifyDocumentFromImage(image: string, fileName = ""): Promise<DocType> {
  const inferred = inferDocTypeFromFilename(fileName);
  if (!image.startsWith("data:image/")) {
    return inferred;
  }

  const raw = await callOpenRouter(
    [
      {
        role: "system",
        content:
          `Classify procurement packet pages. Return only JSON like {"documentType":"Purchase Order"} using one of: ${SUPPORTED_DOC_TYPES.join(", ")}. ` +
          "Some pages may be handwritten/manual or mixed printed and handwritten; classify by the document layout and purpose, not only by machine-readable printed text. " +
          "If the page is headed Delivery Challan or shows Challan No/Challan Date, classify it as Delivery Challan even when it references a PO No; PO No on logistics documents is only a reference.",
      },
      {
        role: "user",
        content: [
          { type: "text", text: `Classify this file: ${fileName}` },
          { type: "image_url", image_url: { url: image } },
        ],
      },
    ],
    withFastModel({ expectJson: true })
  );

  const parsed = safeJsonParse<{ documentType?: string }>(raw, {});
  const classified = normaliseDocType(parsed.documentType);
  return classified === "Unknown" ? inferred : classified;
}


export async function classifyDocumentFromText(textPages: string[], fileName = ""): Promise<DocType> {
  const inferred = inferDocTypeFromFilename(fileName);
  const visibleText = textPages.map((page, index) => `Page ${index + 1}: ${page}`).join("\n").slice(0, 12000);

  if (!visibleText.trim()) {
    return inferred;
  }

  const raw = await callOpenRouter(
    [
      {
        role: "system",
        content:
          `Classify procurement packet text. Return only JSON like {"documentType":"Purchase Order"} using one of: ${SUPPORTED_DOC_TYPES.join(", ")}. ` +
          "The text may omit handwritten entries, so use file name hints and any visible labels when the embedded text is sparse. " +
          "If the text is headed Delivery Challan or shows Challan No/Challan Date, classify it as Delivery Challan even when it references a PO No; PO No on logistics documents is only a reference.",
      },
      {
        role: "user",
        content: `File name: ${fileName}\n\nVisible text:\n${visibleText}`,
      },
    ],
    withFastModel({ expectJson: true })
  );

  const parsed = safeJsonParse<{ documentType?: string }>(raw, {});
  const classified = normaliseDocType(parsed.documentType);
  return refineDocTypeFromVisibleText(classified === "Unknown" ? inferred : classified, textPages);
}


export type PdfDocumentGroup = {
  documentType: DocType;
  pageStart: number;
  pageEnd: number;
  confidence?: number;
  documentNumber?: string;
  primaryPartyName?: string;
  vehicleNumber?: string;
  splitReason?: string;
};


export function pageRangeLabel(group: PdfDocumentGroup) {
  return group.pageStart === group.pageEnd
    ? `page ${group.pageStart}`
    : `pages ${group.pageStart}-${group.pageEnd}`;
}


function normalizePageNumber(value: unknown) {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? Math.round(numberValue) : NaN;
}


function normalizePdfGroupIdentity(value: unknown) {
  return toText(value)
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
}


function readPdfGroupIdentityValue(record: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const normalized = normalizePdfGroupIdentity(record[key]);
    if (normalized) return normalized;
  }
  return undefined;
}


function hasConflictingPdfGroupIdentity(left?: string, right?: string) {
  return Boolean(left && right && left !== right);
}


function shouldMergeAdjacentPdfGroups(previous: PdfDocumentGroup, current: PdfDocumentGroup) {
  if (previous.documentType !== current.documentType || previous.pageEnd + 1 !== current.pageStart) {
    return false;
  }

  return !(
    hasConflictingPdfGroupIdentity(previous.documentNumber, current.documentNumber) ||
    hasConflictingPdfGroupIdentity(previous.primaryPartyName, current.primaryPartyName) ||
    hasConflictingPdfGroupIdentity(previous.vehicleNumber, current.vehicleNumber)
  );
}


function normalizePdfDocumentGroups(
  rawGroups: unknown,
  pageCount: number,
  fileName: string
): PdfDocumentGroup[] {
  const inferred = inferDocTypeFromFilename(fileName);
  const groups = Array.isArray(rawGroups) ? rawGroups : [];
  const parsedGroups = groups
    .map((entry): PdfDocumentGroup | null => {
      if (!entry || typeof entry !== "object") return null;
      const record = entry as Record<string, unknown>;
      const pageValues = Array.isArray(record.pages) ? record.pages : [];
      const pageStart = normalizePageNumber(record.pageStart ?? record.startPage ?? record.fromPage ?? pageValues[0]);
      const pageEnd = normalizePageNumber(record.pageEnd ?? record.endPage ?? record.toPage ?? pageValues[1] ?? pageValues[0]);
      if (!Number.isFinite(pageStart) || !Number.isFinite(pageEnd)) return null;

      const group: PdfDocumentGroup = {
        documentType: normaliseDocType(String(record.documentType ?? record.type ?? record.docType ?? "")),
        pageStart: Math.max(1, Math.min(pageCount, pageStart)),
        pageEnd: Math.max(1, Math.min(pageCount, pageEnd)),
        documentNumber: readPdfGroupIdentityValue(record, [
          "documentNumber",
          "invoiceNumber",
          "poNumber",
          "ewayBillNumber",
          "challanNumber",
          "billNumber",
          "number",
        ]),
        primaryPartyName: readPdfGroupIdentityValue(record, [
          "primaryPartyName",
          "partyName",
          "buyerName",
          "vendorName",
          "supplierName",
          "customerName",
        ]),
        vehicleNumber: readPdfGroupIdentityValue(record, ["vehicleNumber", "lorryNumber", "truckNumber"]),
        splitReason: toText(record.splitReason ?? record.reason) || undefined,
      };

      if (typeof record.confidence === "number") {
        group.confidence = record.confidence;
      }

      return group;
    })
    .filter((entry): entry is PdfDocumentGroup => entry !== null)
    .map((entry): PdfDocumentGroup => {
      const pageStart = Math.min(entry.pageStart, entry.pageEnd);
      const pageEnd = Math.max(entry.pageStart, entry.pageEnd);
      return { ...entry, pageStart, pageEnd };
    })
    .sort((left, right) => left.pageStart - right.pageStart || left.pageEnd - right.pageEnd);

  if (pageCount <= 0) {
    return [];
  }

  if (!parsedGroups.length) {
    return [{ documentType: inferred, pageStart: 1, pageEnd: pageCount }];
  }

  const seen = new Set<string>();
  const normalized = parsedGroups.filter((group) => {
    const key = [
      group.documentType,
      group.pageStart,
      group.pageEnd,
      group.documentNumber ?? "",
      group.primaryPartyName ?? "",
      group.vehicleNumber ?? "",
    ].join(":");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  const isPageCovered = (pageNumber: number) =>
    normalized.some((group) => group.pageStart <= pageNumber && group.pageEnd >= pageNumber);

  let cursor = 1;
  while (cursor <= pageCount) {
    if (isPageCovered(cursor)) {
      cursor += 1;
      continue;
    }

    let gapEnd = cursor;
    while (gapEnd + 1 <= pageCount && !isPageCovered(gapEnd + 1)) {
      gapEnd += 1;
    }

    normalized.push({
      documentType: "Unknown",
      pageStart: cursor,
      pageEnd: gapEnd,
    });
    cursor = gapEnd + 1;
  }

  normalized.sort((left, right) => left.pageStart - right.pageStart || left.pageEnd - right.pageEnd);

  return normalized.length ? normalized : [{ documentType: inferred, pageStart: 1, pageEnd: pageCount }];
}


function isCollapsedPdfSplit(groups: PdfDocumentGroup[], pageCount: number) {
  return (
    pageCount > 1 &&
    groups.length === 1 &&
    groups[0]?.pageStart === 1 &&
    groups[0]?.pageEnd === pageCount
  );
}


function compactConsecutivePdfGroups(groups: PdfDocumentGroup[]) {
  const sorted = [...groups].sort((left, right) => left.pageStart - right.pageStart || left.pageEnd - right.pageEnd);
  const compacted: PdfDocumentGroup[] = [];

  for (const group of sorted) {
    const previous = compacted[compacted.length - 1];
    if (previous && shouldMergeAdjacentPdfGroups(previous, group)) {
      previous.pageEnd = group.pageEnd;
      previous.confidence =
        typeof previous.confidence === "number" && typeof group.confidence === "number"
          ? Math.min(previous.confidence, group.confidence)
          : previous.confidence ?? group.confidence;
      previous.documentNumber = previous.documentNumber ?? group.documentNumber;
      previous.primaryPartyName = previous.primaryPartyName ?? group.primaryPartyName;
      previous.vehicleNumber = previous.vehicleNumber ?? group.vehicleNumber;
      previous.splitReason = previous.splitReason ?? group.splitReason;
      continue;
    }

    compacted.push({ ...group });
  }

  return compacted;
}


async function splitPdfPagesIndividually(params: {
  fileName: string;
  textPages: string[];
  pageImages: string[];
  pageCount: number;
}) {
  const systemPrompt =
    `Classify one page from a procurement packet PDF. Return only JSON with a top-level "documents" array. ` +
    `Each item must contain documentType and confidence. Also include documentNumber, primaryPartyName, vehicleNumber, and splitReason when visible. ` +
    `Use only these documentType values: ${SUPPORTED_DOC_TYPES.join(", ")}. ` +
    `Use the rendered page image as the source of truth when available; use text only as supporting context. ` +
    `If this one page visibly contains multiple separate documents or cards, return multiple records. ` +
    `If a page contains a separate invoice, identify that invoice by visible invoice number and party/customer/supplier name. ` +
    `Do not infer document type from the file name when the page image/text shows a different document. ` +
    `A page headed Delivery Challan or showing Challan No/Challan Date is Delivery Challan even if it contains PO No as a reference.`;

  const pageGroups = await mapWithConcurrency(
    Array.from({ length: params.pageCount }, (_, index) => index),
    PACKET_AI_CONCURRENCY,
    async (index) => {
    const pageNumber = index + 1;
    const pageText = params.textPages[index] || "[No text extracted]";
    const pageImage = params.pageImages[index];

    const raw = pageImage
      ? await callOpenRouter(
          [
            {
              role: "system",
              content: systemPrompt,
            },
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text:
                    `File name: ${params.fileName}. Classify rendered page ${pageNumber} of ${params.pageCount}.\n\n` +
                    `OCR text for this page:\n${pageText.slice(0, 8000)}`,
                },
                { type: "image_url" as const, image_url: { url: pageImage } },
              ],
            },
          ],
          withFastModel({
            expectJson: true,
            model: getQualityExtractionModel(),
            reasoning: getQualityExtractionReasoning(),
          })
        )
      : await callOpenRouter(
          [
            {
              role: "system",
              content: systemPrompt,
            },
            {
              role: "user",
              content:
                `File name: ${params.fileName}. Classify page ${pageNumber} of ${params.pageCount}.\n\n` +
                `Visible text:\n${pageText.slice(0, 12000)}`,
            },
          ],
          withFastModel({
            expectJson: true,
            model: getQualityExtractionModel(),
            reasoning: getQualityExtractionReasoning(),
          })
        );

    const parsed = safeJsonParse<{ documents?: unknown }>(raw, {});
    const pageDocuments = Array.isArray(parsed.documents) ? parsed.documents : [];
    const normalizedPageGroups = normalizePdfDocumentGroups(
      pageDocuments.map((entry) =>
        entry && typeof entry === "object"
          ? {
              ...(entry as Record<string, unknown>),
              pageStart: pageNumber,
              pageEnd: pageNumber,
            }
          : entry
      ),
      params.pageCount,
      params.fileName
    )
      .map((group) => ({
        ...group,
        documentType: refineDocTypeFromVisibleText(group.documentType, [params.textPages[pageNumber - 1] ?? ""]),
      }))
      .filter((group) => group.pageStart === pageNumber && group.pageEnd === pageNumber);

      return normalizedPageGroups.length
        ? normalizedPageGroups
        : [{ documentType: "Unknown" as DocType, pageStart: pageNumber, pageEnd: pageNumber }];
    }
  );

  return compactConsecutivePdfGroups(pageGroups.flat());
}


export async function splitPdfIntoDocumentGroups(params: {
  fileName: string;
  textPages: string[];
  pageImages: PageImageSource;
  onBatchDone?: (done: number, total: number) => Promise<void> | void;
}): Promise<PdfDocumentGroup[]> {
  const renderedCount = pageImageCount(params.pageImages);
  const pageCount = Math.max(params.textPages.length, renderedCount);
  if (pageCount <= 1 || !renderedCount) {
    return splitPdfBatchIntoDocumentGroups({
      fileName: params.fileName,
      textPages: params.textPages,
      pageImages: getPageImageRange(params.pageImages, 0, renderedCount),
    });
  }
  const batches = planImageBatches(pageImageBudgetInputs(params.pageImages), pageCount);
  await params.onBatchDone?.(0, batches.length);
  let batchesDone = 0;
  // Batches are independent (each already shares a boundary page with the next), so they run in
  // parallel; mergeOverlappingPageGroups sorts the combined result by page.
  const batchResults = await mapWithConcurrency(batches, PACKET_AI_CONCURRENCY, async (batch) => {
    console.info(`[packet-processing] grouping pages ${batch.start + 1}-${batch.end} of ${pageCount}; imageBytes=${batch.bytes}`);
    const batchGroups = await runWithImageSizeFallback(batch.start, batch.end, async (start, end) => {
      const localGroups = await splitPdfBatchIntoDocumentGroups({
        fileName: params.fileName,
        textPages: params.textPages.slice(start, end),
        pageImages: getPageImageRange(params.pageImages, start, end),
      });
      return localGroups.map((group) => ({ ...group, pageStart: group.pageStart + start, pageEnd: group.pageEnd + start }));
    });
    batchesDone += 1;
    await params.onBatchDone?.(batchesDone, batches.length);
    return batchGroups;
  });
  return mergeOverlappingPageGroups(batchResults.flat());
}


async function splitPdfBatchIntoDocumentGroups(params: {
  fileName: string;
  textPages: string[];
  pageImages: string[];
}) {
  const pageCount = Math.max(params.textPages.length, params.pageImages.length);
  if (pageCount <= 1) {
    return [
      {
        documentType: params.textPages.some((page) => page.trim())
          ? await classifyDocumentFromText(params.textPages, params.fileName)
          : await classifyDocumentFromImage(params.pageImages[0] ?? "", params.fileName),
        pageStart: 1,
        pageEnd: 1,
      },
    ];
  }

  const hasText = hasMeaningfulTextPages(params.textPages);
  const systemPrompt =
    `You split uploaded procurement packet PDFs into separate documents. Return only JSON with a top-level "documents" array. ` +
    `Each item must contain documentType, pageStart, pageEnd, and confidence. Also include documentNumber, primaryPartyName, vehicleNumber, and splitReason when visible. ` +
    `Use only these documentType values: ${SUPPORTED_DOC_TYPES.join(", ")}. ` +
    `Group consecutive pages belonging to the same physical/logical document. Do not merge different document types just because they are in one PDF. ` +
    `Do not merge separate documents just because they have the same documentType. Split same-type documents when invoice number, bill number, PO number, party/customer/supplier name, GSTIN, vehicle number, page numbering, letterhead, total section, or document heading resets or changes. ` +
    `A single uploaded PDF can contain two or more invoices for the same vehicle but different parties; emit each invoice as its own Invoice document with its own page range and party identity. ` +
    `If one scanned page visibly contains multiple separate cards/documents, output multiple records with the same pageStart and pageEnd. ` +
    `For example, one page may contain Vehicle Registration Certificate, Driving Licence, and PAN Card together; emit three records all pointing to that page. ` +
    `Do not invent PAN Card or Driving Licence records on later pages just because they appeared on an earlier multi-document scan. ` +
    `Pages showing camera overlays, vehicle loading/unloading photos, gate photos, or timestamped vehicle photos are Photo Evidence. ` +
    `Use PAN Card only when the page visibly contains Income Tax/Permanent Account Number/PAN card content. Use Driving Licence only when the page visibly contains a licence card. ` +
    `A page headed Delivery Challan or showing Challan No/Challan Date is Delivery Challan even if it contains PO No as a reference.`;

  const pageTextSummary = params.textPages
    .map((page, index) => `Page ${index + 1} text:\n${page || "[No text extracted]"}`)
    .join("\n\n")
    .slice(0, 30000);

  if (!params.pageImages.length && !hasText) {
    return [{ documentType: inferDocTypeFromFilename(params.fileName), pageStart: 1, pageEnd: pageCount }];
  }

  const raw = hasText
    ? await callOpenRouter(
        [
          {
            role: "system",
            content: systemPrompt,
          },
          {
            role: "user",
            content:
              `File name: ${params.fileName}\n` +
              `There are ${params.textPages.length} pages. Identify which document is on which pages.\n\n` +
              pageTextSummary,
          },
        ],
        withFastModel({
          expectJson: true,
          model: getQualityExtractionModel(),
          reasoning: getQualityExtractionReasoning(),
        })
      )
    : params.pageImages.length
    ? await callOpenRouter(
        [
          {
            role: "system",
            content: systemPrompt,
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text:
                  `File name: ${params.fileName}. There are ${pageCount} pages. Identify which document is on which pages. ` +
                  `Use the rendered page images as the source of truth; use the OCR text only as supporting context.\n\n${pageTextSummary}`,
              },
              ...params.pageImages.flatMap((image, index) => [
                { type: "text" as const, text: `Rendered page ${index + 1}` },
                { type: "image_url" as const, image_url: { url: image } },
              ]),
            ],
          },
        ],
        withFastModel({
          expectJson: true,
          model: getQualityExtractionModel(),
          reasoning: getQualityExtractionReasoning(),
        })
      )
    : await callOpenRouter(
        [
          {
            role: "system",
            content: systemPrompt,
          },
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `File name: ${params.fileName}. There are ${params.pageImages.length} rendered pages. Identify which document is on which pages.`,
              },
              ...params.pageImages.flatMap((image, index) => [
                { type: "text" as const, text: `Page ${index + 1}` },
                { type: "image_url" as const, image_url: { url: image } },
              ]),
            ],
          },
        ],
        withFastModel({ expectJson: true })
      );

  const parsed = safeJsonParse<{ documents?: unknown; groups?: unknown }>(raw, {});
  const normalized = normalizePdfDocumentGroups(parsed.documents ?? parsed.groups, pageCount, params.fileName).map((group) => ({
    ...group,
    documentType: refineDocTypeFromVisibleText(
      group.documentType,
      params.textPages.slice(group.pageStart - 1, group.pageEnd)
    ),
  }));

  if (isCollapsedPdfSplit(normalized, pageCount)) {
    try {
      const pageLevelGroups = await splitPdfPagesIndividually({ ...params, pageCount });
      if (
        pageLevelGroups.length > 1 ||
        (pageLevelGroups.length === 1 && pageLevelGroups[0]?.documentType !== normalized[0]?.documentType)
      ) {
        return pageLevelGroups;
      }
    } catch (error) {
      console.warn("Page-level smart split fallback failed", error);
    }
  }

  return normalized;
}


// Drops groups that only repeat pages another group already covers: a same-type group inside a
// larger one (no conflicting identity), and "Unknown" groups inside a recognised document. Each
// dropped group would otherwise cost a full extraction call and show up as a duplicate card.
export function dropRedundantPdfGroups(groups: PdfDocumentGroup[]) {
  return groups.filter((group, index) => {
    return !groups.some((other, otherIndex) => {
      if (otherIndex === index) return false;
      if (other.pageStart > group.pageStart || other.pageEnd < group.pageEnd) return false;
      if (group.documentType === "Unknown") return other.documentType !== "Unknown";
      if (other.documentType !== group.documentType) return false;
      // The same document type on exactly the same pages is one document, whatever identity
      // each read produced: keep the first of the pair.
      if (other.pageStart === group.pageStart && other.pageEnd === group.pageEnd) {
        return otherIndex < index;
      }
      return !(
        hasConflictingPdfGroupIdentity(group.documentNumber, other.documentNumber) ||
        hasConflictingPdfGroupIdentity(group.primaryPartyName, other.primaryPartyName) ||
        hasConflictingPdfGroupIdentity(group.vehicleNumber, other.vehicleNumber)
      );
    });
  });
}


// Blank back sides become part of the document before them instead of separate "Unknown" cards.
export async function absorbBlankPdfPages(groups: PdfDocumentGroup[], textPages: string[], pageImages: PageImageSource) {
  const renderedCount = pageImageCount(pageImages);
  const result: PdfDocumentGroup[] = [];
  for (const group of groups) {
    const previous = result[result.length - 1];
    const pageCount = group.pageEnd - group.pageStart + 1;
    const indices: number[] = [];
    for (let i = group.pageStart - 1; i < Math.min(group.pageEnd, renderedCount); i += 1) {
      if (i >= 0) indices.push(i);
    }
    const hasText = textPages
      .slice(group.pageStart - 1, group.pageEnd)
      .some((page) => page.replace(/\s+/g, "").length > 20);
    if (
      group.documentType === "Unknown" &&
      previous &&
      previous.documentType !== "Unknown" &&
      previous.pageEnd === group.pageStart - 1 &&
      !hasText &&
      indices.length === pageCount &&
      (await Promise.all(indices.map((i) => isPageImageBlank(pageImages, i)))).every(Boolean)
    ) {
      result[result.length - 1] = { ...previous, pageEnd: group.pageEnd };
      continue;
    }
    result.push(group);
  }
  return result;
}
