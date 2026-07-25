# paperless-tax-mcp

An **unofficial** MCP server for [paperless.tax](https://www.paperless.tax), the Israeli
bookkeeping/expense platform.

> ⚠️ Not affiliated with, endorsed by, or supported by Paperless. This talks to the app's
> own private backend, not a published developer API, and can break without notice.
> Use it against your own account.

> 🚧 **Authentication is unresolved.** The self-service API key the UI issues is *not*
> accepted as a bearer token on these endpoints — see
> [`docs/api-surface.md`](docs/api-surface.md#authentication--unresolved). The server is
> usable today only with a token taken from a logged-in browser session, which is
> short-lived. Getting this to a durable credential is the project's main open problem;
> help welcome.

The value here is as much [`docs/api-surface.md`](docs/api-surface.md) as the code — no
public documentation of this API exists anywhere, so the map is the point. The server
grows as the surface gets documented.

## Install

```bash
uv venv .venv && source .venv/bin/activate
uv pip install -e .
```

## Configure

```bash
export PAPERLESS_TOKEN=...     # bearer token (see the auth caveat above)
export PAPERLESS_USER_ID=...   # optional; `whoami` discovers it
```

Register with an MCP client (stdio):

```json
{
  "mcpServers": {
    "paperless-tax": {
      "command": "paperless-tax-mcp",
      "env": { "PAPERLESS_TOKEN": "..." }
    }
  }
}
```

## Tools

| Tool | Endpoint | Confidence |
|---|---|---|
| `whoami` | `GET users/get/params` | endpoint confirmed |
| `pending_documents` | `GET documents/get/pending/{sUserID}` | endpoint confirmed |
| `list_documents` | `POST bydate` | endpoint confirmed, body inferred |
| `get_document` | `GET document/{id}` | inferred |
| `get_download_url` | `POST downloadurl` | endpoint confirmed, response inferred |
| `raw_request` | anything | escape hatch for mapping new surface |

## Two things that will bite you

Both are documented at length in `docs/api-surface.md`, and both cost real time to find:

1. **`bydate` returns an empty list for a bad parameter, not an error.** A zero-document
   response is indistinguishable from a genuinely empty range. Cross-check any count
   against the web UI before believing it.
2. **A 204 from this API is not success.** Send no credentials at all and you get the same
   204. Control-test every auth scheme against a deliberately invalid credential.

## Contributing

Corrections to `docs/api-surface.md` are the most valuable contribution — especially
anything that moves a row from *inferred* to *confirmed*, or that cracks authentication.
Please mark what you verified versus what you assumed, and never include account
identifiers, tokens, or ingest addresses in an issue or PR.

## Licence

MIT.
