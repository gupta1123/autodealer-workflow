import { applyInvoiceCommercialFieldFallback } from "@/lib/invoice-commercial-fields";
import { normalizeExtractedCommercialLineItems, sanitizeLineItems } from "@/lib/line-items";
import type { CaseDoc, DocType } from "@/types/pipeline";
import { callOpenRouter, getQualityExtractionModel, getQualityExtractionReasoning } from "../openrouter";
import { AMOUNT_EXTRACTION_INSTRUCTION, CONSIGNEE_EXTRACTION_INSTRUCTION, IMAGE_HANDWRITTEN_EXTRACTION_INSTRUCTION, PACKET_AI_CONCURRENCY, STAMP_SIGNATURE_EXTRACTION_INSTRUCTION, TEXT_HANDWRITTEN_EXTRACTION_INSTRUCTION } from "./constants";
import { applyVisibleDocTypeRefinement, buildMarkdown, fallbackDoc } from "./doc-refinement";
import { applyEWayBillAddressFallback, applyFastagDetailsFallback } from "./eway-and-fastag";
import { isWeakExtraction, mapFields, mergeExtractedDocs, needsImageFallbackForTextExtraction } from "./invoice-copies";
import { type PageImageSource, getPageImageAt, hasMeaningfulTextPages, isPageImageBlank, pageImageCount, renderPdfToImagePages } from "./pdf-media";
import { type PdfDocumentGroup, absorbBlankPdfPages, classifyDocumentFromImage, dropRedundantPdfGroups, pageRangeLabel } from "./pdf-splitting";
import { applyConsigneeBuyerGuard, applyInvoicePoReferenceFallback, applyPhotoEvidenceVehicleVisibilityCopy, applyPoNumberLabelGuard, applyPurchaseOrderDateFallback, applyPurchaseOrderTermsFallback, applyVisibleStoreEvidenceFallback, formatDocType, getAllowedFieldKeysForDocType, getDocumentSpecificExtractionInstruction, getLineItemExtractionInstruction } from "./prompts-and-guards";
import { mapWithConcurrency, safeJsonParse, toText } from "./shared-helpers";


// Saved intermediate results of one analysis attempt, so a retry or a restarted run resumes
// instead of paying for the same AI calls again.
export type PipelineCheckpoint = {
  get<T>(key: string): T | undefined;
  set(key: string, value: unknown): Promise<void> | void;
};


export function pdfGroupCheckpointKey(group: PdfDocumentGroup) {
  return `doc:${group.documentType}:${group.pageStart}-${group.pageEnd}:${group.documentNumber ?? ""}`;
}


const FAST_EXTRACTION_DOC_TYPES = new Set<DocType>([
  "E-Way Bill",
  "PAN Card",
  "Driving Licence",
  "Vehicle Registration Certificate",
  "FASTag Toll Proof",
  "Photo Evidence",
  "Transport Permit",
]);

type ExtractionReasoningOption = NonNullable<Parameters<typeof callOpenRouter>[1]>["reasoning"];

function firstPassModelOptions(documentType: DocType): {
  model?: string;
  reasoning?: ExtractionReasoningOption;
} {
  if (!FAST_EXTRACTION_DOC_TYPES.has(documentType)) return {};
  const fastModel = process.env.OPENROUTER_FAST_MODEL?.trim();
  if (!fastModel) return {};
  return { model: fastModel, reasoning: { effort: "low", exclude: true } };
}

