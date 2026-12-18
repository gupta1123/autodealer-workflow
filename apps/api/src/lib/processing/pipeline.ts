import { summarizeCase } from "@/lib/case-summary";
import { DEFAULT_COMPARISON_OPTIONS, readComparisonOptions } from "@/lib/comparison";
import { FIELD_LABELS } from "@/lib/document-schema";
import { getPersistedPacketFieldConfiguration } from "@/lib/field-settings-service";
import { invoiceIdentityEvidence } from "@/lib/line-items";
import { createSupabaseAdminClient } from "@/lib/supabase/admin";
import { verifyGroupedCaseDocuments } from "@/services/verification";
import type { CaseAnalysisMode, CaseDoc, FieldKey, Mismatch } from "@/types/pipeline";
import { timeStage } from "./openrouter";
import { applyConsigneeBuyerGuardToDocuments, enrichCommercialAmounts } from "./pipeline/commercial-amounts";
import { PDF_SMART_SPLIT_MAX_PAGES, STORAGE_BUCKET, WEIGHT_MISMATCH_FIELDS } from "./pipeline/constants";
import { fallbackDoc, inferDocTypeFromFilename } from "./pipeline/doc-refinement";
import { enrichFastagContinuationDocs } from "./pipeline/eway-and-fastag";
import { collapseDuplicateInvoiceCopies, needsImageFallbackForTextExtraction } from "./pipeline/invoice-copies";
import { applyIdentifierQualityGuards, enrichCorroboratedVehicleNumbers, enrichEWayBillCoreFields, enrichEWayBillParties, enrichGstinConsensusValues, enrichInvoiceEWayBillNumbers, enrichPurchaseOrderCoreFields, enrichWeighmentVehicleNumbers, normalizeIdentifierDisplayFields } from "./pipeline/packet-consensus";
import { type PipelineCheckpoint, extractDataFromImagePages, extractDataFromTextPages, extractPdfDocumentGroups, pdfGroupCheckpointKey, retryWeakImageExtraction, retryWeakPdfTextExtractionFromImages } from "./pipeline/page-extraction";
import { type PdfPageImageStore, emptyPageImageStore, extractPdfTextPages, getFileMimeType, hasMeaningfulTextPages, imageBytesToProviderDataUrl, renderPdfToImagePages, renderPdfToImageStore } from "./pipeline/pdf-media";
import { type PdfDocumentGroup, classifyDocumentFromImage, classifyDocumentFromText, dropRedundantPdfGroups, splitPdfIntoDocumentGroups } from "./pipeline/pdf-splitting";
import { formatNumberForField, normalizeWeightForDisplay } from "./pipeline/shared-helpers";


export function enrichProcessedDocuments(documents: CaseDoc[]) {
  const withFastag = enrichFastagContinuationDocs(documents);
  const withGstin = enrichGstinConsensusValues(withFastag);
  const withPoCore = enrichPurchaseOrderCoreFields(withGstin);
  const withEWayCore = enrichEWayBillCoreFields(withPoCore);
  const withIdentifierQuality = applyIdentifierQualityGuards(withEWayCore);
  const withInvoiceEWay = enrichInvoiceEWayBillNumbers(withIdentifierQuality);
  const withParties = enrichEWayBillParties(withInvoiceEWay);
  const withVehicles = enrichCorroboratedVehicleNumbers(enrichWeighmentVehicleNumbers(withParties));
  const withConsigneeGuard = applyConsigneeBuyerGuardToDocuments(withVehicles);
  const finished = applyIdentifierQualityGuards(normalizeIdentifierDisplayFields(enrichCommercialAmounts(withConsigneeGuard)));
  const pages = finished.map(doc => ({type: doc.type, fields: doc.fields, markdown: doc.md}));
  return finished.map((doc, i) => ({...doc, fields: {...doc.fields, ...invoiceIdentityEvidence(pages[i], pages)}}));
}


