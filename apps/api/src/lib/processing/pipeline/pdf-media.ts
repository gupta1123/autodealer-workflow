import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { PDF_RENDER_DPI, PDF_RENDER_JPEG_QUALITY, PDF_RENDER_MAX_PAGES, PDF_RENDER_PARALLEL_RANGES, PROVIDER_IMAGE_HARD_LIMIT_BYTES, PROVIDER_IMAGE_MAX_DIMENSION, PROVIDER_IMAGE_TARGET_BYTES, execFileAsync } from "./constants";
import { mapWithConcurrency } from "./shared-helpers";


function resolvePdfJsWorkerSrc() {
  const candidates = [
    path.resolve(process.cwd(), "node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"),
    path.resolve(process.cwd(), "../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"),
    path.resolve(process.cwd(), "../../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"),
    path.resolve(process.cwd(), "../../../node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"),
  ];

  const existingPath = candidates.find((candidate) => fs.existsSync(candidate));
  if (!existingPath) {
    throw new Error("Unable to locate pdfjs-dist worker file in node_modules.");
  }

  return pathToFileURL(existingPath).href;
}


const PDFJS_WORKER_SRC = resolvePdfJsWorkerSrc();


export function getFileMimeType(fileName: string, mimeType: string | null) {
  if (mimeType) return mimeType;
  const lower = fileName.toLowerCase();
  if (lower.endsWith(".pdf")) return "application/pdf";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  return "image/jpeg";
}


function bufferToDataUrl(data: Uint8Array, mimeType: string) {
  return `data:${mimeType};base64,${Buffer.from(data).toString("base64")}`;
}


function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** index;
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}


function normalizeImageMimeType(mimeType: string) {
  const lower = mimeType.toLowerCase();
  if (lower === "image/jpg") return "image/jpeg";
  if (lower.startsWith("image/")) return lower;
  return "image/jpeg";
}


function isProviderSafeImageMimeType(mimeType: string) {
  return ["image/jpeg", "image/png", "image/webp"].includes(normalizeImageMimeType(mimeType));
}


async function compressImageForProvider(input: Buffer, label: string) {
  const dimensionSteps = [
    PROVIDER_IMAGE_MAX_DIMENSION,
    2800,
    2400,
    2000,
    1600,
    1200,
  ].filter((value, index, values) => Number.isFinite(value) && value > 0 && values.indexOf(value) === index);
  const qualitySteps = [86, 80, 74, 68, 62, 56];
  let smallest: Buffer | null = null;
  let lastError: unknown = null;

  for (const dimension of dimensionSteps) {
    for (const quality of qualitySteps) {
      try {
        const output = await sharp(input, { failOn: "none" })
          .rotate()
          .resize({
            width: dimension,
            height: dimension,
            fit: "inside",
            withoutEnlargement: true,
          })
          .jpeg({
            quality,
            progressive: true,
            force: true,
          })
          .toBuffer();

        if (!smallest || output.byteLength < smallest.byteLength) {
          smallest = output;
        }
        if (output.byteLength <= PROVIDER_IMAGE_TARGET_BYTES) {
          return { bytes: output, mimeType: "image/jpeg" };
        }
      } catch (error) {
        lastError = error;
      }
    }
  }

  if (smallest && smallest.byteLength <= PROVIDER_IMAGE_HARD_LIMIT_BYTES) {
    return { bytes: smallest, mimeType: "image/jpeg" };
  }

  const reason = lastError instanceof Error ? lastError.message : "compression did not reach a safe size";
  throw new Error(
    `Unable to prepare "${label}" for analysis. Image remains above the ${formatBytes(PROVIDER_IMAGE_HARD_LIMIT_BYTES)} provider limit after compression (${reason}).`
  );
}


export async function imageBytesToProviderDataUrl(data: Uint8Array, mimeType: string, label: string) {
  const normalizedMimeType = normalizeImageMimeType(mimeType);
  const input = Buffer.from(data);
  if (input.byteLength <= PROVIDER_IMAGE_TARGET_BYTES && isProviderSafeImageMimeType(normalizedMimeType)) {
    return bufferToDataUrl(input, normalizedMimeType);
  }

  try {
    const compressed = await compressImageForProvider(input, label);
    if (compressed.bytes.byteLength < input.byteLength || input.byteLength > PROVIDER_IMAGE_HARD_LIMIT_BYTES) {
      console.info(
        `[packet-processing] compressed image for provider: ${label} ${formatBytes(input.byteLength)} -> ${formatBytes(compressed.bytes.byteLength)}`
      );
    }
    return bufferToDataUrl(compressed.bytes, compressed.mimeType);
  } catch (error) {
    if (input.byteLength <= PROVIDER_IMAGE_HARD_LIMIT_BYTES && isProviderSafeImageMimeType(normalizedMimeType)) {
      console.warn(
        `[packet-processing] image compression failed for ${label}; using original ${formatBytes(input.byteLength)} image. ${error instanceof Error ? error.message : String(error ?? "")}`
      );
      return bufferToDataUrl(input, normalizedMimeType);
    }
    throw error;
  }
}


