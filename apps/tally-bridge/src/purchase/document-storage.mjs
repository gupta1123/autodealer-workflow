import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { testPurchaseDocumentFolder, validatePurchaseDocumentFolder } from "../purchase-document-folder.mjs";

export const MAX_PURCHASE_SOURCE_PDF_BYTES = 50 * 1024 * 1024;
const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;
const MAX_WINDOWS_SAFE_PATH = 240;

export function safeDocumentPathSegment(value, fallback, maxLength = 100) {
  let sanitized = String(value || "")
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .slice(0, maxLength)
    .replace(/[.\s]+$/g, "")
    .trim();
  if (!sanitized || WINDOWS_RESERVED_NAME.test(sanitized)) return fallback;
  return sanitized;
}

export function sharedPurchaseDocumentFileName(payload, maxStemLength = 150) {
  const raw = `${String(payload?.supplierLedgerName || "").trim()} ${String(payload?.supplierInvoiceNumber || "").trim()}`;
  const base = safeDocumentPathSegment(raw, "Purchase invoice", Math.max(16, maxStemLength));
  return `${base}.pdf`;
}

async function hashFileStream(filePath, maxBytes) {
  const stat = await fs.promises.stat(filePath);
  if (stat.size > maxBytes) return { size: stat.size, sha256: null, isPdf: false };
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    let header = Buffer.alloc(0);
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => {
      if (header.length < 5) {
        header = Buffer.concat([header, chunk.subarray(0, 5 - header.length)]);
      }
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => {
      resolve({
        size: stat.size,
        sha256: hash.digest("hex").toUpperCase(),
        isPdf: header.subarray(0, 5).toString("ascii") === "%PDF-",
      });
    });
  });
}

export function downloadTrustedDocument(
  url,
  { timeoutMs = 60_000, redirectCount = 0, signal = null, deadlineAt = null, trustedCaCertificates = () => undefined } = {}
) {
  const effectiveDeadline = deadlineAt ?? Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("The source invoice download was cancelled."));
      return;
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(url);
    } catch {
      reject(new Error("The source invoice download link is invalid."));
      return;
    }
    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      reject(new Error("The source invoice download link must use HTTP or HTTPS."));
      return;
    }

    const remainingMs = effectiveDeadline - Date.now();
    if (remainingMs <= 0) {
      reject(new Error("The source invoice download timed out after 60 seconds."));
      return;
    }

    const client = parsedUrl.protocol === "https:" ? https : http;
    const request = client.get(
      parsedUrl,
      {
        ...(parsedUrl.protocol === "https:" ? { ca: trustedCaCertificates() } : {}),
        headers: { Accept: "application/pdf,*/*;q=0.8" },
      },
      (response) => {
        const status = response.statusCode || 0;
        const location = response.headers.location;
        if (status >= 300 && status < 400 && location) {
          response.resume();
          if (redirectCount >= 5) {
            reject(new Error("The source invoice download redirected too many times."));
            return;
          }
          let nextUrl;
          try {
            nextUrl = new URL(location, parsedUrl).toString();
          } catch {
            reject(new Error("The source invoice download returned an invalid redirect URL."));
            return;
          }
          resolve(
            downloadTrustedDocument(nextUrl, {
              timeoutMs,
              redirectCount: redirectCount + 1,
              signal,
              deadlineAt: effectiveDeadline,
              trustedCaCertificates,
            })
          );
          return;
        }
        if (status < 200 || status >= 300) {
          response.resume();
          reject(new Error(`The source invoice download returned HTTP ${status || "unknown"}.`));
          return;
        }

        const declaredLength = Number(response.headers["content-length"] || 0);
        if (declaredLength > MAX_PURCHASE_SOURCE_PDF_BYTES) {
          response.destroy();
          reject(new Error("The source invoice PDF is larger than the 50 MiB connector limit."));
          return;
        }

        const chunks = [];
        let receivedBytes = 0;
        response.on("data", (chunk) => {
          receivedBytes += chunk.length;
          if (receivedBytes > MAX_PURCHASE_SOURCE_PDF_BYTES) {
            response.destroy(new Error("The source invoice PDF is larger than the 50 MiB connector limit."));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => resolve(Buffer.concat(chunks)));
        response.on("error", reject);
      }
    );

    const onAbort = () => request.destroy(new Error("The source invoice download was cancelled."));
    signal?.addEventListener("abort", onAbort, { once: true });
    request.on("close", () => signal?.removeEventListener("abort", onAbort));

    request.setTimeout(remainingMs, () => {
      request.destroy(new Error("The source invoice download timed out after 60 seconds."));
    });
    request.on("error", (error) => {
      const detail = error instanceof Error ? error.message : String(error);
      reject(new Error(`The connector could not download the source invoice PDF: ${detail}`));
    });
  });
}

