/**
 * Retrospective export: every document over a period range, PDFs plus metadata.
 *
 * Layout on disk:
 *
 *     <out>/expenses/{YYYY}/{YYYY-MM}/{docid}.pdf     the document
 *     <out>/expenses/{YYYY}/{YYYY-MM}/{docid}.json    metadata sidecar
 *     <out>/manifest.jsonl                            one line per document
 *     <out>/errors.jsonl                              per-document failures
 *     <out>/empty-responses/                          envelopes for empty ranges
 *
 * Resumable: a document whose file and sidecar already exist is skipped, so an
 * interrupted run is simply re-run.
 */

import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  PERIOD_MAX,
  PERIOD_MIN,
  type PaperlessClient,
  type PaperlessDocument,
  hasAttachment,
} from "./client.js";

export interface ExportStats {
  listed: number;
  downloaded: number;
  skipped: number;
  /** Records with nothing scanned against them. Expected, not a failure. */
  noAttachment: number;
  failed: number;
  bytes: number;
}

export interface ExportOptions {
  periodStart?: string;
  periodEnd?: string;
  /** iDocType filter, applied client-side — bydate does not filter by type. */
  docType?: number;
  metadataOnly?: boolean;
  log?: (message: string) => void;
}

/** Best-effort date from whichever field the record carries. */
function parseDate(doc: PaperlessDocument): Date | undefined {
  for (const field of ["dtTrans", "dtCapture"] as const) {
    const value = doc[field];
    if (typeof value === "string") {
      const parsed = new Date(value);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
  }
  // sPeriod is YYMM and is present on every record, so it is the last resort.
  if (typeof doc.sPeriod === "string" && /^\d{4}$/.test(doc.sPeriod)) {
    return new Date(2000 + Number(doc.sPeriod.slice(0, 2)), Number(doc.sPeriod.slice(2)) - 1, 1);
  }
  return undefined;
}

function directoryFor(out: string, doc: PaperlessDocument): string {
  const parsed = parseDate(doc);
  if (!parsed) return join(out, "expenses", "unknown-date");
  const year = String(parsed.getFullYear());
  const month = String(parsed.getMonth() + 1).padStart(2, "0");
  return join(out, "expenses", year, `${year}-${month}`);
}

function extensionFor(url: string): string {
  const match = /\.([A-Za-z0-9]{2,5})$/.exec(url.split("?")[0]);
  return match ? `.${match[1].toLowerCase()}` : ".pdf";
}

/** Presigned URL → the durable S3 key, dropping the signature query string. */
const s3Key = (url: string): string => {
  try {
    return new URL(url).pathname.replace(/^\/+/, "");
  } catch {
    return url.split("?")[0];
  }
};

/**
 * The sidecar body: the record with its presigned URLs replaced by S3 keys.
 *
 * Those URLs expire after two hours, so storing them archives dead links — and
 * because they are re-signed on every listing, keeping them makes each export
 * rewrite every sidecar with a fresh signature, turning a re-run into a diff of
 * hundreds of files with no change in the underlying data. The keys carry the
 * same information and are stable.
 */
export function sidecarFor(doc: PaperlessDocument): Record<string, unknown> {
  const { aDocURLs, sDocURLEdit, sDocTNURL, ...rest } = doc;
  const keys = [
    ...(aDocURLs ?? []),
    ...(sDocURLEdit ? [sDocURLEdit] : []),
    ...(sDocTNURL ? [sDocTNURL] : []),
  ].map(s3Key);
  const out: Record<string, unknown> = { ...rest };
  if (keys.length) out.aDocKeys = [...new Set(keys)].sort();
  return out;
}

export class Exporter {
  readonly manifestPath: string;
  readonly errorsPath: string;
  readonly stats: ExportStats = {
    listed: 0,
    downloaded: 0,
    skipped: 0,
    noAttachment: 0,
    failed: 0,
    bytes: 0,
  };

  constructor(
    private client: PaperlessClient,
    private out: string,
    private log: (message: string) => void = console.log,
  ) {
    this.manifestPath = join(out, "manifest.jsonl");
    this.errorsPath = join(out, "errors.jsonl");
  }

  /**
   * Manifest and error rows for the current run.
   *
   * Collected in memory and written once at the end rather than appended as we
   * go. Appending looks equivalent but is not: a skipped document returns before
   * it would append, so a resumed run used to produce a manifest missing every
   * document already on disk — i.e. the manifest got *less* complete the more of
   * the export succeeded. A few hundred rows cost nothing to hold.
   */
  private manifest: Record<string, unknown>[] = [];
  private errors: Record<string, unknown>[] = [];

  async exportDocument(doc: PaperlessDocument, metadataOnly = false): Promise<void> {
    const docId = doc.id ?? doc.sID ?? (doc.sDocID as string | undefined);
    if (!docId) {
      this.stats.failed++;
      this.errors.push({ error: "record has no id", doc });
      return;
    }

    const targetDir = directoryFor(this.out, doc);
    const sidecar = join(targetDir, `${docId}.json`);
    const attachment = hasAttachment(doc);

    const record: Record<string, unknown> = {
      sDocID: docId,
      iDocType: doc.iDocType,
      sPeriod: doc.sPeriod,
      dtTrans: doc.dtTrans,
      sSupplierName: doc.sSupplierName,
      iAmount: doc.iAmount,
      sidecar: sidecar.slice(this.out.length + 1),
    };

    // Metadata is always rewritten: amounts, tags and supplier details can change
    // upstream, and the write is local and cheap. Only the file fetch is skipped,
    // since a document's bytes do not change once exported.
    await mkdir(targetDir, { recursive: true });
    await writeFile(sidecar, JSON.stringify(sidecarFor(doc), null, 2) + "\n", "utf8");

    // `downloadurl` yields .jpg rather than .pdf where bIsPDF is false, so look
    // for any payload extension rather than assuming .pdf.
    const existing = metadataOnly || !attachment ? undefined : await findPayload(targetDir, docId);

    if (metadataOnly) {
      // nothing further
    } else if (!attachment) {
      this.stats.noAttachment++;
      record.no_attachment = true;
    } else if (existing) {
      this.stats.skipped++;
      record.file = existing.slice(this.out.length + 1);
    } else {
      try {
        const url = await this.client.downloadUrl(String(docId));
        const bytes = await this.client.fetchFile(url);
        const dest = join(targetDir, `${docId}${extensionFor(url)}`);
        await writeFile(dest, bytes);
        this.stats.downloaded++;
        this.stats.bytes += bytes.byteLength;
        record.file = dest.slice(this.out.length + 1);
        record.bytes = bytes.byteLength;
      } catch (error) {
        // One bad document must not stop the run.
        this.stats.failed++;
        const message = error instanceof Error ? error.message : String(error);
        this.errors.push({ sDocID: docId, error: message });
        record.error = message;
      }
    }

    this.manifest.push(record);
  }

  /** Write the manifest and error log for this run, replacing any previous pair. */
  private async writeLogs(): Promise<void> {
    await mkdir(dirname(this.manifestPath), { recursive: true });
    await writeFile(
      this.manifestPath,
      this.manifest.map((row) => JSON.stringify(row)).join("\n") + "\n",
      "utf8",
    );
    if (this.errors.length) {
      await writeFile(
        this.errorsPath,
        this.errors.map((row) => JSON.stringify(row)).join("\n") + "\n",
        "utf8",
      );
    } else {
      await rm(this.errorsPath, { force: true });
    }
  }

  /**
   * List one period range and export everything in it.
   *
   * `bydate` returns a whole account history in a single response, so this is
   * normally called once with the default unbounded range rather than walked
   * window by window.
   */
  async exportRange(options: ExportOptions = {}): Promise<ExportStats> {
    const periodStart = options.periodStart ?? PERIOD_MIN;
    const periodEnd = options.periodEnd ?? PERIOD_MAX;

    let docs = await this.client.byDate({ periodStart, periodEnd });
    if (options.docType !== undefined) {
      docs = docs.filter((doc) => doc.iDocType === options.docType);
    }
    this.stats.listed += docs.length;
    this.log(`${periodStart}..${periodEnd}: ${docs.length} document(s)`);

    if (docs.length === 0) {
      // Keep the empty envelope — an unexpected shape is the likeliest cause and
      // is easier to diagnose from the saved response than from a zero count.
      const dir = join(this.out, "empty-responses");
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, `bydate-${periodStart}-${periodEnd}.json`),
        JSON.stringify(docs, null, 2),
        "utf8",
      );
    }

    for (const doc of docs) {
      await this.exportDocument(doc, options.metadataOnly ?? false);
    }
    await this.writeLogs();
    return this.stats;
  }
}

/** The exported file for a document, whatever extension it landed with. */
async function findPayload(dir: string, docId: string): Promise<string | undefined> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return undefined;
  }
  const match = entries.find((name) => name.startsWith(`${docId}.`) && !name.endsWith(".json"));
  return match ? join(dir, match) : undefined;
}
