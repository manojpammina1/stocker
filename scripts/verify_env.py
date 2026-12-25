#!/usr/bin/env python3
"""Verify required environment variables are set without revealing secret values."""

from __future__ import annotations

import os
import sys
from pathlib import Path

REQUIRED_ENV_VARS: tuple[str, ...] = (
    "NEXT_PUBLIC_SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "FINNHUB_API_KEY",
    "TWELVE_DATA_API_KEY",
    "FMP_API_KEY",
    "GEMINI_API_KEY",
    "DISCORD_WEBHOOK_URL",
)


def load_dotenv_file(path: Path) -> None:
    """Minimal .env loader (does not overwrite existing environment variables)."""
    if not path.is_file():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


def verify_environment(repo_root: Path | None = None) -> list[str]:
    """Load local .env files if present and return a list of missing variable names."""
    root = repo_root or Path(__file__).resolve().parents[1]
    for candidate in (
        root / ".env",
        root / "apps" / "worker" / ".env",
        root / "apps" / "web" / ".env.local",
    ):
        load_dotenv_file(candidate)

    missing: list[str] = []
    for var in REQUIRED_ENV_VARS:
        val = os.environ.get(var, "").strip()
        if not val:
            missing.append(var)
    return missing


def main() -> int:
    missing = verify_environment()
    print("Environment Verification Report")
    print("-" * 40)
    for var in REQUIRED_ENV_VARS:
        status = "MISSING" if var in missing else "OK"
        print(f"  [{status:7s}] {var}")

    if missing:
        print(f"\nFailed: {len(missing)} required variable(s) not set.")
        return 1

    print("\nSuccess: All required environment variables are set.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
