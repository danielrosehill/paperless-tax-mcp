#!/usr/bin/env node
/**
 * `paperless-tax` — command line access to the same client the MCP server uses.
 *
 * Deliberately dependency-free argument parsing: this package ships as an npx
 * one-liner, and a CLI framework would be most of its install weight.
 */

import { PERIOD_MAX, PERIOD_MIN, PaperlessClient, PaperlessError, toPeriod } from "./client.js";
import { Exporter } from "./export.js";

const USAGE = `paperless-tax — unofficial CLI for api.paperless.tax

  whoami                      Verify the token and print the account id
  probe                       Hit each read endpoint once and report what answers
  list [--from X] [--to Y]    List documents without downloading
  export [--out DIR]          Export PDFs plus metadata sidecars
  raw METHOD PATH [--json S]  Call an arbitrary endpoint

Options
  --from, --to    YYYY-MM-DD, YYYY-MM or YYMM. Default is the app's unbounded
                  range (${PERIOD_MIN}..${PERIOD_MAX}), which returns everything.
  --type N        iDocType filter; 1 = expense
  --out DIR       Export destination (default: export)
  --metadata-only Skip file downloads

Requires PAPERLESS_TOKEN — the SPA session JWT, not a self-service API key.
See docs/api-surface.md §Authentication.`;

interface Args {
  command?: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): Args {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { command: positional.shift(), positional, flags };
}

const period = (value: string | boolean | undefined, fallback: string): string =>
  typeof value === "string" ? toPeriod(value) : fallback;

async function main(): Promise<number> {
  const { command, positional, flags } = parseArgs(process.argv.slice(2));

  if (!command || flags.help || command === "help") {
    console.log(USAGE);
    return command ? 0 : 2;
  }

  const client = new PaperlessClient();

  switch (command) {
    case "whoami": {
      console.log(JSON.stringify(await client.getParams(), null, 2));
      console.log(`\naccount id: ${await client.resolveUserId()}`);
      return 0;
    }

    case "probe": {
      const periodStart = period(flags.from, PERIOD_MIN);
      const periodEnd = period(flags.to, PERIOD_MAX);
      const checks: [string, () => Promise<unknown>][] = [
        ["users/get/params", () => client.getParams()],
        ["documents/get/pending", () => client.pending()],
        ["documents/get/bydate", () => client.byDate({ periodStart, periodEnd })],
      ];
      for (const [name, call] of checks) {
        try {
          const result = await call();
          const count = Array.isArray(result) ? `${result.length} record(s)` : "ok";
          console.log(`  ${name.padEnd(24)} ok — ${count}`);
        } catch (error) {
          console.log(
            `  ${name.padEnd(24)} ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      return 0;
    }

    case "list": {
      let docs = await client.byDate({
        periodStart: period(flags.from, PERIOD_MIN),
        periodEnd: period(flags.to, PERIOD_MAX),
      });
      if (typeof flags.type === "string") {
        docs = docs.filter((doc) => doc.iDocType === Number(flags.type));
      }
      for (const doc of docs) {
        const amount = typeof doc.iAmount === "number" ? (doc.iAmount / 100).toFixed(2) : "";
        console.log(
          [
            doc.id,
            doc.sPeriod ?? "",
            String(doc.iDocType ?? ""),
            (doc.sSupplierName ?? "").slice(0, 28).padEnd(28),
            amount.padStart(10),
          ].join("  "),
        );
      }
      console.log(`\n${docs.length} document(s)`);
      return 0;
    }

    case "export": {
      const out = typeof flags.out === "string" ? flags.out : "export";
      console.log(`account: ${await client.resolveUserId()}`);
      const exporter = new Exporter(client, out);
      const stats = await exporter.exportRange({
        periodStart: period(flags.from, PERIOD_MIN),
        periodEnd: period(flags.to, PERIOD_MAX),
        docType: typeof flags.type === "string" ? Number(flags.type) : undefined,
        metadataOnly: Boolean(flags["metadata-only"]),
      });
      console.log(
        `\nlisted ${stats.listed}  downloaded ${stats.downloaded}  skipped ${stats.skipped}  ` +
          `no attachment ${stats.noAttachment}  failed ${stats.failed}  ` +
          `(${(stats.bytes / 1e6).toFixed(1)} MB)`,
      );
      if (stats.failed) console.error(`failures logged to ${exporter.errorsPath}`);
      return stats.failed ? 1 : 0;
    }

    case "raw": {
      const [method, path] = positional;
      if (!method || !path) {
        console.error("raw needs METHOD and PATH");
        return 2;
      }
      let body: unknown;
      if (typeof flags.json === "string") {
        body = JSON.parse(flags.json);
        if (body && typeof body === "object") {
          const record = body as Record<string, unknown>;
          if (record.sUserID === "auto") record.sUserID = await client.resolveUserId();
        }
      }
      console.log(JSON.stringify(await client.request(method, path, body), null, 2));
      return 0;
    }

    default:
      console.error(`unknown command: ${command}\n`);
      console.error(USAGE);
      return 2;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((error) => {
    if (error instanceof PaperlessError) {
      console.error(`error: ${error.message}`);
    } else {
      console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    }
    process.exit(1);
  });
