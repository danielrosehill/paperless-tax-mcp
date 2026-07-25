# paperless.tax API surface

What is known about the private backend behind [paperless.tax](https://www.paperless.tax),
an Israeli bookkeeping/expense SaaS. There is **no public API documentation** for this
service — searched 2026-07-25, nothing exists. Everything here was derived by reading the
app's own Angular bundle and by probing the live API with a working credential.

Each claim is marked **confirmed** (observed against the live API, or read directly from
the shipped bundle) or **inferred** (a reasonable guess not yet verified). Account
identifiers are redacted throughout; `{uid}` stands for the 10-character account id.

- **Base URL:** `https://api.paperless.tax/` — confirmed (`environment.API_SERVER_PROD`)
- **Front door:** Azure (responses carry `x-azure-ref`) — confirmed
- **Web app:** `https://www.paperless.tax`, Angular SPA, bundle `main.<hash>.js` — confirmed
- **Verified on:** 2026-07-25, against a live account

> **Revision note.** An earlier version of this document inferred endpoint existence from
> 401 responses and listed several root-level paths (`bydate`, `downloadurl`,
> `documents/get/search`, `documents/get/review`). Those were wrong — see
> [Two traps](#two-traps-that-produced-wrong-answers). The map below is built from the
> bundle's actual URL builder and checked against live calls.

---

## Authentication — RESOLVED

**Use the SPA's session JWT as a bearer token.** `Authorization: Bearer <jwt>` — confirmed
against `users/get/params`, `documents/get/bydate`, `documents/get/downloadurl` and
`export/download`.

### The self-service API key does not work

The key issued by the UI's API/webhooks settings modal (`POST getapikey`) is **not** a
credential for these endpoints. Re-tested 2026-07-25 with the paid API add-on active:

| Attempt | Result |
|---|---|
| `Authorization: Bearer <API key>` | **401** `UnauthorizedAccessException` |
| `Authorization: <key>` (no scheme) | 401 |
| `Authorization: Token <key>` / `ApiKey <key>` | 401 |
| `x-api-key`, `apikey`, `X-API-KEY`, `token` headers | 204 — see trap 1 below |

The key is 96 characters, opaque, not a JWT. Enabling the paid API add-on (~₪50/month)
changes nothing about whether this key authenticates — it does not. Leading hypothesis,
still untested: it is for *inbound* verification, i.e. the value Paperless signs its
outgoing webhook calls with. The key and the webhook config are issued by the same modal,
which is consistent with that.

### The session JWT

Claims observed (RS256, `kid` present, so server-signed):

```json
{
  "iss": "https://www.paperless.tax/",
  "sub": "Paperless user",
  "jti": "<32 hex>",
  "data": "<opaque base64, ~200 chars — presumably the encrypted account context>",
  "role": "BU",
  "iat": 1784985208,
  "exp": 1810991608
}
```

**`exp` is roughly ten months after `iat`** (issued 2026-07-25, expires 2027-05-22) —
confirmed by decoding. This overturns the previous assumption that the session token is
short-lived and unusable for scheduled work. One interactive login yields a credential
good for most of a year. `role: "BU"` is the business-user role (contrast `AC` accountant,
`BK` bookkeeper, which appear in the bundle).

### Getting the JWT without a browser session

Login is passwordless (email → entry code), so the token cannot be minted
non-interactively. But once any browser has logged in, the token is on disk and stays
valid for months. From a Chrome profile:

```bash
# The SPA stores it in localStorage under origin _https://www.paperless.tax.
# Chrome holds a lock on the leveldb while running, but the files are readable.
grep -c . ~/.config/google-chrome/Default/"Local Storage/leveldb"/*.ldb   # locate
# then scan for the JWT pattern and keep the one with the newest exp:
#   eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+
# filtering on payloads whose iss contains "paperless"
```

Confirmed working 2026-07-25 on Chrome 150, profile `Default`. The localStorage key name
appears to be `token` (the surrounding bytes read `…paperless.tax` `test key` `value`
`oken`), but scanning for the JWT pattern is more robust than assuming the key name —
**inferred** key name, **confirmed** extraction method.

`/api/…` and `/v1/…` prefixes return 404; there is no separate versioned surface.

---

## Two traps that produced wrong answers

**1. A bogus key in a non-`Authorization` header returns 204.** A bogus key and *no
credentials at all* produce the identical 204-with-no-body. It is an edge behaviour when no
`Authorization` header is present, not a successful call. Always control-test an auth
scheme against a deliberately invalid credential.

**2. Auth runs before routing, so pre-auth every path 401s — including paths that do not
exist.** This is what made the earlier map wrong: `bydate` was recorded as "endpoint
confirmed" because it returned 401 rather than 404, but so would any nonsense path. Only
once a valid token was in play did `POST /bydate` reveal itself as **404**; the real route
is `POST documents/get/bydate`. **Never infer route existence from 401 on this API.**

Status codes, once authenticated — confirmed:

| Code | Meaning |
|---|---|
| 404, empty body | route does not exist |
| 503 + `{"iCode":-1,"aParams":["NotImplementedException"]}` | route exists, server feature not implemented |
| 200 | fine |

---

## URL scheme

Confirmed, read from the bundle's URL builder:

```
<base> + <controller> + "/" + <action> + "/" + <param>
```

Every Angular service declares its controller once (`BuildURL(a, b) => _http.BuildURL("<controller>", a, b)`)
and then passes only the action. That is why root-level paths 404: **the controller prefix
is not optional.**

Controllers are dispatched to per-service backends. The full routing table, verbatim from
the bundle (dev port, service name, controllers) — confirmed:

| Service | Dev port | Controllers |
|---|---|---|
| users-get | 7071 | `users/get`, `users/search` |
| users-update | 7072 | `users/update`, `users/account`, `users/packages`, `users/authorizations`, `documentscollection` |
| documents-get | 7073 | `documents/get`, `documents/analyzer` |
| documents-update | 7074 | `documents/update` |
| upload | 7082 | `upload` |
| periods | 7075 | `doxs`, `inquiries` |
| ardani | 7076 | `ardani`, `heshev` |
| importexport | 7081 | `export`, `import`, `import/bkmv`, `import/salary`, `reports`, `reports/lateral`, `groups` |
| kfula | 7083 | `movements`, `index`, `accounts`, `reconcile` |
| suppliers | 7084 | `suppliers` |
| invoices | 7085 | `invoices`, `clients`, `clearing`, `products`, `salespages` |
| misc | 7087 | `sales`, `logs`, `currency`, `feed`, `fees`, `webpush`, `tags`, `transactions`, `activity`, `analytics`, `billing`, `backupimages` |
| tickets | 7088 | `tickets` |
| analyzer | 7080 | `analyzer` |
| support | 7089 | `support`, `support/suppliers` |

In production all of these are served from `api.paperless.tax`; the table also encodes
`https://pl-<service>-{dev,prod}-il.azurewebsites.net/` fallbacks, and a `bDirect`
localStorage flag that routes straight to the per-service prod hosts. `users/authorizations`
additionally has a hardcoded direct URL: `https://pl-users-update-prod-il.azurewebsites.net/users/authorizations/`.

---

## Endpoints

### Reading documents

| Method | Path | Body / param | Confidence |
|---|---|---|---|
| POST | `documents/get/bydate` | see below | **confirmed live** |
| GET | `documents/get/document/{id}` | — | **confirmed live** |
| GET | `documents/get/pending/{uid}` | — | **confirmed live** |
| POST | `documents/get/downloadurl` | `{sDocID, bIsEng}` | **confirmed live** |
| POST | `documents/get/last` | `{sUserID, sBKID, sBUID, …}` | from bundle |
| POST | `documents/get/searchdp` | search + date params | from bundle |
| POST | `documents/get/reviewdox` | `{sUserID, sPeriod, iType}` | from bundle |
| GET | `documents/get/reviewrolling` | — | from bundle |
| POST | `documents/get/doxdiff` | `{sUserID, sPeriod, sDate}` | from bundle |

### `POST documents/get/bydate` — the listing call

Confirmed body:

```json
{ "sUserID": "{uid}", "iDateMode": 2, "sStart": "1001", "sEnd": "2912", "iDateType": 0 }
```

`sStart`/`sEnd` are **`YYMM` period strings, not ISO dates** — confirmed: `"2506"` is
June 2025, matching the `sPeriod` field on returned records. The app's own defaults for an
unbounded range are `sStart: "1001"`, `sEnd: "2912"` (Jan 2010 → Dec 2029), which is the
simplest way to ask for an entire account history.

Two canonical parameter sets appear in the bundle:

- `["iDateMode", "sStart", "sEnd", "iDateType"]` — what `bydate` takes
- `["iDateMode", "sYearStart", "sYearEnd", "sPeriodStart", "sPeriodEnd", "sDateStart", "sDateEnd", "iDateType"]` — the wider set used by report/export calls

**Returns a bare JSON array** of document records — no envelope, no pagination observed
(467 records in one response, ~670 KB). `GET documents/get/document/{id}` on a record from
this list returns **exactly the same field set** — confirmed by diffing both directions, so
there is no reason to make per-document detail calls.

### `POST documents/get/downloadurl` — the original file

```json
{ "sDocID": "<doc id>", "bIsEng": false }
```

Returns a **bare JSON string**: a presigned S3 URL ending `.pdf` — the document itself,
not a render. `bIsEng: true` returns the `_eng.pdf` variant. Confirmed live.

**Do not send an `Authorization` header** when fetching the presigned URL — the signature
does not cover one and the request is rejected. The SPA's own auth interceptor skips the S3
host, which is what confirms the mechanism.

### `POST export/download` — file exports

Body is `{iExportType, sUserID, sFileType, …date params}`; the response is a binary blob
with a `Content-Disposition` filename. Report-flavoured exports append a subpath:
`/vat`, `/income`, `/cards`, `/cardskfula`, `/pl`, `/balance`, `/masav`, `/pcn874`,
`/pcn857`, `/pcn1000`. Everything else posts to bare `export/download`.

`iExportType` — confirmed, from the bundle:

| Value | Name | Value | Name |
|---|---|---|---|
| 1 | BKMV | 10 | PCN856 |
| 3 | PCN874 | 11 | PCN857 |
| 4 | VAT | 12 | DocumentGroup |
| 5 | Income | 13 | Masav |
| 6 | Cards | 14 | PL |
| 7 | Report6111 | 15 | Balance |
| 8 | Backup | 16 | CardsKfula |
| 9 | MOVEIN | 17 | PCN1000 |

Confirmed live:

- **`iExportType: 12` (DocumentGroup)** with `{sFileType: "zip", sDocID}` → a zip of the
  document's pages as JPEGs, named `1.jpg`, `2.jpg`, …  **Requires `sDocID`**; without it,
  503 `NotImplementedException`. So it is per-document, not a bulk export.
- **`iExportType: 8` (Backup)** → 503 `NotImplementedException`, with or without date
  params. There is no working whole-account backup export on this route.
- `MOVEIN` (9) additionally takes `iSoftware`: `HashavshevetDat`, `HashavshevetDoc`, or
  `BKMV` (מבנה אחיד) — from bundle, not probed.

### Other endpoints seen in the bundle, not probed

`POST getapikey`, `POST setapiwebhooks` (API/webhook settings modal); `users/account/login2`,
`users/account/loginforget`; `documents/update/{id}` (PUT), `documents/update/reshumon/{id}`;
`upload/*`; `reports/*` including `reports/pl2`, `reports/get6111`; `import/bkmv`.

---

## Enums

Confirmed, read from the bundle.

**`iDocType`** — 0 Undefined, **1 Expense**, **2 Income**, **3 Other**, 4 IncomeExpense,
5 WithholdingTaxClients, 6 FixedProperty, 7 Blo, 8 Compound, 9 Transfer,
10 WithholdingTaxSuppliers

**`iDateMode`** — 1 Year, 2 Month, 3 Day

**`iDateType`** — 0 ByPeriod, 1 ByTrans

**Upload source** — 0 Browser, 1 Email, 2 Manual, 3 WhatsApp

---

## Field naming and the account id

Hungarian-ish prefixes throughout: `s` string, `i` integer, `b` boolean, `dt` datetime,
`a` array, `d` dictionary.

**There is no `sUserID` field in `users/get/params`.** The account id is `sID` at the user
level; the nested business record carries `sID` = `"V_" + <uid>`. Code that searches the
response for `sUserID` finds nothing — confirmed, this is what broke `whoami` in the
client. `sUserID` *is* the correct **request** parameter name everywhere else.

The id is 10 lowercase alphanumeric characters and is **not** the business VAT number. It
is also embedded in the account-scoped ingest email address (`bk_<uid>@mail.paperless.tax`).

Error envelope:

```json
{ "iCode": -1, "aParams": ["UnauthorizedAccessException"], "sMessage": "Unauthorized Exception occurred" }
```

### Document record fields

Present on every record returned by `bydate` — confirmed:
`id`, `sID` (both the doc id), `sPeriod` (YYMM), `dtCapture`, `dtTrans`, `iDocType`,
`aTags`, `sDocNumber`, `sUserID`.

Present on most: `sSupplierID`, `sSupplierNumber`, `sSupplierName`, `bSupplierVAT0`,
`iSupplierForeign`, `sCurrency`, `iAmountCurrency`, `iAmount`, `iExpenseDeductible`,
`iVAT`, `iWithholdingTax`, `bIsPending`, `aDuplicateDocIDs`.

**Amounts are integers in agorot** (`iAmount: 10341` = ₪103.41) — inferred from
magnitudes, consistent across records.

File URL fields, all presigned and inline in the listing response:

| Field | Content |
|---|---|
| `sDocTNURL` | thumbnail, `_360.jpg` |
| `sDocURLEdit` | page 1 render, `_1000.jpg`, 1000×1414 |
| `aDocURLs` | full page set: `_1000.jpg` for page 1 then `_1.jpg`, `_2.jpg`, … at 707×1000 |

## S3 storage

- **Document bucket host:** `ezradb.s3.eu-west-1.amazonaws.com` — confirmed. Note the
  **dot** form. An earlier version of this document recorded `s3-eu-west-1.amazonaws.com`
  (hyphen); a substring check for the hyphen form does not match the real host, which is
  how the client ended up sending its bearer token to S3.
- **Key layout:** `documents/{YYMM}/{uid}/{basekey}[_suffix].{ext}`
- **Suffixes:** `_360` thumbnail · `_1000` page-1 render · `_1`, `_2`, … extra pages
  (707×1000) · no suffix + `.pdf` the document · `_eng.pdf` English variant
- **Presigned lifetime:** `X-Amz-Expires=7200` (2 hours) — confirmed. A listing response's
  URLs go stale after two hours; re-listing reissues them.
- Public buckets also seen: `paperless-public-1` (logos, signatures), `paperless-uploads-1`
  (profile images).

The zip from `DocumentGroup` and the `_N.jpg` page renders are the same bytes — confirmed
by md5 on a two-page document. The JPEG renders top out at 1000 px.

**The PDF from `documents/get/downloadurl` is the document as Paperless stores it**, and is
what to archive — but "always higher fidelity than the renders" would overstate it.
Sampling eight documents' PDFs for embedded image XObjects: several contain no large raster
at all (born-digital supplier invoices, where the PDF is vector/text and a JPEG render is
strictly lossy), while the rest embed scans between ~300 px and ~2176 px wide. For a few
photographed receipts the 1000 px page-1 render is marginally larger than the raster inside
the PDF. The PDF still wins on being the document rather than a derivative, on page
completeness, and on the born-digital cases.

Counting PDF pages by regex on `/Type /Page` is unreliable here — many of these PDFs use
compressed object streams, so the markers are not visible in the raw bytes. Parse properly
(or shell out to `file`) if page count matters.

## Other integration surfaces

Documents can be ingested by **email**: each account gets an address at
`mail.paperless.tax`, in both a shared and an account-scoped form. Anyone who knows the
account-scoped address can post documents into that ledger, so treat it as a secret.
There is also a WhatsApp ingest number, and the `Manual`/`Browser` upload sources.

## Prefer the sanctioned export where it fits

The UI can produce a **MOVEIN / BKMV (מבנה אחיד)** export — the Israeli Tax Authority's
uniform structure, ingestible by every Israeli accounting system and not dependent on a
reverse-engineered API. Whether it carries original file attachments is an open question.
Use the API for what that export does not cover.
