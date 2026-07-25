/**
 * Minimal HTTP client for api.paperless.tax.
 *
 * Endpoint names were read out of the vendor's own Angular bundle; request and
 * response *shapes* are largely inferred, so nothing here assumes a field exists.
 * See docs/api-surface.md for what is confirmed versus guessed.
 */

export const DEFAULT_BASE_URL = "https://api.paperless.tax/";

/**
 * The SPA's auth interceptor skips these hosts, so neither do we — a presigned
 * S3 GET rejects an Authorization header it did not sign for.
 */
const UNAUTHENTICATED_HOSTS = ["s3-eu-west-1.amazonaws.com"];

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

/** 401/403 — see docs/api-surface.md §Authentication, which is unresolved. */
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

  buildUrl(...parts: string[]): string {
    return this.baseUrl + parts.filter(Boolean).map((p) => p.replace(/^\/+|\/+$/g, "")).join("/");
  }

  private async throttle(): Promise<void> {
    const elapsed = Date.now() - this.lastCall;
    if (elapsed < this.minIntervalMs) await sleep(this.minIntervalMs - elapsed);
    this.lastCall = Date.now();
  }

  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const url = path.startsWith("http") ? path : this.baseUrl + path.replace(/^\/+/, "");
    if (!this.token) {
      throw new PaperlessAuthError("No token — set PAPERLESS_TOKEN");
    }

    const headers: Record<string, string> = {
      Accept: "application/json, text/plain, */*",
      Origin: "https://www.paperless.tax",
      Referer: "https://www.paperless.tax/",
      "User-Agent": "paperless-tax-mcp (unofficial)",
    };
    if (!UNAUTHENTICATED_HOSTS.some((host) => url.includes(host))) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }
    if (body !== undefined) headers["Content-Type"] = "application/json";

    let lastError: unknown;
    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      await this.throttle();

      let response: Response;
      try {
        response = await fetch(url, {
          method: method.toUpperCase(),
          headers,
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
            "see docs/api-surface.md §Authentication.",
          response.status,
          (await response.text()).slice(0, 1000),
        );
      }
      if (response.status >= 500) {
        lastError = new PaperlessError(`${response.status} from ${url}`, response.status);
        await sleep(2 ** attempt * 1000);
        continue;
      }
      if (response.status >= 400) {
        throw new PaperlessError(
          `${response.status} from ${url}: ${(await response.text()).slice(0, 400)}`,
          response.status,
        );
      }

      const text = await response.text();
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    }

    throw new PaperlessError(`${url} failed after ${this.maxRetries} attempts: ${lastError}`);
  }

  // ------------------------------------------------------------- endpoints

  getParams(): Promise<unknown> {
    return this.request("GET", this.buildUrl("users", "get", "params"));
  }

  async resolveUserId(): Promise<string> {
    if (this.userId) return this.userId;
    const found = findKey(await this.getParams(), "sUserID");
    if (!found) throw new PaperlessError("sUserID not found; set PAPERLESS_USER_ID");
    this.userId = String(found);
    return this.userId;
  }

  async pending(): Promise<unknown> {
    const uid = await this.resolveUserId();
    return this.request("GET", this.buildUrl("documents", "get", "pending", uid));
  }

  async byDate(
    dateStart: string,
    dateEnd: string,
    docType?: number,
    extra: Record<string, unknown> = {},
  ): Promise<unknown> {
    const payload: Record<string, unknown> = {
      sUserID: await this.resolveUserId(),
      sDateStart: dateStart,
      sDateEnd: dateEnd,
      ...extra,
    };
    if (docType !== undefined) payload.iType = docType;
    return this.request("POST", this.buildUrl("bydate"), payload);
  }

  document(docId: string): Promise<unknown> {
    return this.request("GET", this.buildUrl("document", docId));
  }

  downloadUrl(docId: string, english = false): Promise<unknown> {
    return this.request("POST", this.buildUrl("downloadurl"), {
      sDocID: docId,
      bIsEng: english,
    });
  }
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
