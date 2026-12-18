import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import { PDF_RENDER_DPI, PDF_RENDER_JPEG_QUALITY, PDF_RENDER_MAX_PAGES, PDF_RENDER_PARALLEL_RANGES, PROVIDER_IMAGE_HARD_LIMIT_BYTES, PROVIDER_IMAGE_MAX_DIMENSION, PROVIDER_IMAGE_TARGET_BYTES, execFileAsync } from "./constants";
import { mapWithConcurrency } from "./shared-helpers";

// Prevent libvips from pinning hundreds of MB of decoded bitmaps in C++ RAM on 512 MB dynos.
sharp.cache(false);
sharp.concurrency(1);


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


export type PdfPageImageStore = {
  readonly length: number;
  readonly byteSizes: number[];
  getDataUrl(index: number): string;
  getRange(start: number, end: number): string[];
  isBlank(index: number): Promise<boolean>;
  cleanup(): void;
};

export type PageImageSource = string[] | PdfPageImageStore;

export const emptyPageImageStore = (): PdfPageImageStore => ({
  length: 0,
  byteSizes: [],
  getDataUrl: () => "",
  getRange: () => [],
  isBlank: async () => false,
  cleanup: () => {},
});

export function pageImageCount(source: PageImageSource): number {
  return source.length;
}

export function getPageImageAt(source: PageImageSource, index: number): string {
  if (Array.isArray(source)) return source[index] ?? "";
  return source.getDataUrl(index);
}

export function getPageImageRange(source: PageImageSource, start: number, end: number): string[] {
  if (Array.isArray(source)) return source.slice(start, end);
  return source.getRange(start, end);
}

export function pageImageBudgetInputs(source: PageImageSource): Array<string | number> {
  return Array.isArray(source) ? source : source.byteSizes;
}

export function isPageImageBlank(source: PageImageSource, index: number): Promise<boolean> {
  if (Array.isArray(source)) {
    const img = source[index];
    return img ? isLikelyBlankPageImage(img) : Promise.resolve(false);
  }
  return source.isBlank(index);
}

async function isLikelyBlankSharpImage(image: sharp.Sharp) {
  const { channels } = await image.clone().stats();
  if ((channels[0]?.stdev ?? Infinity) >= 10) return false;
  const { data } = await image.clone().resize({ width: 400 }).raw().toBuffer({ resolveWithObject: true });
  const threshold = (channels[0]?.mean ?? 255) - 45;
  let ink = 0;
  for (const value of data) if (value < threshold) ink += 1;
  return ink / Math.max(1, data.length) < 0.005;
}

async function prepareRenderedJpegOnDisk(filePath: string, label: string): Promise<number> {
  const stat = fs.statSync(filePath);
  if (stat.size <= PROVIDER_IMAGE_TARGET_BYTES) return stat.size;
  const input = fs.readFileSync(filePath);
  try {
    const compressed = await compressImageForProvider(input, label);
    if (compressed.bytes.byteLength < input.byteLength || input.byteLength > PROVIDER_IMAGE_HARD_LIMIT_BYTES) {
      console.info(
        `[packet-processing] compressed image for provider: ${label} ${formatBytes(input.byteLength)} -> ${formatBytes(compressed.bytes.byteLength)}`
      );
    }
    fs.writeFileSync(filePath, compressed.bytes);
    return compressed.bytes.byteLength;
  } catch (error) {
    if (input.byteLength <= PROVIDER_IMAGE_HARD_LIMIT_BYTES) {
      console.warn(
        `[packet-processing] image compression failed for ${label}; using original ${formatBytes(input.byteLength)} image. ${error instanceof Error ? error.message : String(error ?? "")}`
      );
      return input.byteLength;
    }
    throw error;
  }
}