export async function extractPdfDocumentGroups(params: {
  fileName: string;
  textPages: string[];
  pageImages: PageImageSource;
  groups: PdfDocumentGroup[];
  checkpoint?: PipelineCheckpoint;
  onGroupProgress?: (details: { done: number; total: number }) => Promise<void> | void;
}) {
  const renderedCount = pageImageCount(params.pageImages);
  const hasText = hasMeaningfulTextPages(params.textPages);
  const distinctGroups = dropRedundantPdfGroups(params.groups);
  if (distinctGroups.length < params.groups.length) {
    console.info(
      `[packet-processing] ${params.fileName}: skipped ${params.groups.length - distinctGroups.length} duplicate/contained page group(s)`
    );
  }
  const groups = await absorbBlankPdfPages(distinctGroups, params.textPages, params.pageImages);
  if (groups.length < distinctGroups.length) {
    console.info(
      `[packet-processing] ${params.fileName}: merged ${distinctGroups.length - groups.length} blank page group(s) into the previous document`
    );
  }

  const extractGroup = async (group: PdfDocumentGroup): Promise<CaseDoc> => {
    const checkpointKey = pdfGroupCheckpointKey(group);
    const savedDocument = params.checkpoint?.get<CaseDoc>(checkpointKey);
    if (savedDocument) return savedDocument;

    const pageStartIndex = group.pageStart - 1;
    const pageEndIndex = group.pageEnd;
    const sourceHint = `${params.fileName} (${pageRangeLabel(group)})`;
    const groupFileName = sourceHint;
    const groupTextPages = params.textPages.slice(pageStartIndex, pageEndIndex);
    const pageIndices: number[] = [];
    for (let i = Math.max(0, pageStartIndex); i < Math.min(pageEndIndex, renderedCount); i += 1) pageIndices.push(i);
    const hasGroupText = groupTextPages.some((page) => page.replace(/\s+/g, "").length > 20);
    const blankPages = await Promise.all(pageIndices.map((i) => isPageImageBlank(params.pageImages, i)));

    // Blank "Unknown" pages keep their placeholder card but do not pay for an AI call.
    const skipBlankGroup =
      group.documentType === "Unknown" &&
      !hasGroupText &&
      pageIndices.length > 0 &&
      blankPages.every(Boolean);

    // Blank back sides of a double-sided scan stay in the document's page range but are not
    // sent to the AI: on a near-empty page with faint show-through it can invent a whole
    // invoice, and its fields then overwrite the real page's fields.
    const activePageIndices = blankPages.some(Boolean) && !blankPages.every(Boolean)
      ? pageIndices.filter((_, index) => !blankPages[index])
      : pageIndices;
    const groupPageImages = skipBlankGroup ? [] : activePageIndices.map((i) => getPageImageAt(params.pageImages, i));

    // A page with real content that grouping left as "Unknown" (a photo, a stamp page) gets a
    // type of its own so it is extracted instead of shown as an empty card.
    let documentType = group.documentType;
    if (documentType === "Unknown" && !skipBlankGroup && !hasGroupText && groupPageImages.length > 0) {
      documentType = await classifyDocumentFromImage(groupPageImages[0], groupFileName);
    }

    const firstPassOptions = firstPassModelOptions(documentType);
    let document = skipBlankGroup
      ? fallbackDoc(groupFileName, documentType, {
          pages: Math.max(1, group.pageEnd - group.pageStart + 1),
          visibleTextPages: groupTextPages,
        })
      : hasText && hasGroupText
        ? await extractDataFromTextPages({
              fileName: groupFileName,
              textPages: groupTextPages,
              documentType,
              ...firstPassOptions,
            })
        : groupPageImages.length
          ? await extractDataFromImagePages({
              fileName: groupFileName,
              pageImages: groupPageImages,
              documentType,
              ...firstPassOptions,
            })
          : fallbackDoc(groupFileName, documentType, {
              pages: Math.max(1, group.pageEnd - group.pageStart + 1),
              visibleTextPages: groupTextPages,
            });

    const needsQualityRetry = hasGroupText
      ? needsImageFallbackForTextExtraction(document)
      : isWeakExtraction(document);
    if (!skipBlankGroup && needsQualityRetry && documentType !== "Unknown") {
      const qualityModel = getQualityExtractionModel();
      const qualityReasoning = getQualityExtractionReasoning();
      const retryDocument =
        groupPageImages.length
          ? await extractDataFromImagePages({
              fileName: groupFileName,
              pageImages: groupPageImages,
              documentType,
              model: qualityModel,
              reasoning: qualityReasoning,
              qualityRetry: true,
            })
          : hasText && groupTextPages.some((page) => page.trim())
          ? await extractDataFromTextPages({
              fileName: groupFileName,
              textPages: groupTextPages,
              documentType,
              model: qualityModel,
              reasoning: qualityReasoning,
              qualityRetry: true,
            })
          : null;

      if (retryDocument && !isWeakExtraction(retryDocument)) {
        document = mergeExtractedDocs(retryDocument, document);
      } else if (retryDocument) {
        document = mergeExtractedDocs(document, retryDocument);
      }
    }

    document = applyVisibleDocTypeRefinement(document, groupTextPages);
    document.sourceHint = sourceHint;
    document.sourceFileName = params.fileName;
    document.pages = Math.max(1, group.pageEnd - group.pageStart + 1);
    await params.checkpoint?.set(checkpointKey, document);
    return document;
  };

  // Progress counts finished groups (not started ones): groups run in parallel and finish out of order.
  let groupsDone = 0;
  await params.onGroupProgress?.({ done: 0, total: groups.length });
  return mapWithConcurrency(groups, PACKET_AI_CONCURRENCY, async (group) => {
    const document = await extractGroup(group);
    groupsDone += 1;
    await params.onGroupProgress?.({ done: groupsDone, total: groups.length });
    return document;
  });
}


