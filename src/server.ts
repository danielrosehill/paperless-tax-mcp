/**
 * MCP server exposing the paperless.tax backend.
 *
 * Tool descriptions track what is actually confirmed about the API. Where a
 * request shape is inferred, the description says so — an agent calling these
 * should know which results to trust and which to sanity-check.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { PaperlessClient, PaperlessError, toPeriod } from "./client.js";

let client: PaperlessClient | undefined;

function getClient(): PaperlessClient {
  if (!client) client = new PaperlessClient();
  return client;
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

function text(value: string, isError = false): ToolResult {
  return { content: [{ type: "text", text: value }], isError: isError || undefined };
}

/** Every tool reports failure as text rather than throwing, so an agent can react. */
async function call(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return text(JSON.stringify(await fn(), null, 2));
  } catch (error) {
    if (error instanceof PaperlessError) return text(`error: ${error.message}`, true);
    return text(`error: ${error instanceof Error ? error.message : String(error)}`, true);
  }
}

export function createServer(): McpServer {
  const server = new McpServer({ name: "paperless-tax", version: "0.1.0" });

  server.tool(
    "whoami",
    "Fetch account context from `users/get/params`. Confirmed endpoint. Use this first — " +
      "it is the cheapest check that the configured token is actually accepted.",
    {},
    () => call(() => getClient().getParams()),
  );

  server.tool(
    "list_documents",
    "List documents via `POST documents/get/bydate`. Confirmed against the live API. " +
      "Periods are YYMM strings, NOT ISO dates — pass 2506 for June 2025. Both are " +
      "optional and default to the app's own unbounded range (1001..2912), which returns " +
      "the entire account history in one response: there is no pagination, and the records " +
      "are complete, so do NOT follow up with get_document for each one. Amounts are " +
      "integer agorot (iAmount 10341 = ₪103.41).",
    {
      period_start: z
        .string()
        .optional()
        .describe("YYMM, e.g. 2506. Also accepts YYYY-MM-DD or YYYY-MM. Default 1001"),
      period_end: z.string().optional().describe("YYMM. Default 2912"),
      doc_type: z
        .number()
        .int()
        .optional()
        .describe("iDocType filter: 1 expense, 2 income, 3 other. Applied client-side"),
    },
    ({ period_start, period_end, doc_type }) =>
      call(async () => {
        const docs = await getClient().byDate({
          periodStart: period_start ? toPeriod(period_start) : undefined,
          periodEnd: period_end ? toPeriod(period_end) : undefined,
        });
        return doc_type === undefined ? docs : docs.filter((doc) => doc.iDocType === doc_type);
      }),
  );

  server.tool(
    "get_document",
    "Fetch one document via `GET documents/get/document/{id}`. Returns exactly the same " +
      "fields as list_documents, so this is for spot checks — not for looping over a list.",
    { doc_id: z.string().describe("Document id (the `id`/`sID` field)") },
    ({ doc_id }) => call(() => getClient().document(doc_id)),
  );

  server.tool(
    "get_download_url",
    "Resolve a document to its PDF via `POST documents/get/downloadurl`. Returns a " +
      "presigned S3 URL valid for 2 hours. Do not send an Authorization header when " +
      "fetching it — the signature does not cover one. This PDF is the document itself; " +
      "the aDocURLs/sDocURLEdit fields in a listing are lossy JPEG page renders capped at " +
      "1000px. Records with nothing scanned against them have no PDF and this call fails.",
    {
      doc_id: z.string().describe("Document id"),
      english: z.boolean().optional().describe("bIsEng — request the _eng.pdf variant"),
    },
    ({ doc_id, english }) => call(() => getClient().downloadUrl(doc_id, english ?? false)),
  );

  server.tool(
    "pending_documents",
    "List uploaded-but-unfiled documents via `GET documents/get/pending/{sUserID}`.",
    {},
    () => call(() => getClient().pending()),
  );

  server.tool(
    "raw_request",
    "Call an arbitrary endpoint — the escape hatch for mapping unknown surface. `path` is " +
      "relative to the API base and MUST include the controller prefix (e.g. " +
      "`documents/get/searchdp`, not `searchdp`); root-level paths return 404. Prefer a " +
      'named tool where one exists. Pass sUserID as the literal "auto" to have it filled ' +
      "in. A 503 carrying NotImplementedException means the route exists but the feature " +
      "does not, so retrying will not help.",
    {
      method: z.string().describe("GET or POST"),
      path: z.string().describe("Path relative to https://api.paperless.tax/"),
      body: z.string().optional().describe("JSON request body as a string"),
    },
    async ({ method, path, body }) => {
      let payload: unknown;
      if (body) {
        try {
          payload = JSON.parse(body);
        } catch (error) {
          return text(`error: body is not valid JSON: ${error}`, true);
        }
      }
      return call(async () => {
        if (payload && typeof payload === "object") {
          const record = payload as Record<string, unknown>;
          if (record.sUserID === "auto") record.sUserID = await getClient().resolveUserId();
        }
        return getClient().request(method, path, payload);
      });
    },
  );

  return server;
}
