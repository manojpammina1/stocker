"""Central configuration for apps/worker.

Never exposes secrets to apps/web. Enforces Hard Constraints #2, #3, #4, and #5.
"""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path

from dotenv import load_dotenv

_FILE_PARENTS = Path(__file__).resolve().parents
REPO_ROOT = _FILE_PARENTS[2] if len(_FILE_PARENTS) > 2 else _FILE_PARENTS[-1]
for _env_file in (REPO_ROOT / ".env", Path(__file__).resolve().parent / ".env"):
    if _env_file.is_file():
        load_dotenv(_env_file, override=False)

MAX_ACTIVE_TICKERS = 50
FINNHUB_MAX_REST_CALLS_PER_MIN = 60
NEWS_POLL_INTERVAL_MINUTES = 15
DEFAULT_GEMINI_MODEL = "gemini-flash-lite-latest"


@dataclass(frozen=True)
class WorkerSettings:
    supabase_url: str = ""
    supabase_service_role_key: str = ""
    finnhub_api_key: str = ""
    twelve_data_api_key: str = ""
    tiingo_api_key: str = ""
    fmp_api_key: str = ""
    sec_user_agent: str = "Stocker/1.0 (contact@example.com)"
    gemini_api_key: str = ""
    gemini_model: str = DEFAULT_GEMINI_MODEL
    discord_webhook_url: str = ""
    resend_api_key: str = ""
    alert_email_from: str = "alerts@example.com"
    alert_email_to: str = ""
    vapid_private_key: str = ""
    vapid_claims_sub: str = "mailto:alerts@example.com"
    worker_internal_secret: str = "dev-worker-secret"
    port: int = 8000

    @classmethod
    def from_env(cls) -> WorkerSettings:
        return cls(
            supabase_url=os.getenv("NEXT_PUBLIC_SUPABASE_URL", "").rstrip("/"),
            supabase_service_role_key=os.getenv("SUPABASE_SERVICE_ROLE_KEY", ""),
            finnhub_api_key=os.getenv("FINNHUB_API_KEY", ""),
            twelve_data_api_key=os.getenv("TWELVE_DATA_API_KEY", ""),
            tiingo_api_key=os.getenv("TIINGO_API_KEY", ""),
            fmp_api_key=os.getenv("FMP_API_KEY", ""),
            sec_user_agent=os.getenv(
                "SEC_EDGAR_USER_AGENT",
                "StockResearchDashboard/1.0 (contact@example.com)",
            ),
            gemini_api_key=os.getenv("GEMINI_API_KEY", ""),
            gemini_model=os.getenv("GEMINI_MODEL", DEFAULT_GEMINI_MODEL),
            discord_webhook_url=os.getenv("DISCORD_WEBHOOK_URL", ""),
            resend_api_key=os.getenv("RESEND_API_KEY", ""),
            alert_email_from=os.getenv("ALERT_EMAIL_FROM", "alerts@example.com"),
            alert_email_to=os.getenv("ALERT_EMAIL_TO", ""),
            vapid_private_key=os.getenv("VAPID_PRIVATE_KEY", ""),
            vapid_claims_sub=os.getenv("VAPID_CLAIMS_SUB", "mailto:alerts@example.com"),
            worker_internal_secret=os.getenv("WORKER_INTERNAL_SECRET", "dev-worker-secret"),
            port=int(os.getenv("PORT", "8000")),
        )