function buildProcessedVerificationResult(
  verificationResult: ReturnType<typeof verifyGroupedCaseDocuments>
) {
  const mismatches: Mismatch[] = verificationResult.mismatches.map((mismatch) => ({
    ...mismatch,
    ...buildMismatchCopy(mismatch),
  }));

  return {
    verificationGroups: verificationResult.groups,
    mismatches,
  };
}


function buildMismatchCopy(mismatch: Omit<Mismatch, "analysis" | "fixPlan">): Pick<Mismatch, "analysis" | "fixPlan"> {
  const lineItemLabels: Record<string, string> = {
    "lineItems.unmatchedDocumentLine": "Document line item",
    "lineItems.unmatchedInvoiceLine": "Invoice line item",
    "lineItems.uninvoicedPoLine": "PO line item",
    "lineItems.quantityExceeded": "Line item quantity",
    "lineItems.quantityMismatch": "Line item quantity",
    "lineItems.rateMismatch": "Line item rate",
    "lineItems.unitMismatch": "Line item unit",
    "lineItems.hsnSacMismatch": "Line item HSN/SAC",
    "lineItems.amountMismatch": "Line item amount",
  };
  const label = lineItemLabels[mismatch.field] ?? FIELD_LABELS[mismatch.field as FieldKey] ?? mismatch.field;

  if (WEIGHT_MISMATCH_FIELDS.has(mismatch.field as FieldKey)) {
    const normalizedWeights = mismatch.values
      .map((entry) => normalizeWeightForDisplay(entry.value))
      .filter((value): value is { raw: string; kg: number } => Boolean(value));

    if (normalizedWeights.length >= 2) {
      const [first, second] = normalizedWeights;
      const difference = Math.abs(first.kg - second.kg);
      return {
        analysis:
          `${label} differs after unit normalization: ${first.raw} = ${formatNumberForField(first.kg)} kg, ` +
          `${second.raw} = ${formatNumberForField(second.kg)} kg. Difference: ${formatNumberForField(difference)} kg.`,
        fixPlan:
          `1. Confirm the correct ${label.toLowerCase()} from the source document.\n` +
          "2. If one document is rounded, verify the allowed tolerance with operations.\n" +
          "3. Correct or replace the inconsistent file, then run analysis again.",
      };
    }
  }

  return {
    analysis: `${label} does not reconcile across the uploaded documents. Review the packet before approval.`,
    fixPlan: `1. Confirm the correct ${label.toLowerCase()} from the source document.\n2. Correct or replace the inconsistent file.\n3. Run analysis again before accepting the case.`,
  };
}


export function verifyProcessedDocuments(
  documents: CaseDoc[],
  comparisonOptions: ReturnType<typeof readComparisonOptions>
) {
  const verificationResult = verifyGroupedCaseDocuments(
    enrichProcessedDocuments(collapseDuplicateInvoiceCopies(documents)),
    comparisonOptions
  );
  return buildProcessedVerificationResult(verificationResult);
}


// Structured progress for the UI: which step is running and how many of its units have finished.
export type ProgressDetail = {
  step: "render" | "group" | "extract";
  done: number;
  total: number;
  pages?: number;
  fileIndex?: number;
  fileCount?: number;
};


