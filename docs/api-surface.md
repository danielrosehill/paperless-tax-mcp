# paperless.tax API surface

What is known about the private backend behind [paperless.tax](https://www.paperless.tax),
an Israeli bookkeeping/expense SaaS. There is **no public API documentation** for this
service — searched 2026-07-25, nothing exists. Everything here was derived by reading the
app's own Angular bundle and by probing the live API.

Each claim is marked **confirmed** (observed against the live API or read directly from
the shipped bundle) or **inferred** (a reasonable guess not yet verified). Account
identifiers are redacted throughout.

- **Base URL:** `https://api.paperless.tax/` — confirmed
- **Front door:** Azure (responses carry `x-azure-ref`) — confirmed
- **Web app:** `https://www.paperless.tax`, Angular SPA — confirmed
- **Verified on:** 2026-07-25

---

## Authentication — UNRESOLVED

This is the open problem. Summary of what was established on 2026-07-25:

| Attempt | Result |
|---|---|
| `Authorization: Bearer <self-service API key>` | **401** `UnauthorizedAccessException` |
| `Authorization: <key>` (no scheme) | 401 |
| `Authorization: Token <key>` / `ApiKey <key>` | 401 |
| `x-api-key`, `apikey`, `X-API-KEY`, `token` headers | 204 — **but see below** |

**The 204 is a trap.** A bogus key and *no credentials at all* produce the identical
204-with-no-body. It is an edge behaviour when no `Authorization` header is present, not a
successful call. Any client that treats 204 as success will silently "succeed" at nothing.
Always control-test an auth scheme against a deliberately invalid credential.

So: `Authorization` is the header the backend actually reads, and the **self-service API
key issued by the UI's API/webhooks settings modal (`POST getapikey`) is not accepted as a
bearer token on the SPA's own endpoints.**

Leading hypothesis (untested): that key is for *inbound* verification — the value Paperless
signs its outgoing webhook calls with — rather than a credential for calling the API. The
key and the webhook configuration are issued by the same settings modal, which is at least
consistent with this.

What is known to work: the bearer token the SPA itself holds after login authenticates
these endpoints. Login is passwordless — email, then an SMS one-time code — so that token
is short-lived and cannot be obtained non-interactively.

`/api/…` and `/v1/…` prefixes return **404**; there is no separate versioned surface.
Contributions establishing a durable auth path are very welcome.

---

## Endpoints

Existence is confirmed for anything returning 401 rather than 404 — the route is real and
merely refused.

| Method | Path | Purpose | Confidence |
|---|---|---|---|
| GET | `users/get/params` | Account context loaded on app boot | endpoint confirmed |
| GET | `documents/get/pending/{sUserID}` | Uploaded but not yet filed | endpoint confirmed |
| POST | `bydate` | List documents over a date range | endpoint confirmed, body inferred |
| POST | `documents/get/search` | Full document search | inferred |
| POST | `documents/get/review` | Documents awaiting review | inferred |
| GET | `document/{id}` | Single document detail | inferred |
| POST | `downloadurl` | Resolve a document to a fetchable URL | endpoint confirmed, response inferred |
| POST | `getapikey` | Issue the self-service API key | confirmed from bundle |
| POST | `setapiwebhooks` | Configure webhook targets | confirmed from bundle |
| — | `export/*` | MOVEIN / BKMV (מבנה אחיד) exports | confirmed from bundle |

### `POST bydate` — inferred body

```json
{ "sUserID": "<10-char opaque id>", "sDateStart": "2025-01-01", "sDateEnd": "2025-12-31", "iType": 0 }
```

Date format is assumed ISO. **An unrecognised parameter yields an empty list, not an
error** — the single most important gotcha here. A zero-document response is
indistinguishable from a genuinely empty range unless cross-checked against the UI.

### `POST downloadurl`

```json
{ "sDocID": "<doc id>", "bIsEng": false }
```

Returns a presigned URL on `s3-eu-west-1.amazonaws.com`. **Do not send an `Authorization`
header** when fetching it — the signature does not cover one, and the request will be
rejected. The SPA's own auth interceptor skips that host, which is what confirms the
mechanism.

---

## Field naming

Hungarian-ish prefixes throughout: `s` string, `i` integer, `b` boolean, `d` date,
`a` array. Observed: `sUserID`, `sDocID`, `sKey`, `sBucketName`, `iType`, `bIsEng`,
`iCode`, `sMessage`, `aParams`.

`sUserID` is a 10-character opaque account id — **not** the business VAT number.

Error envelope:

```json
{ "iCode": -1, "aParams": ["UnauthorizedAccessException"], "sMessage": "Unauthorized Exception occurred" }
```

## Other integration surfaces

Documents can be ingested by **email**: each account gets an address at
`mail.paperless.tax`, in both a shared and an account-scoped form. Anyone who knows the
account-scoped address can post documents into that ledger, so treat it as a secret.

## Prefer the sanctioned export where it fits

The UI can produce a **MOVEIN / BKMV (מבנה אחיד)** export — the Israeli Tax Authority's
uniform structure, ingestible by every Israeli accounting system and not dependent on a
reverse-engineered API. Whether it carries original file attachments is an open question.
Use the API for what that export does not cover.