export async function extractDataFromImagePages(params: {
  fileName: string;
  pageImages: string[];
  documentType: DocType;
  model?: string;
  reasoning?: ExtractionReasoningOption;
  qualityRetry?: boolean;
}) {
  const allowedFieldKeys = getAllowedFieldKeysForDocType(params.documentType);
  const allowedFieldKeysText = allowedFieldKeys.join(", ");
  const lineItemInstruction = getLineItemExtractionInstruction(params.documentType);
  const documentSpecificInstruction = getDocumentSpecificExtractionInstruction(params.documentType);
  const qualityInstruction = params.qualityRetry
    ? "This is a quality retry because the first extraction was incomplete. Re-read the page carefully, including every visible commercial item row, handwritten/manual entries, small text, IDs, stamps, QR-adjacent text, and rotated/cropped regions. If the document has an item table, return each goods or service row in lineItems with its visible description, HSN/SAC, quantity, unit, rate, taxable amount, and tax values. Do not return empty fields when any requested value is visible. "
    : "";

  const extracted = await mapWithConcurrency(
    params.pageImages,
    PACKET_AI_CONCURRENCY,
    async (image, index) => {
    const raw = await callOpenRouter(
      [
        {
          role: "system",
          content:
            `Extract structured fields and visible text from procurement, logistics, transport, vehicle KYC, FASTag, quality certificate, and photo-evidence documents and return only JSON with keys "fields", "lineItems", and "visibleText". ` +
            `This document is a ${params.documentType}. Use only these field keys for this document type: ${allowedFieldKeysText}. ` +
            "visibleText must be a raw OCR-style transcription of the important visible text on the page. " +
            "If the page is blank, nearly blank, or shows only faint mirror-image show-through from the other side of the sheet, return empty fields, empty lineItems and empty visibleText. Never reconstruct or guess a document from faint or reversed print. " +
            IMAGE_HANDWRITTEN_EXTRACTION_INSTRUCTION +
            AMOUNT_EXTRACTION_INSTRUCTION +
            CONSIGNEE_EXTRACTION_INSTRUCTION +
            qualityInstruction +
            documentSpecificInstruction +
            lineItemInstruction +
            STAMP_SIGNATURE_EXTRACTION_INSTRUCTION +
            "For FASTag Toll Proof documents, extract statement reference, customer ID/name, statement period/date, vehicle number, tag account number, trip count, opening/credit/debit/closing balances, recharge/payment amount, toll plaza, and a compact toll transaction summary using the canonical FASTag keys. " +
            "For seller-issued documents, vendorName is the issuing supplier/seller/consignor and buyerName is the receiving buyer, excluding non-Kalika consignee/ship-to/recipient parties. " +
            "For Purchase Order or Amended Purchase Order documents, vendorName is the supplier/vendor receiving the order and buyerName is the purchaser issuing the order.",
        },
        {
          role: "user",
          content: [
            {
              type: "text",
              text:
                `Extract only clearly visible ${params.documentType} fields from ${params.fileName}. ` +
                "Treat printed and handwritten entries equally when they are readable.",
            },
            { type: "image_url", image_url: { url: image } },
          ],
        },
      ],
      { expectJson: true, model: params.model, reasoning: params.reasoning }
    );

    const parsed = safeJsonParse<{ fields?: Record<string, unknown>; lineItems?: unknown; visibleText?: unknown; text?: unknown; ocrText?: unknown }>(raw, {});
      return {
      fields: parsed.fields ?? {},
      // Each call sees a single page image, so the model's own page number is always 1; the
      // page's position here is what lets repeated copies of an invoice be recognised.
      lineItems: sanitizeLineItems(parsed.lineItems).map((item) => ({ ...item, sourcePage: index + 1 })),
      visibleText: toText(parsed.visibleText) || toText(parsed.ocrText) || toText(parsed.text),
      };
    }
  );

  const combinedFields = extracted.reduce<Record<string, unknown>>((acc, current) => {
    for (const [key, value] of Object.entries(current.fields ?? {})) {
      if (toText(value)) {
        acc[key] = value;
      }
    }
    return acc;
  }, {});
  const visibleTextPages = extracted.map((page) => page.visibleText).filter(Boolean);
  const visibleText = visibleTextPages.join("\n");
  const mappedFields = mapFields(combinedFields, params.documentType);
  const lineItems = normalizeExtractedCommercialLineItems({
    docType: params.documentType,
    lineItems: extracted.flatMap((page) => page.lineItems),
    // Kept in page order (empty pages included) so page numbers on line items line up.
    visibleTextPages: extracted.map((page) => page.visibleText),
    documentFields: mappedFields,
  });
  const fields = applyPoNumberLabelGuard(
    applyVisibleStoreEvidenceFallback(
      applyInvoicePoReferenceFallback(
        applyPhotoEvidenceVehicleVisibilityCopy(
          applyFastagDetailsFallback(
            applyEWayBillAddressFallback(
              applyConsigneeBuyerGuard(
                applyPurchaseOrderTermsFallback(
                  applyPurchaseOrderDateFallback(
                    applyInvoiceCommercialFieldFallback(
                      mappedFields,
                      params.documentType,
                      visibleText
                    ),
                    params.documentType,
                    visibleText
                  ),
                  params.documentType,
                  visibleText
                ),
                visibleText
              ),
              params.documentType,
              visibleText
            ),
            params.documentType,
            visibleText
          ),
          params.documentType
        ),
        params.documentType,
        visibleText
      ),
      params.documentType,
      visibleText
    ),
    visibleText
  );

  let doc: CaseDoc = {
    id: `${params.fileName}-${Date.now()}`,
    type: params.documentType,
    title: `${formatDocType(params.documentType)} — ${params.fileName}`,
    pages: params.pageImages.length,
    fields,
    lineItems,
    md: "",
    sourceHint: params.fileName,
    sourceFileName: params.fileName,
  };
  doc = applyVisibleDocTypeRefinement(doc, visibleTextPages);
  doc.md = buildMarkdown(doc, visibleTextPages);
  return doc;
}