// Extracts every document from one file (image or PDF). Shared by stored-case processing and the
// extraction test endpoint so both run the same classification and extraction path.
export async function extractFileDocuments(params: {
  bytes: Uint8Array;
  fileName: string;
  mimeType?: string | null;
  analysisMode: CaseAnalysisMode;
  position?: string;
  checkpoint?: PipelineCheckpoint;
  onProgress?: (phase: number, stage: string, detail?: ProgressDetail) => Promise<void> | void;
}): Promise<CaseDoc[]> {
  const { bytes, fileName, analysisMode } = params;
  const position = params.position ?? "1 of 1";
  const mimeType = getFileMimeType(fileName, params.mimeType ?? null);

  let fileDocuments: CaseDoc[] = [];
  if (mimeType.startsWith("image/")) {
    await params.onProgress?.(0.35, `Extracting file ${position}: ${fileName}`);
    const image = await imageBytesToProviderDataUrl(bytes, mimeType, fileName);
    const documentType = await classifyDocumentFromImage(image, fileName);
    let document = await extractDataFromImagePages({
      fileName,
      pageImages: [image],
      documentType,
    });
    document = await retryWeakImageExtraction({
      document,
      fileName,
      pageImages: [image],
      documentType,
    });
    fileDocuments = [document];
  } else if (mimeType === "application/pdf") {
    const textPages = await extractPdfTextPages(bytes);
    // Standard mode keeps one case, but a packet can still contain multiple documents.
    if (analysisMode === "smart_split" || textPages.length > 1) {
      await params.onProgress?.(0.02, `Rendering PDF pages (${position})`, { step: "render", done: 0, total: 1 });

      const savedGroups = params.checkpoint?.get<PdfDocumentGroup[]>("groups");
      const allGroupsExtracted =
        !!savedGroups &&
        dropRedundantPdfGroups(savedGroups).every((group) =>
          params.checkpoint?.get(pdfGroupCheckpointKey(group))
        );

      let pageImages: PdfPageImageStore = emptyPageImageStore();
      if (!allGroupsExtracted) {
        try {
          pageImages = await timeStage("render", () =>
            renderPdfToImageStore(bytes, {
              maxPages: PDF_SMART_SPLIT_MAX_PAGES,
              sourceName: fileName,
            })
          );
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error ?? "Unknown error");
          if (!hasMeaningfulTextPages(textPages)) {
            throw new Error(
              `Unable to render scanned PDF "${fileName}". Install poppler-utils/pdftoppm in the API runtime. ${reason}`
            );
          }
          console.warn(`Unable to render PDF "${fileName}" for smart split image fallback. Continuing with text only. ${reason}`);
        }
      }

      try {
        const pagesNotRendered = Math.max(0, textPages.length - Math.max(pageImages.length, PDF_SMART_SPLIT_MAX_PAGES));
        if (pagesNotRendered > 0 && pageImages.length > 0) {
          console.warn(
            `[packet-processing] "${fileName}" has ${textPages.length} pages; pages beyond ${pageImages.length} are not analysed.`
          );
        }

        if (!savedGroups) {
          await params.onProgress?.(0.06, `Finding documents in the PDF (${position})`, {
            step: "group",
            done: 0,
            total: 1,
            pages: Math.max(textPages.length, pageImages.length),
          });
        }
        const groups =
          savedGroups ??
          (await timeStage("group", () =>
            splitPdfIntoDocumentGroups({
              fileName,
              textPages,
              pageImages,
              onBatchDone: async (done, total) => {
                await params.onProgress?.(
                  0.06 + (done / Math.max(1, total)) * 0.19,
                  `Finding documents in the PDF (${position})`,
                  { step: "group", done, total, pages: Math.max(textPages.length, pageImages.length) }
                );
              },
            })
          ));
        if (!savedGroups) await params.checkpoint?.set("groups", groups);

        fileDocuments = await timeStage("extract", () => extractPdfDocumentGroups({
          fileName,
          textPages,
          pageImages,
          groups,
          checkpoint: params.checkpoint,
          onGroupProgress: async ({ done, total }) => {
            await params.onProgress?.(
              0.25 + (done / Math.max(1, total)) * 0.75,
              `Extracting documents: ${done} of ${total} done`,
              { step: "extract", done, total }
            );
          },
        }));
        if (pagesNotRendered > 0 && fileDocuments.length) {
          const last = fileDocuments[fileDocuments.length - 1];
          fileDocuments[fileDocuments.length - 1] = {
            ...last,
            md: `${last.md}\n\n> Pages ${pageImages.length + 1}-${textPages.length} of this PDF were not analysed (limit ${pageImages.length} pages).`,
          };
        }
      } finally {
        pageImages.cleanup();
      }
    } else if (hasMeaningfulTextPages(textPages)) {
      const documentType = await classifyDocumentFromText(textPages, fileName);
      let document = await extractDataFromTextPages({
        fileName,
        textPages,
        documentType,
      });
      if (needsImageFallbackForTextExtraction(document)) {
        await params.onProgress?.(0.45, `Rereading PDF images for handwritten content ${position}: ${fileName}`);

        try {
          document = await retryWeakPdfTextExtractionFromImages({
            document,
            fileName,
            bytes,
            documentType,
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error ?? "Unknown error");
          console.warn(`Unable to render PDF "${fileName}" for handwritten image fallback. Continuing with text extraction. ${reason}`);
        }
      }
      fileDocuments = [document];
    } else {
      await params.onProgress?.(0.25, `Rendering scanned PDF ${position}: ${fileName}`);

      let pageImages: string[] = [];
      try {
        pageImages = await renderPdfToImagePages(bytes, { sourceName: fileName });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error ?? "Unknown error");
        throw new Error(
          `Unable to render scanned PDF "${fileName}". Install poppler-utils/pdftoppm in the API runtime. ${reason}`
        );
      }

      if (pageImages.length === 0) {
        const document = fallbackDoc(fileName, inferDocTypeFromFilename(fileName), {
          pages: Math.max(1, textPages.length),
        });
        fileDocuments = [document];
      } else {
        const documentType = await classifyDocumentFromImage(pageImages[0], fileName);
        let document = await extractDataFromImagePages({
          fileName,
          pageImages,
          documentType,
        });
        document = await retryWeakImageExtraction({
          document,
          fileName,
          pageImages,
          documentType,
        });
        const skippedPages = Math.max(0, textPages.length - pageImages.length);
        if (skippedPages > 0) {
          // pdftoppm is capped at PDF_RENDER_MAX_PAGES; say so instead of silently dropping pages.
          console.warn(
            `[packet-processing] "${fileName}" has ${textPages.length} pages but only ${pageImages.length} were rendered (PACKET_PDF_RENDER_MAX_PAGES).`
          );
          document = {
            ...document,
            pages: Math.max(document.pages, textPages.length),
            md: `${document.md}\n\n> Only the first ${pageImages.length} of ${textPages.length} pages of this scanned PDF were analysed.`,
          };
        }
        fileDocuments = [document];
      }
    }
  } else {
    fileDocuments = [fallbackDoc(fileName, inferDocTypeFromFilename(fileName))];
  }

  for (const document of fileDocuments) {
    document.sourceHint = document.sourceHint ?? fileName;
    document.sourceFileName = document.sourceFileName ?? fileName;
  }
  return fileDocuments;
}


