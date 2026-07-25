/**
 * HTTP client for api.paperless.tax.
 *
 * Endpoint names and request shapes were read out of the vendor's own Angular
 * bundle and then checked against the live API. See docs/api-surface.md for what
 * is confirmed versus inferred, and for the traps that produced earlier wrong
 * answers — chiefly that this API authenticates *before* it routes, so an
 * unauthenticated 401 says nothing about whether a path exists.
 */

export const DEFAULT_BASE_URL = "https://api.paperless.tax/";

/**
 * The SPA's auth interceptor skips these hosts, so neither do we — a presigned
 * S3 GET rejects an Authorization header it did not sign for.
 *
 * Matched on "amazonaws.com" rather than a regional host: documents are served
 * from ezradb.s3.eu-west-1.amazonaws.com (dot form), which a check for the
 * hyphenated "s3-eu-west-1.amazonaws.com" silently fails to match.
 */
const UNAUTHENTICATED_HOSTS = ["amazonaws.com"];

/** Enum values read from the SPA bundle. */
export const DocType = {
  Undefined: 0,
  Expense: 1,
  Income: 2,
  Other: 3,
  IncomeExpense: 4,
} as const;

export const DateMode = { Year: 1, Month: 2, Day: 3 } as const;
export const DateType = { ByPeriod: 0, ByTrans: 1 } as const;
export const ExportType = { BKMV: 1, Backup: 8, MOVEIN: 9, DocumentGroup: 12 } as const;

/** The app's own defaults for an unbounded range: YYMM, Jan 2010 → Dec 2029. */
export const PERIOD_MIN = "1001";
export const PERIOD_MAX = "2912";

/**
 * Coerce YYYY-MM-DD / YYYY-MM / YYMM to the YYMM the API wants.
 *
 * `bydate` takes period strings, not dates. Given something else it returns a
 * narrower set rather than complaining, so this throws instead of guessing.
 */
export function toPeriod(value: string): string {
  const text = String(value).trim();
  if (/^\d{4}$/.test(text)) return text;
  const match = /^(\d{4})-(\d{2})/.exec(text);
  if (match) return match[1].slice(2) + match[2];
  throw new Error(`cannot read ${value} as a period — want YYYY-MM-DD, YYYY-MM or YYMM`);
}

/** A document as returned by `documents/get/bydate`. Fields beyond `id` are optional. */
export interface PaperlessDocument {
  id: string;
  sID?: string;
  sPeriod?: string;
  dtTrans?: string;
  dtCapture?: string;
  iDocType?: number;
  sDocNumber?: string;
  sSupplierName?: string;
  sCurrency?: string;
  /** Integer agorot — iAmount 10341 is ₪103.41. */
  iAmount?: number;
  iVAT?: number;
  iExpenseDeductible?: number;
  aTags?: string[];
  /** Page renders: _1000.jpg for page 1, then _1.jpg, _2.jpg … at 707×1000. */
  aDocURLs?: string[];
  sDocURLEdit?: string;
  sDocTNURL?: string;
  [key: string]: unknown;
}

export class PaperlessError extends Error {
  status?: number;
  body?: string;

  constructor(message: string, status?: number, body?: string) {
    super(message);
    this.name = "PaperlessError";
    this.status = status;
    this.body = body;
  }
}

/** 401/403. A self-service API key is not a credential here; use the session JWT. */
export class PaperlessAuthError extends PaperlessError {
  constructor(message: string, status?: number, body?: string) {
    super(message, status, body);
    this.name = "PaperlessAuthError";
  }
}