export async function extractDataFromTextPages(params: {
  fileName: string;
  textPages: string[];
  documentType: DocType;
  model?: string;
  reasoning?: ExtractionReasoningOption;
  qualityRetry?: boolean;
}) {
  const allowedFieldKeys = getAllowedFieldKeysForDocType(params.documentType);
  const allowedFieldKeysText = allowedFieldKeys.join(", ");
  const lineItemInstruction = getLineItemExtractionInstruction(params.documentType);
  const documentSpecificInstruction = getDocumentSpecificExtractionInstruction(params.documentType);
  const qualityInstruction = params.qualityRetry
    ? "This is a quality retry because the first extraction was incomplete. Re-read the text carefully, capture every visible commercial item row in lineItems, and do not return empty fields when any requested value is visible. "
    : "";
  const visibleText = params.textPages.map((page, index) => `Page ${index + 1}: ${page}`).join("\n\n");

  if (!visibleText.trim()) {
    return fallbackDoc(params.fileName, params.documentType, {
      pages: Math.max(1, params.textPages.length),
    });
  }

  const raw = await callOpenRouter(
    [
      {
        role: "system",
        content:
          `Extract structured fields from procurement packet text and return only JSON with keys "fields", "lineItems", and "visibleText". ` +
          `This document is a ${params.documentType}. Use only these field keys for this document type: ${allowedFieldKeysText}. ` +
          TEXT_HANDWRITTEN_EXTRACTION_INSTRUCTION +
          AMOUNT_EXTRACTION_INSTRUCTION +
          CONSIGNEE_EXTRACTION_INSTRUCTION +
          qualityInstruction +
          documentSpecificInstruction +
          lineItemInstruction +
          STAMP_SIGNATURE_EXTRACTION_INSTRUCTION +
          "Use only information present in the visible text. For seller-issued documents, vendorName is the issuing supplier and buyerName is the receiving buyer, excluding non-Kalika consignee/ship-to/recipient parties. " +
          "For Purchase Order or Amended Purchase Order documents, vendorName is the supplier/vendor receiving the order and buyerName is the purchaser issuing the order.",
      },
      {
        role: "user",
        content: `File name: ${params.fileName}\n\nVisible text:\n${visibleText.slice(0, 24000)}`,
      },
    ],
    { expectJson: true, model: params.model, reasoning: params.reasoning }
  );

  const parsed = safeJsonParse<{ fields?: Record<string, unknown>; lineItems?: unknown; visibleText?: unknown }>(raw, {});
  const mappedFields = mapFields(parsed.fields ?? {}, params.documentType);
  const fields = applyPoNumberLabelGuard(
    applyVisibleStoreEvidenceFallback(
      applyInvoicePoReferenceFallback(
        applyPhotoEvidenceVehicleVisibilityCopy(
          applyFastagDetailsFallback(
            applyEWayBillAddressFallback(
              applyConsigneeBuyerGuard(
                applyPurchaseOrderTermsFallback(
                  applyPurchaseOrderDateFallback(
                    applyInvoiceCommercialFieldFallback(
                      mappedFields,
                      params.documentType,
                      visibleText
                    ),
                    params.documentType,
                    visibleText
                  ),
                  params.documentType,
                  visibleText
                ),
                visibleText
              ),
              params.documentType,
              visibleText
            ),
            params.documentType,
            visibleText
          ),
          params.documentType
        ),
        params.documentType,
        visibleText
      ),
      params.documentType,
      visibleText
    ),
    visibleText
  );
  const visibleTextPages = params.textPages;
  const lineItems = normalizeExtractedCommercialLineItems({
    docType: params.documentType,
    lineItems: sanitizeLineItems(parsed.lineItems),
    visibleTextPages,
    documentFields: mappedFields,
  });

  let doc: CaseDoc = {
    id: `${params.fileName}-${Date.now()}`,
    type: params.documentType,
    title: `${formatDocType(params.documentType)} — ${params.fileName}`,
    pages: Math.max(1, params.textPages.length),
    fields,
    lineItems,
    md: "",
    sourceHint: params.fileName,
    sourceFileName: params.fileName,
  };
  doc = applyVisibleDocTypeRefinement(doc, params.textPages);
  doc.md = buildMarkdown(doc, params.textPages);
  return doc;
}