export async function processStoredCaseFiles(params: {
  caseId: string;
  fieldConfiguration?: Awaited<ReturnType<typeof getPersistedPacketFieldConfiguration>>;
  analysisMode?: CaseAnalysisMode;
  comparisonOptions?: unknown;
  checkpoint?: PipelineCheckpoint;
  onProgress?: (details: { progress: number; stage: string; detail?: ProgressDetail }) => Promise<void> | void;
}) {
  const supabase = createSupabaseAdminClient();
  if(process.env.TEAM_ACCESS_ENFORCEMENT==='true'&&!params.fieldConfiguration) {
    throw new Error('Authorized organization field configuration is required.');
  }
  const fieldConfiguration = params.fieldConfiguration ?? await getPersistedPacketFieldConfiguration();
  const comparisonOptions = readComparisonOptions(params.comparisonOptions ?? DEFAULT_COMPARISON_OPTIONS);
  const analysisMode = params.analysisMode ?? "standard";

  const { data: files, error: filesError } = await supabase
    .from("packet_case_files")
    .select("id, original_name, storage_bucket, storage_path, mime_type")
    .eq("case_id", params.caseId)
    .order("created_at", { ascending: true });

  if (filesError) {
    throw filesError;
  }

  if (!files?.length) {
    throw new Error("No files found for this case.");
  }

  const documents: CaseDoc[] = [];

  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    const bucket = file.storage_bucket || STORAGE_BUCKET;
    const fileProgress = (phase: number) =>
      Math.min(79, Math.max(5, Math.round(5 + ((index + phase) / files.length) * 72)));

    await params.onProgress?.({
      progress: fileProgress(0.05),
      stage: `Reading file ${index + 1} of ${files.length}: ${file.original_name}`,
    });

    const download = await supabase.storage.from(bucket).download(file.storage_path);
    if (download.error) {
      throw download.error;
    }

    const scope = `${file.id}:${analysisMode}:${PDF_SMART_SPLIT_MAX_PAGES}:`;
    const fileCheckpoint: PipelineCheckpoint | undefined = params.checkpoint && {
      get: (key) => params.checkpoint!.get(scope + key),
      set: (key, value) => params.checkpoint!.set(scope + key, value),
    };

    const fileDocuments = await extractFileDocuments({
      bytes: new Uint8Array(await download.data.arrayBuffer()),
      fileName: file.original_name,
      mimeType: file.mime_type,
      analysisMode,
      checkpoint: fileCheckpoint,
      position: `${index + 1} of ${files.length}`,
      onProgress: (phase, stage, detail) =>
        params.onProgress?.({
          progress: fileProgress(phase),
          stage,
          detail: detail && { ...detail, fileIndex: index + 1, fileCount: files.length },
        }),
    });
    documents.push(...fileDocuments);
  }

  return finalizeExtractedDocuments({
    documents,
    comparisonOptions,
    analysisMode,
    fieldConfiguration,
    onProgress: params.onProgress,
  });
}