export interface ClientOptions {
  token?: string;
  userId?: string;
  baseUrl?: string;
  minIntervalMs?: number;
  timeoutMs?: number;
  maxRetries?: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class PaperlessClient {
  private token?: string;
  private userId?: string;
  private baseUrl: string;
  private minIntervalMs: number;
  private timeoutMs: number;
  private maxRetries: number;
  private lastCall = 0;

  constructor(options: ClientOptions = {}) {
    this.token = options.token ?? process.env.PAPERLESS_TOKEN;
    this.userId = options.userId ?? process.env.PAPERLESS_USER_ID;
    const base = options.baseUrl ?? process.env.PAPERLESS_BASE_URL ?? DEFAULT_BASE_URL;
    this.baseUrl = base.replace(/\/+$/, "") + "/";
    this.minIntervalMs = options.minIntervalMs ?? 500;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.maxRetries = options.maxRetries ?? 3;
  }

  /**
   * Join a path. Every route sits behind a controller prefix — the SPA builds
   * URLs as base + controller + "/" + action + "/" + param, and the prefix is
   * not optional: `POST /bydate` is a 404, `POST documents/get/bydate` is not.
   */
  buildUrl(...parts: string[]): string {
    return this.baseUrl + parts.filter(Boolean).map((p) => p.replace(/^\/+|\/+$/g, "")).join("/");
  }

  private async throttle(): Promise<void> {
    const elapsed = Date.now() - this.lastCall;
    if (elapsed < this.minIntervalMs) await sleep(this.minIntervalMs - elapsed);
    this.lastCall = Date.now();
  }

  private headersFor(url: string, hasBody: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json, text/plain, */*",
      Origin: "https://www.paperless.tax",
      Referer: "https://www.paperless.tax/",
      "User-Agent": "paperless-tax-mcp (unofficial)",
    };
    if (!UNAUTHENTICATED_HOSTS.some((host) => url.includes(host))) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }
    if (hasBody) headers["Content-Type"] = "application/json";
    return headers;
  }

  /** Shared transport: throttle, retry on 5xx and network errors, classify failures. */
  private async send(method: string, url: string, body?: unknown): Promise<Response> {
    if (!this.token) throw new PaperlessAuthError("No token — set PAPERLESS_TOKEN");

    let lastError: unknown;
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      await this.throttle();

      let response: Response;
      try {
        response = await fetch(url, {
          method: method.toUpperCase(),
          headers: this.headersFor(url, body !== undefined),
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
      } catch (error) {
        lastError = error;
        await sleep(2 ** attempt * 1000);
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        throw new PaperlessAuthError(
          `${response.status} from ${url}. A self-service API key is NOT accepted here — ` +
            "use the SPA session JWT; see docs/api-surface.md §Authentication.",
          response.status,
          (await response.text()).slice(0, 1000),
        );
      }
      if (response.status >= 500) {
        // 503 + NotImplementedException means the route exists but the feature
        // does not, so retrying is pointless — surface it immediately.
        const text = (await response.clone().text()).slice(0, 400);
        if (text.includes("NotImplementedException")) {
          throw new PaperlessError(`${response.status} from ${url}: ${text}`, response.status);
        }
        lastError = new PaperlessError(`${response.status} from ${url}: ${text}`, response.status);
        await sleep(2 ** attempt * 1000);
        continue;
      }
      if (response.status >= 400) {
        throw new PaperlessError(
          `${response.status} from ${url}: ${(await response.text()).slice(0, 400)}`,
          response.status,
        );
      }
      return response;
    }

    throw new PaperlessError(`${url} failed after ${this.maxRetries} attempts: ${lastError}`);
  }

  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const url = path.startsWith("http") ? path : this.baseUrl + path.replace(/^\/+/, "");
    const response = await this.send(method, url, body);
    const text = await response.text();
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  /** Fetch binary content — presigned S3 URLs and `export/download` blobs. */
  async requestBinary(method: string, path: string, body?: unknown): Promise<Uint8Array> {
    const url = path.startsWith("http") ? path : this.baseUrl + path.replace(/^\/+/, "");
    const response = await this.send(method, url, body);
    return new Uint8Array(await response.arrayBuffer());
  }

  // ------------------------------------------------------------- endpoints

  getParams(): Promise<unknown> {
    return this.request("GET", this.buildUrl("users", "get", "params"));
  }

  /**
   * The 10-character account id.
   *
   * `users/get/params` carries no `sUserID` field at all, despite that being the
   * parameter name every other endpoint expects. The id is `sID` at the top
   * level; the nested business record repeats it as "V_" + id.
   */
  async resolveUserId(): Promise<string> {
    if (this.userId) return this.userId;
    const params = await this.getParams();
    for (const key of ["sUserID", "sID"]) {
      const found = findKey(params, key);
      if (!found) continue;
      const candidate = String(found).includes("_")
        ? String(found).split("_").pop()!
        : String(found);
      if (candidate.length === 10) {
        this.userId = candidate;
        return candidate;
      }
    }
    throw new PaperlessError("account id not found in users/get/params; set PAPERLESS_USER_ID");
  }

  async pending(): Promise<unknown> {
    const uid = await this.resolveUserId();
    return this.request("GET", this.buildUrl("documents", "get", "pending", uid));
  }

  /**
   * `POST documents/get/bydate` — the listing call.
   *
   * Returns a bare JSON array with no envelope and no pagination; one call can
   * carry an entire account history. The records are complete — `document()` on
   * any of them returns the same field set, so there is no reason to follow up
   * per document.
   *
   * Periods are YYMM strings, not ISO dates.
   */
  async byDate(
    options: {
      periodStart?: string;
      periodEnd?: string;
      dateMode?: number;
      dateType?: number;
      extra?: Record<string, unknown>;
    } = {},
  ): Promise<PaperlessDocument[]> {
    const payload: Record<string, unknown> = {
      sUserID: await this.resolveUserId(),
      iDateMode: options.dateMode ?? DateMode.Month,
      sStart: options.periodStart ?? PERIOD_MIN,
      sEnd: options.periodEnd ?? PERIOD_MAX,
      iDateType: options.dateType ?? DateType.ByPeriod,
      ...(options.extra ?? {}),
    };
    const result = await this.request("POST", this.buildUrl("documents", "get", "bydate"), payload);
    return extractDocuments(result);
  }

  /** `GET documents/get/document/{id}`. Same fields as the listing; for spot checks. */
  document(docId: string): Promise<unknown> {
    return this.request("GET", this.buildUrl("documents", "get", `document/${docId}`));
  }

  /**
   * `POST documents/get/downloadurl` — presigned URL for the document PDF.
   *
   * Answers with a bare JSON string. `english` asks for the `_eng.pdf` variant.
   * Documents with nothing scanned against them have no PDF and this fails
   * rather than returning an empty URL — check {@link hasAttachment} first.
   */
  async downloadUrl(docId: string, english = false): Promise<string> {
    const result = await this.request("POST", this.buildUrl("documents", "get", "downloadurl"), {
      sDocID: docId,
      bIsEng: english,
    });
    const url = resolveFileUrl(result);
    if (!url) throw new PaperlessError(`downloadurl returned no usable URL for ${docId}`);
    return url;
  }

  /** Fetch a presigned URL. No Authorization header — the signature does not cover one. */
  fetchFile(url: string): Promise<Uint8Array> {
    return this.requestBinary("GET", url);
  }

  /**
   * `POST export/download` with iExportType=12 — the document's pages as a zip
   * of JPEGs. A lossy alternative to {@link downloadUrl}, kept because it is the
   * app's own download path. Requires a doc id; without one the server answers
   * 503 NotImplementedException rather than producing a bulk archive.
   */
  async documentZip(docId: string): Promise<Uint8Array> {
    return this.requestBinary("POST", this.buildUrl("export", "download"), {
      iExportType: ExportType.DocumentGroup,
      sUserID: await this.resolveUserId(),
      sFileType: "zip",
      sDocID: docId,
    });
  }
}

/**
 * Whether a record has any file behind it.
 *
 * A sizeable minority are hand-keyed ledger entries with nothing scanned; they
 * carry no render URLs, and `downloadurl` errors rather than returning nothing.
 */
export function hasAttachment(doc: PaperlessDocument): boolean {
  return Boolean(doc.aDocURLs?.length || doc.sDocURLEdit || doc.sDocTNURL);
}

/** Pull the URL out of a `downloadurl` response — a bare string, or wrapped. */
export function resolveFileUrl(payload: unknown): string | undefined {
  if (typeof payload === "string" && payload.startsWith("http")) return payload;
  if (payload && typeof payload === "object") {
    for (const value of Object.values(payload as Record<string, unknown>)) {
      const found = resolveFileUrl(value);
      if (found) return found;
    }
  }
  return undefined;
}

/**
 * Locate the document list in a response.
 *
 * `bydate` returns a bare array, but other endpoints wrap their payload, so this
 * finds the longest document-like list by structure rather than by a fixed path.
 */
export function extractDocuments(payload: unknown): PaperlessDocument[] {
  const isDocLike = (value: unknown): boolean =>
    Boolean(
      value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        ["id", "sID", "sDocID", "iDocType", "sPeriod"].some(
          (key) => (value as Record<string, unknown>)[key] !== undefined,
        ),
    );

  if (Array.isArray(payload)) {
    return payload.filter(isDocLike) as PaperlessDocument[];
  }
  let best: PaperlessDocument[] = [];
  const walk = (node: unknown): void => {
    if (Array.isArray(node)) {
      const docs = node.filter(isDocLike) as PaperlessDocument[];
      if (docs.length > best.length) best = docs;
      node.forEach(walk);
    } else if (node && typeof node === "object") {
      Object.values(node as Record<string, unknown>).forEach(walk);
    }
  };
  walk(payload);
  return best;
}

/**
 * Depth-first search for a key anywhere in a nested structure. Response
 * envelopes are inconsistent between endpoints, so locating a field by name is
 * more reliable than assuming a path.
 */
export function findKey(obj: unknown, key: string): unknown {
  if (Array.isArray(obj)) {
    for (const item of obj) {
      const found = findKey(item, key);
      if (found) return found;
    }
  } else if (obj && typeof obj === "object") {
    const record = obj as Record<string, unknown>;
    if (record[key]) return record[key];
    for (const value of Object.values(record)) {
      const found = findKey(value, key);
      if (found) return found;
    }
  }
  return undefined;
}
