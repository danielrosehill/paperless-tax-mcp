"""MCP server exposing the paperless.tax backend.

Tool coverage tracks what is actually confirmed about the API. Where a request
shape is inferred, the tool docstring says so — an agent calling these should
know which results to trust and which to sanity-check.
"""

from __future__ import annotations

import json
from typing import Any

from mcp.server.fastmcp import FastMCP

from .client import PaperlessClient, PaperlessError

mcp = FastMCP("paperless-tax")

_client: PaperlessClient | None = None


def client() -> PaperlessClient:
    global _client
    if _client is None:
        _client = PaperlessClient()
    return _client


def render(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, indent=2, default=str)


@mcp.tool()
def whoami() -> str:
    """Fetch account context from `users/get/params`.

    Confirmed endpoint. Use this first — it is the cheapest check that the
    configured token is actually accepted.
    """
    try:
        params = client().get_params()
    except PaperlessError as exc:
        return f"error: {exc}"
    return render(params)


@mcp.tool()
def list_documents(date_start: str, date_end: str, doc_type: int | None = None) -> str:
    """List documents in a date range via `POST bydate`.

    Endpoint confirmed; the request body is INFERRED (`sUserID`, `sDateStart`,
    `sDateEnd`, optional `iType`), and dates are assumed to be `YYYY-MM-DD`.
    An empty result may mean the range is genuinely empty OR that a parameter
    name is wrong — the API returns an empty list rather than an error. Verify a
    non-empty range against the web UI before trusting a count.
    """
    try:
        return render(client().by_date(date_start, date_end, doc_type))
    except PaperlessError as exc:
        return f"error: {exc}"


@mcp.tool()
def get_document(doc_id: str) -> str:
    """Fetch one document's detail via `GET document/{id}`. Shape inferred."""
    try:
        return render(client().document(doc_id))
    except PaperlessError as exc:
        return f"error: {exc}"


@mcp.tool()
def get_download_url(doc_id: str, english: bool = False) -> str:
    """Resolve a document to a fetchable URL via `POST downloadurl`.

    Returns a presigned S3 URL that expires. Do not send an Authorization header
    when fetching it — the signature does not cover one.
    """
    try:
        return render(client().download_url(doc_id, english))
    except PaperlessError as exc:
        return f"error: {exc}"


@mcp.tool()
def pending_documents() -> str:
    """List uploaded-but-unfiled documents via `GET documents/get/pending/{sUserID}`."""
    try:
        return render(client().pending())
    except PaperlessError as exc:
        return f"error: {exc}"


@mcp.tool()
def raw_request(method: str, path: str, body: str | None = None) -> str:
    """Call an arbitrary endpoint — the escape hatch for mapping unknown surface.

    `path` is relative to the API base (e.g. `documents/get/search`). `body` is a
    JSON string. This exists so the surface can be documented by experiment;
    prefer a named tool where one exists.
    """
    try:
        payload = json.loads(body) if body else None
        if isinstance(payload, dict) and payload.get("sUserID") == "auto":
            payload["sUserID"] = client().resolve_user_id()
        return render(client().request(method.upper(), path, json_body=payload))
    except PaperlessError as exc:
        return f"error: {exc}"
    except json.JSONDecodeError as exc:
        return f"error: body is not valid JSON: {exc}"


def main() -> None:
    mcp.run()


if __name__ == "__main__":
    main()