async function writeAtomicExclusive(documentPath, bytes, expectedSha256) {
  // Write exclusively without overwriting a file created concurrently by another PC.
  let created = false;
  try {
    await fs.promises.writeFile(documentPath, bytes, { flag: "wx" });
    created = true;
    const verified = await hashFileStream(documentPath, MAX_PURCHASE_SOURCE_PDF_BYTES);
    if (verified.sha256 !== expectedSha256) {
      throw new Error("The saved invoice PDF did not match the downloaded file.");
    }
    return "created";
  } catch (error) {
    if (error?.code === "EEXIST") return "exists";
    if (created) await fs.promises.unlink(documentPath).catch(() => {});
    throw error;
  }
}

export async function saveToSharedPurchaseFolder(payload, folder, downloadUrl, documentId, { trustedCaCertificates, signal } = {}) {
  if (!/^https?:\/\//i.test(downloadUrl)) {
    throw new Error("Purchase source document does not have a valid download URL.");
  }
  const bytes = await downloadTrustedDocument(downloadUrl, { trustedCaCertificates, signal });
  if (bytes.length === 0 || bytes.length > MAX_PURCHASE_SOURCE_PDF_BYTES) {
    throw new Error("The source invoice PDF is empty or larger than the 50 MiB connector limit.");
  }
  if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new Error("The downloaded source invoice is not a valid PDF.");
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex").toUpperCase();
  // Reserve space for " (50).pdf" plus folder + separator to stay inside Windows MAX_PATH.
  const maxStem = Math.min(150, Math.max(20, MAX_WINDOWS_SAFE_PATH - folder.length - 12));
  const preferred = sharedPurchaseDocumentFileName(payload, maxStem);
  const stem = preferred.replace(/\.pdf$/i, "");

  for (let attempt = 1; attempt <= 50; attempt += 1) {
    const fileName = attempt === 1 ? preferred : `${stem} (${attempt}).pdf`;
    const documentPath = path.win32.join(folder, fileName);
    const existingInfo = await hashFileStream(documentPath, MAX_PURCHASE_SOURCE_PDF_BYTES).catch((error) => {
      if (error.code === "ENOENT") return null;
      throw new Error(`Cannot read the purchase invoice folder (${error.code || error.message}). Check the LAN and share permissions before posting.`);
    });
    if (existingInfo) {
      if (existingInfo.sha256 === sha256) {
        return { ...payload, sourceDocumentPath: documentPath, sourceDocumentName: fileName, sourceDocumentSha256: sha256, sourceDocumentId: documentId };
      }
      continue;
    }
    try {
      const status = await writeAtomicExclusive(documentPath, bytes, sha256);
      if (status === "exists") {
        const raced = await hashFileStream(documentPath, MAX_PURCHASE_SOURCE_PDF_BYTES).catch(() => null);
        if (raced?.sha256 === sha256) {
          return { ...payload, sourceDocumentPath: documentPath, sourceDocumentName: fileName, sourceDocumentSha256: sha256, sourceDocumentId: documentId };
        }
        continue;
      }
    } catch (error) {
      throw new Error(`Could not save the purchase PDF (${error.code || error.message}). Check the shared folder before posting.`);
    }
    return { ...payload, sourceDocumentPath: documentPath, sourceDocumentName: fileName, sourceDocumentSha256: sha256, sourceDocumentId: documentId };
  }
  throw new Error(`Too many different files are already named "${preferred}" in the shared purchase folder.`);
}