export async function retryWeakImageExtraction(params: {
  document: CaseDoc;
  fileName: string;
  pageImages: string[];
  documentType: DocType;
}) {
  if (!params.pageImages.length || params.documentType === "Unknown" || !isWeakExtraction(params.document)) {
    return params.document;
  }

  const retryDocument = await extractDataFromImagePages({
    fileName: params.fileName,
    pageImages: params.pageImages,
    documentType: params.documentType,
    model: getQualityExtractionModel(),
    reasoning: getQualityExtractionReasoning(),
    qualityRetry: true,
  });

  return !isWeakExtraction(retryDocument)
    ? mergeExtractedDocs(retryDocument, params.document)
    : mergeExtractedDocs(params.document, retryDocument);
}


export async function retryWeakPdfTextExtractionFromImages(params: {
  document: CaseDoc;
  fileName: string;
  bytes: Uint8Array;
  documentType: DocType;
}) {
  if (!needsImageFallbackForTextExtraction(params.document)) {
    return params.document;
  }

  const pageImages = await renderPdfToImagePages(params.bytes, { sourceName: params.fileName });
  if (!pageImages.length) {
    return params.document;
  }

  const imageDocumentType =
    params.documentType === "Unknown"
      ? await classifyDocumentFromImage(pageImages[0], params.fileName)
      : params.documentType;

  if (imageDocumentType === "Unknown") {
    return params.document;
  }

  const retryDocument = await extractDataFromImagePages({
    fileName: params.fileName,
    pageImages,
    documentType: imageDocumentType,
    model: getQualityExtractionModel(),
    reasoning: getQualityExtractionReasoning(),
    qualityRetry: true,
  });

  return !isWeakExtraction(retryDocument)
    ? mergeExtractedDocs(retryDocument, params.document)
    : mergeExtractedDocs(params.document, retryDocument);
}
