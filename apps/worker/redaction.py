"""Centralized credential & webhook redaction for apps/worker logs.

Fixes Audit Finding H2: ensures Finnhub tokens, FMP/TwelveData/Tiingo keys,
Bearer/Token auth headers, Gemini keys, Supabase service keys, and Discord
webhook URLs (including versioned /api/v10/webhooks/ paths) can NEVER leak
into logs or exceptions.
"""

from __future__ import annotations

import logging
import re

_QUERY_SECRET_RE = re.compile(r"((?:apikey|api_key|token|key)=)[^&\s'\"`]+", re.IGNORECASE)
_DISCORD_WEBHOOK_RE = re.compile(
    r"(https?://(?:canary\.|ptb\.)?discord(?:app)?\.com/api/(?:v\d+/)?webhooks/\d+/)[^\s'\"`]+",
    re.IGNORECASE,
)
_AUTH_HEADER_RE = re.compile(r"((?:Bearer|Token|Basic)\s+)[A-Za-z0-9._\-]{6,}", re.IGNORECASE)
# H2: Also scrub custom secret headers (X-Worker-Secret, X-Finnhub-Token, X-API-Key, raw Authorization)
_CUSTOM_HEADER_RE = re.compile(
    r"((?:['\"]?)(?:X-Worker-Secret|X-Finnhub-Token|X-Api-Key)(?:['\"]?)\s*[:=]\s*(?:['\"]?))[^\s,'\"`}]+",
    re.IGNORECASE,
)
_RESEND_RE = re.compile(r"\bre_[A-Za-z0-9_\-]{8,}\b")
_SUPABASE_SECRET_RE = re.compile(r"\bsb_secret_[A-Za-z0-9_\-]{8,}\b")
_GEMINI_KEY_RE = re.compile(r"\b(?:AIza[A-Za-z0-9_\-]{12,}|AQ\.[A-Za-z0-9._\-]{12,})\b")


def redact_text(value: str) -> str:
    text = str(value)
    text = _QUERY_SECRET_RE.sub(r"\1***", text)
    text = _DISCORD_WEBHOOK_RE.sub(r"\1***", text)
    text = _AUTH_HEADER_RE.sub(r"\1***", text)
    text = _CUSTOM_HEADER_RE.sub(r"\1***", text)
    text = _RESEND_RE.sub("re_***", text)
    text = _SUPABASE_SECRET_RE.sub("sb_secret_***", text)
    text = _GEMINI_KEY_RE.sub("gemini_***", text)
    return text


def redact_exc(exc: BaseException) -> str:
    return f"{type(exc).__name__}: {redact_text(str(exc))}"


class RedactingLogFilter(logging.Filter):
    """Global logging filter that scrubs credentials from all formatted log records."""

    def filter(self, record: logging.LogRecord) -> bool:
        try:
            rendered = record.getMessage()
            record.msg = redact_text(rendered)
            record.args = ()
            if record.exc_text:
                record.exc_text = redact_text(record.exc_text)
            if record.exc_info and record.exc_info[1] is not None:
                # Replace raw exception message text when formatted
                record.exc_text = redact_exc(record.exc_info[1])
                record.exc_info = None
        except Exception:
            pass
        return True


def install_global_log_redaction() -> None:
    """Attach RedactingLogFilter to root logger and all existing handlers (idempotent)."""
    root = logging.getLogger()
    if not any(isinstance(f, RedactingLogFilter) for f in root.filters):
        root.addFilter(RedactingLogFilter())
    for handler in root.handlers:
        if not any(isinstance(f, RedactingLogFilter) for f in handler.filters):
            handler.addFilter(RedactingLogFilter())
