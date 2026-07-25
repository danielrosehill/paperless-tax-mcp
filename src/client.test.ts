/**
 * Tests for the pure helpers.
 *
 * These carry the risk in this client: response envelopes vary between
 * endpoints, and the period format is easy to get wrong in a way the API
 * answers with a narrower result set rather than an error.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  extractDocuments,
  findKey,
  hasAttachment,
  resolveFileUrl,
  toPeriod,
} from "./client.js";

test("toPeriod accepts dates, months and periods", () => {
  assert.equal(toPeriod("2025-06-08"), "2506");
  assert.equal(toPeriod("2025-06"), "2506");
  assert.equal(toPeriod("2506"), "2506");
});

test("toPeriod throws rather than guessing", () => {
  for (const bad of ["June 2025", "25-06", "", "20250608"]) {
    assert.throws(() => toPeriod(bad), /cannot read/);
  }
});

test("extractDocuments passes through the bare array bydate returns", () => {
  const payload = [
    { id: "a", iDocType: 1 },
    { id: "b", iDocType: 3 },
  ];
  assert.deepEqual(
    extractDocuments(payload).map((d) => d.id),
    ["a", "b"],
  );
});

test("extractDocuments finds a nested list and prefers the longest", () => {
  const payload = { filters: [{ id: 1 }], data: { docs: [{ sDocID: "a" }, { sDocID: "b" }] } };
  assert.equal(extractDocuments(payload).length, 2);
});

test("extractDocuments returns empty for a bare envelope", () => {
  assert.deepEqual(extractDocuments({ ok: true, count: 0 }), []);
});

test("hasAttachment spots metadata-only records", () => {
  // 113 of 467 records in the reference account carry no file at all; calling
  // downloadurl for those produces errors that mean nothing.
  assert.ok(hasAttachment({ id: "a", aDocURLs: ["https://x/y.jpg"] }));
  assert.ok(hasAttachment({ id: "a", sDocURLEdit: "https://x/y_1000.jpg" }));
  assert.ok(hasAttachment({ id: "a", sDocTNURL: "https://x/y_360.jpg" }));
  assert.ok(!hasAttachment({ id: "a", aDocURLs: [] }));
  assert.ok(!hasAttachment({ id: "a" }));
});

test("resolveFileUrl handles the bare string and a wrapper", () => {
  assert.equal(resolveFileUrl("https://a/b.pdf"), "https://a/b.pdf");
  assert.equal(resolveFileUrl({ data: { sURL: "https://a/b.pdf" } }), "https://a/b.pdf");
  assert.equal(resolveFileUrl({ data: {} }), undefined);
});

test("findKey searches nested structures", () => {
  assert.equal(findKey({ a: { b: [{ sID: "abc" }] } }, "sID"), "abc");
  assert.equal(findKey({ a: 1 }, "sID"), undefined);
});