// Collapses duplicate invoice copies, enriches, compares and summarizes extracted documents.
export async function finalizeExtractedDocuments(params: {
  documents: CaseDoc[];
  comparisonOptions: ReturnType<typeof readComparisonOptions>;
  analysisMode: CaseAnalysisMode;
  fieldConfiguration: Awaited<ReturnType<typeof getPersistedPacketFieldConfiguration>>;
  onProgress?: (details: { progress: number; stage: string; detail?: ProgressDetail }) => Promise<void> | void;
}) {
  const { comparisonOptions, analysisMode, fieldConfiguration } = params;
  const canonicalDocuments = collapseDuplicateInvoiceCopies(params.documents);
  const enrichedDocuments = enrichProcessedDocuments(canonicalDocuments);
  const verificationResult = buildProcessedVerificationResult(
    verifyGroupedCaseDocuments(enrichedDocuments, comparisonOptions)
  );
  await params.onProgress?.({
    progress: 80,
    stage: `Comparing ${enrichedDocuments.length} extracted documents across ${verificationResult.verificationGroups.length} packet group${verificationResult.verificationGroups.length === 1 ? "" : "s"}`,
  });

  await params.onProgress?.({ progress: 92, stage: "Finalizing case summary" });
  const summary = summarizeCase(enrichedDocuments, verificationResult.mismatches, fieldConfiguration);

  return {
    documents: enrichedDocuments,
    mismatches: verificationResult.mismatches,
    summary,
    comparisonOptions,
    analysisMode,
    fieldConfiguration,
    verificationGroups: verificationResult.verificationGroups,
  };
}

export { type ExtractionReviewSummary, reviewAndCorrectExtractedDocuments } from "./pipeline/extraction-review";
export { type PipelineCheckpoint } from "./pipeline/page-extraction";
export { type TermsComplianceChecklistItem, assessCaseTermsComplianceDetailed, assessCaseTermsCompliance } from "./pipeline/terms-compliance";