// Scanned pages are JPEGs inside the PDF, so rendering to JPEG is ~20x faster than PNG.
// Keeps compressed JPEGs on /tmp disk so only the active 1-4 pages per AI request enter RAM.
export async function renderPdfToImageStore(
  data: Uint8Array,
  options?: { maxPages?: number; sourceName?: string }
): Promise<PdfPageImageStore> {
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
    // Drop the raw PDF copy from /tmp immediately after rendering.
    fs.rmSync(inputPath, { force: true });

    const pagePaths = fs
      .readdirSync(tmpDir)
      .filter((fileName) => fileName.startsWith("page-") && fileName.endsWith(".jpg"))
      .sort((left, right) => renderedPageNumber(left) - renderedPageNumber(right))
      .map((fileName) => path.join(tmpDir, fileName));

    const byteSizes = await mapWithConcurrency(pagePaths, 2, async (filePath) =>
      prepareRenderedJpegOnDisk(filePath, `${options?.sourceName ?? "PDF"} ${path.basename(filePath)}`)
    );

    let cleaned = false;
    const blankCache = new Map<number, boolean>();
    const readOne = (index: number) => {
      if (cleaned || index < 0 || index >= pagePaths.length) return "";
      const bytes = fs.readFileSync(pagePaths[index]);
      return `data:image/jpeg;base64,${bytes.toString("base64")}`;
    };

    return {
      length: pagePaths.length,
      byteSizes,
      getDataUrl: readOne,
      getRange(start: number, end: number) {
        const clampedStart = Math.max(0, start);
        const clampedEnd = Math.min(pagePaths.length, end);
        const result: string[] = [];
        for (let i = clampedStart; i < clampedEnd; i += 1) result.push(readOne(i));
        return result;
      },
      async isBlank(index: number) {
        if (cleaned || index < 0 || index >= pagePaths.length) return false;
        const cached = blankCache.get(index);
        if (cached !== undefined) return cached;
        try {
          const blank = await isLikelyBlankSharpImage(sharp(pagePaths[index], { failOn: "none" }).greyscale());
          blankCache.set(index, blank);
          return blank;
        } catch {
          return false;
        }
      },
      cleanup() {
        if (cleaned) return;
        cleaned = true;
        blankCache.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw error;
  }
}

export async function renderPdfToImagePages(data: Uint8Array, options?: { maxPages?: number; sourceName?: string }) {
  const store = await renderPdfToImageStore(data, options);
  try {
    return store.getRange(0, store.length);
  } finally {
    store.cleanup();
  }
}

async function extractPdfTextPagesWithPoppler(data: Uint8Array): Promise<string[] | null> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "packet-text-"));
  const inputPath = path.join(tmpDir, "input.pdf");
  try {
    fs.writeFileSync(inputPath, Buffer.from(data));
    const { stdout } = await execFileAsync("pdftotext", ["-enc", "UTF-8", inputPath, "-"], {
      maxBuffer: 32 * 1024 * 1024,
    });
    const rawPages = String(stdout ?? "").split("\f");
    // pdftotext appends a trailing form-feed after the last page.
    if (rawPages.length > 1 && rawPages[rawPages.length - 1].trim() === "") rawPages.pop();
    return rawPages.map((page) => page.replace(/\s+/g, " ").trim());
  } catch {
    return null;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function extractPdfTextPages(data: Uint8Array) {
  const popplerPages = await extractPdfTextPagesWithPoppler(data);
  if (popplerPages && popplerPages.length > 0) return popplerPages;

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
          cleanup?: () => void;
        }>;
        destroy?: () => Promise<void>;
      }>;
    };
  }).getDocument({
    data: data.slice(),
    disableWorker: true,
  }).promise;
  try {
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
      page.cleanup?.();
    }
    return pages;
  } finally {
    await pdf.destroy?.();
  }
}

// A blank scan side is near-uniform with almost no ink; a page with any print, stamp or photo
// has far more tonal spread (measured: blank sides 2.8-8.1, content pages 32+).
export async function isLikelyBlankPageImage(dataUrl: string) {
  try {
    const comma = dataUrl.indexOf(",");
    if (comma < 0) return false;
    return await isLikelyBlankSharpImage(sharp(Buffer.from(dataUrl.slice(comma + 1), "base64"), { failOn: "none" }).greyscale());
  } catch {
    return false;
  }
}