export function hasMeaningfulTextPages(textPages: string[]) {
  return textPages.some((page) => page.replace(/\s+/g, "").length > 20);
}


function renderedPageNumber(fileName: string) {
  const match = fileName.match(/-(\d+)\.jpg$/);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}


// Number of pages in the PDF, or null when poppler's pdfinfo cannot read it.
async function readPdfPageCount(inputPath: string) {
  try {
    const { stdout } = await execFileAsync("pdfinfo", [inputPath]);
    const pages = Number(String(stdout).match(/^Pages:\s+(\d+)/m)?.[1]);
    return Number.isFinite(pages) && pages > 0 ? pages : null;
  } catch {
    return null;
  }
}


// Scanned pages are JPEGs inside the PDF, so rendering to JPEG is ~20x faster than PNG
// (measured: 57 s -> 1.2 s for 20 pages). Page ranges render in parallel.
export async function renderPdfToImagePages(data: Uint8Array, options?: { maxPages?: number; sourceName?: string }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "packet-pdf-"));
  const inputPath = path.join(tmpDir, "input.pdf");
  const outputPrefix = path.join(tmpDir, "page");
  const maxPages = options?.maxPages ?? PDF_RENDER_MAX_PAGES;

  try {
    fs.writeFileSync(inputPath, Buffer.from(data));
    const lastPage = Math.min(maxPages, (await readPdfPageCount(inputPath)) ?? maxPages);
    const rangeCount = Math.max(1, Math.min(PDF_RENDER_PARALLEL_RANGES, lastPage));
    const rangeSize = Math.ceil(lastPage / rangeCount);
    const ranges = Array.from({ length: rangeCount }, (_, index) => ({
      first: index * rangeSize + 1,
      last: Math.min(lastPage, (index + 1) * rangeSize),
    })).filter((range) => range.first <= range.last);

    await Promise.all(
      ranges.map((range) =>
        execFileAsync("pdftoppm", [
          "-r",
          String(PDF_RENDER_DPI),
          "-jpeg",
          "-jpegopt",
          `quality=${PDF_RENDER_JPEG_QUALITY}`,
          "-f",
          String(range.first),
          "-l",
          String(range.last),
          inputPath,
          outputPrefix,
        ])
      )
    );

    const pageFileNames = fs
      .readdirSync(tmpDir)
      .filter((fileName) => fileName.startsWith("page-") && fileName.endsWith(".jpg"))
      .sort((left, right) => renderedPageNumber(left) - renderedPageNumber(right));

    return await mapWithConcurrency(pageFileNames, 3, async (fileName) => {
      const bytes = fs.readFileSync(path.join(tmpDir, fileName));
      return imageBytesToProviderDataUrl(bytes, "image/jpeg", `${options?.sourceName ?? "PDF"} ${fileName}`);
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}


export async function extractPdfTextPages(data: Uint8Array) {
  const pdfjsLib = await import("pdfjs-dist/legacy/build/pdf.mjs");
  if ("GlobalWorkerOptions" in pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
  }
  const pdf = await (pdfjsLib as typeof pdfjsLib & {
    getDocument(source: Record<string, unknown>): {
      promise: Promise<{
        numPages: number;
        getPage(pageNumber: number): Promise<{
          getTextContent(): Promise<{
            items: Array<{ str?: string }>;
          }>;
        }>;
      }>;
    };
  }).getDocument({
    data,
    disableWorker: true,
  }).promise;
  const pages: string[] = [];

  for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
    const page = await pdf.getPage(pageNumber);
    const textContent = await page.getTextContent();
    const text = textContent.items
      .map((item) => ("str" in item && typeof item.str === "string" ? item.str : ""))
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
    pages.push(text);
  }

  return pages;
}


// A blank scan side is near-uniform with almost no ink; a page with any print, stamp or photo
// has far more tonal spread (measured: blank sides 2.8-8.1, content pages 32+).
export async function isLikelyBlankPageImage(dataUrl: string) {
  try {
    const comma = dataUrl.indexOf(",");
    if (comma < 0) return false;
    const image = sharp(Buffer.from(dataUrl.slice(comma + 1), "base64")).greyscale();
    const { channels } = await image.clone().stats();
    if ((channels[0]?.stdev ?? Infinity) >= 10) return false;
    const { data } = await image.clone().resize({ width: 400 }).raw().toBuffer({ resolveWithObject: true });
    const threshold = (channels[0]?.mean ?? 255) - 45;
    let ink = 0;
    for (const value of data) if (value < threshold) ink += 1;
    return ink / Math.max(1, data.length) < 0.005;
  } catch {
    return false;
  }
}
