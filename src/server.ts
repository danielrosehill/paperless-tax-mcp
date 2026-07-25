/**
 * MCP server exposing the paperless.tax backend.
 *
 * Tool descriptions track what is actually confirmed about the API. Where a
 * request shape is inferred, the description says so — an agent calling these
 * should know which results to trust and which to sanity-check.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { PaperlessClient, PaperlessError } from "./client.js";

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
    "List documents in a date range via `POST bydate`. Endpoint confirmed; the request " +
      "body is INFERRED (sUserID, sDateStart, sDateEnd, optional iType) and dates are " +
      "assumed YYYY-MM-DD. An empty result may mean the range is genuinely empty OR that " +
      "a parameter name is wrong — this API answers a bad parameter with an empty list " +
      "rather than an error. Verify a non-empty range against the web UI before trusting " +
      "a count.",
    {
      date_start: z.string().describe("Start date, assumed YYYY-MM-DD"),
      date_end: z.string().describe("End date, assumed YYYY-MM-DD"),
      doc_type: z.number().int().optional().describe("iType filter; meaning not yet mapped"),
    },
    ({ date_start, date_end, doc_type }) =>
      call(() => getClient().byDate(date_start, date_end, doc_type)),
  );

  server.tool(
    "get_document",
    "Fetch one document's detail via `GET document/{id}`. Response shape inferred.",
    { doc_id: z.string().describe("sDocID") },
    ({ doc_id }) => call(() => getClient().document(doc_id)),
  );

  server.tool(
    "get_download_url",
    "Resolve a document to a fetchable URL via `POST downloadurl`. Returns a presigned S3 " +
      "URL that expires. Do not send an Authorization header when fetching it — the " +
      "signature does not cover one.",
    {
      doc_id: z.string().describe("sDocID"),
      english: z.boolean().optional().describe("bIsEng — request the English rendering"),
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
      "relative to the API base (e.g. `documents/get/search`). Prefer a named tool where " +
      "one exists. Pass sUserID as the literal \"auto\" to have it filled in.",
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
