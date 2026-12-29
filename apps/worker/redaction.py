"""Centralized credential & webhook redaction for apps/worker logs.

Fixes Audit Finding H2: ensures Finnhub tokens, FMP/TwelveData/Tiingo keys,
Bearer tokens, and Discord webhook URLs can NEVER leak into logs or exceptions.
"""

from __future__ import annotations

import re

_QUERY_SECRET_RE = re.compile(r"((?:apikey|api_key|token|key)=)[^&\s'\"`]+", re.IGNORECASE)
_DISCORD_WEBHOOK_RE = re.compile(
    r"(https?://(?:canary\.|ptb\.)?discord(?:app)?\.com/api/webhooks/\d+/)[^\s'\"`]+",
    re.IGNORECASE,
)
_BEARER_RE = re.compile(r"(Bearer\s+)[A-Za-z0-9._\-]+", re.IGNORECASE)
_RESEND_RE = re.compile(r"\bre_[A-Za-z0-9_\-]{8,}\b")


def redact_text(value: str) -> str:
    text = str(value)
    text = _QUERY_SECRET_RE.sub(r"\1***", text)
    text = _DISCORD_WEBHOOK_RE.sub(r"\1***", text)
    text = _BEARER_RE.sub(r"\1***", text)
    text = _RESEND_RE.sub("re_***", text)
    return text


def redact_exc(exc: BaseException) -> str:
    return f"{type(exc).__name__}: {redact_text(str(exc))}"
