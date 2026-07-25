"""Unofficial MCP server for paperless.tax."""

from .client import PaperlessAuthError, PaperlessClient, PaperlessError

__all__ = ["PaperlessClient", "PaperlessError", "PaperlessAuthError"]
__version__ = "0.1.0"