export async function materializePurchaseSourceDocument(payload, { configDir, trustedCaCertificates, signal } = {}) {
  const source = payload?.sourceDocument;
  if (!source || typeof source !== "object") return payload;

  const downloadUrl = String(source.downloadUrl || "").trim();
  const documentId = safeDocumentPathSegment(source.id, "source-document");
  const companyName = safeDocumentPathSegment(payload?.companyName, "Tally company");
  const originalName = safeDocumentPathSegment(source.name, "source-invoice.pdf");
  const fileName = /\.pdf$/i.test(originalName) ? originalName : `${originalName}.pdf`;
  const configuredFolder = String(payload?.sourceDocumentFolder || "").trim();
  const documentRoot = configuredFolder
    ? validatePurchaseDocumentFolder(configuredFolder)
    : path.join(path.dirname(configDir), "attachments");

  if (configuredFolder) {
    await testPurchaseDocumentFolder(configuredFolder);
    return saveToSharedPurchaseFolder(
      payload,
      documentRoot,
      downloadUrl,
      String(source.id || documentId).trim() || documentId,
      { trustedCaCertificates, signal }
    );
  }

  const documentDir = path.join(documentRoot, companyName, "Purchase", documentId);
  const documentPath = path.join(documentDir, fileName);
  const existingInfo = await hashFileStream(documentPath, MAX_PURCHASE_SOURCE_PDF_BYTES).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw new Error(`Cannot read the purchase invoice folder (${error.code || error.message}). Check the LAN and share permissions before posting.`);
  });
  if (existingInfo && existingInfo.size > 0 && existingInfo.sha256 && existingInfo.isPdf) {
    return {
      ...payload,
      sourceDocumentPath: documentPath,
      sourceDocumentName: fileName,
      sourceDocumentSha256: existingInfo.sha256,
      sourceDocumentId: String(source.id || documentId).trim() || documentId,
      sourceDocumentCacheHit: true,
    };
  }

  if (!/^https?:\/\//i.test(downloadUrl)) {
    throw new Error("Purchase source document does not have a valid download URL.");
  }
  const bytes = await downloadTrustedDocument(downloadUrl, { trustedCaCertificates, signal });
  if (bytes.length === 0 || bytes.length > MAX_PURCHASE_SOURCE_PDF_BYTES) {
    throw new Error("The source invoice PDF is empty or larger than the 50 MiB connector limit.");
  }
  if (bytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw new Error("The downloaded source invoice is not a valid PDF.");
  }

  const sha256 = createHash("sha256").update(bytes).digest("hex").toUpperCase();
  await fs.promises.mkdir(documentDir, { recursive: true });

  if (existingInfo?.sha256 !== sha256) {
    const temporaryPath = `${documentPath}.${randomUUID()}.tmp`;
    let renamed = false;
    try {
      await fs.promises.writeFile(temporaryPath, bytes, { flag: "wx" });
      await fs.promises.rename(temporaryPath, documentPath);
      renamed = true;
      const saved = await hashFileStream(documentPath, MAX_PURCHASE_SOURCE_PDF_BYTES);
      if (saved.sha256 !== sha256) {
        await fs.promises.unlink(documentPath).catch(() => {});
        throw new Error("The saved invoice PDF did not match the downloaded file.");
      }
    } catch (error) {
      throw new Error(`Could not save the purchase PDF (${error.code || error.message}). Check the shared folder before posting.`);
    } finally {
      if (!renamed) await fs.promises.unlink(temporaryPath).catch(() => {});
    }
  }

  return {
    ...payload,
    sourceDocumentPath: documentPath,
    sourceDocumentName: fileName,
    sourceDocumentSha256: sha256,
    sourceDocumentId: String(source.id || documentId).trim() || documentId,
  };
}
