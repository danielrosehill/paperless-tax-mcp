"""Minimal HTTP client for api.paperless.tax.

Self-contained on purpose: this repo is public and must not depend on anything
private. Endpoint names were read out of the vendor's own Angular bundle;
request and response *shapes* are largely inferred, so nothing here assumes a
field exists.
"""

from __future__ import annotations

import os
import time
from typing import Any

import httpx

DEFAULT_BASE_URL = "https://api.paperless.tax/"

# The SPA's auth interceptor skips these hosts, so neither do we — a presigned
# S3 GET rejects an Authorization header it did not sign for.
UNAUTHENTICATED_HOSTS = ("s3-eu-west-1.amazonaws.com",)


class PaperlessError(RuntimeError):
    def __init__(self, message: str, status: int | None = None, body: str | None = None):
        super().__init__(message)
        self.status = status
        self.body = body


class PaperlessAuthError(PaperlessError):
    """401/403 — see docs/api-surface.md §Authentication, which is unresolved."""


class PaperlessClient:
    def __init__(
        self,
        token: str | None = None,
        *,
        user_id: str | None = None,
        base_url: str | None = None,
        min_interval: float = 0.5,
        timeout: float = 60.0,
        max_retries: int = 3,
    ):
        self.token = token or os.environ.get("PAPERLESS_TOKEN")
        self.user_id = user_id or os.environ.get("PAPERLESS_USER_ID")
        self.base_url = (base_url or os.environ.get("PAPERLESS_BASE_URL") or DEFAULT_BASE_URL)
        self.base_url = self.base_url.rstrip("/") + "/"
        self.min_interval = min_interval
        self.max_retries = max_retries
        self._last_call = 0.0
        self._http = httpx.Client(
            timeout=timeout,
            follow_redirects=True,
            headers={
                "Accept": "application/json, text/plain, */*",
                "Origin": "https://www.paperless.tax",
                "Referer": "https://www.paperless.tax/",
                "User-Agent": "paperless-tax-mcp (unofficial)",
            },
        )

    def close(self) -> None:
        self._http.close()

    def build_url(self, *parts: str) -> str:
        return self.base_url + "/".join(p.strip("/") for p in parts if p)

    def request(
        self, method: str, url: str, *, json_body: Any = None, raw: bool = False
    ) -> Any:
        if not url.startswith("http"):
            url = self.base_url + url.lstrip("/")
        if not self.token:
            raise PaperlessAuthError("No token — set PAPERLESS_TOKEN")

        headers = {}
        if not any(host in url for host in UNAUTHENTICATED_HOSTS):
            headers["Authorization"] = f"Bearer {self.token}"

        last_error: Exception | None = None
        for attempt in range(self.max_retries):
            elapsed = time.monotonic() - self._last_call
            if elapsed < self.min_interval:
                time.sleep(self.min_interval - elapsed)
            self._last_call = time.monotonic()

            try:
                response = self._http.request(method, url, json=json_body, headers=headers)
            except (httpx.TimeoutException, httpx.TransportError) as exc:
                last_error = exc
                time.sleep(2**attempt)
                continue

            if response.status_code in (401, 403):
                raise PaperlessAuthError(
                    f"{response.status_code} from {url}. A self-service API key is NOT "
                    "accepted here — see docs/api-surface.md §Authentication.",
                    status=response.status_code,
                    body=response.text[:1000],
                )
            if response.status_code >= 500:
                last_error = PaperlessError(f"{response.status_code} from {url}")
                time.sleep(2**attempt)
                continue
            if response.status_code >= 400:
                raise PaperlessError(
                    f"{response.status_code} from {url}: {response.text[:400]}",
                    status=response.status_code,
                )

            if raw:
                return response
            if not response.content:
                return None
            try:
                return response.json()
            except ValueError:
                return response.text

        raise PaperlessError(f"{url} failed after {self.max_retries} attempts: {last_error}")

    # ---------------------------------------------------------- endpoints

    def get_params(self) -> Any:
        return self.request("GET", self.build_url("users", "get", "params"))

    def resolve_user_id(self) -> str:
        if self.user_id:
            return self.user_id
        found = find_key(self.get_params(), "sUserID")
        if not found:
            raise PaperlessError("sUserID not found; set PAPERLESS_USER_ID")
        self.user_id = str(found)
        return self.user_id

    def pending(self) -> Any:
        return self.request(
            "GET", self.build_url("documents", "get", "pending", self.resolve_user_id())
        )

    def by_date(
        self, date_start: str, date_end: str, doc_type: int | None = None, **extra: Any
    ) -> Any:
        payload: dict[str, Any] = {
            "sUserID": self.resolve_user_id(),
            "sDateStart": date_start,
            "sDateEnd": date_end,
        }
        if doc_type is not None:
            payload["iType"] = doc_type
        payload.update(extra)
        return self.request("POST", self.build_url("bydate"), json_body=payload)

    def document(self, doc_id: str) -> Any:
        return self.request("GET", self.build_url("document", doc_id))

    def download_url(self, doc_id: str, english: bool = False) -> Any:
        return self.request(
            "POST",
            self.build_url("downloadurl"),
            json_body={"sDocID": doc_id, "bIsEng": english},
        )


def find_key(obj: Any, key: str) -> Any:
    """Depth-first search for a key anywhere in a nested structure.

    Response envelopes are inconsistent between endpoints, so locating a field by
    name is more reliable than assuming a path.
    """
    if isinstance(obj, dict):
        if obj.get(key):
            return obj[key]
        for value in obj.values():
            if (found := find_key(value, key)) is not None:
                return found
    elif isinstance(obj, list):
        for item in obj:
            if (found := find_key(item, key)) is not None:
                return found
    return None
