"""Background-only Gemini Flash-Lite structured JSON generator.

Hard Constraint #3 (Cache-First AI):
This module MUST ONLY be invoked inside apps/worker background jobs—never on page load
or HTTP GET. Outputs are strictly validated JSON persisted to PostgreSQL.
"""

from __future__ import annotations

import json
import logging
from typing import Any, Literal

import httpx
from pydantic import BaseModel, Field

from config import WorkerSettings
from redaction import redact_exc

logger = logging.getLogger(__name__)


class ThesisPoint(BaseModel):
    point: str
    source_url: str


class BeginnerCard(BaseModel):
    how_they_make_money: str
    top_competitors: list[str]
    biggest_risk: str
    bull_case: list[ThesisPoint]
    bear_case: list[ThesisPoint]


class NewsTriageResult(BaseModel):
    category: Literal["noise", "catalyst", "urgent_risk"]
    severity_score: int = Field(ge=1, le=10)
    ai_summary: str


class MarketRadarTriageResult(BaseModel):
    event_kind: Literal["breaking_news", "ipo_buzz"]
    symbol: str | None = None
    company_name: str | None = None
    category: Literal["noise", "catalyst", "urgent_risk"]
    severity_score: int = Field(ge=1, le=10)
    ai_summary: str


class GeminiFlashLiteClient:
    """Strict structured JSON client for Gemini Flash-Lite background jobs."""

    BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models"

    def __init__(
        self,
        settings: WorkerSettings,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.settings = settings
        self._http = http_client

    async def _call_gemini_json(self, prompt: str) -> dict[str, Any]:
        if not self.settings.gemini_api_key:
            raise RuntimeError("GEMINI_API_KEY is not configured.")

        url = f"{self.BASE_URL}/{self.settings.gemini_model}:generateContent"
        payload = {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {
                "temperature": 0.2,
                "responseMimeType": "application/json",
            },
        }
        headers = {
            "Content-Type": "application/json",
            "x-goog-api-key": self.settings.gemini_api_key,
        }

        if self._http is not None:
            resp = await self._http.post(url, json=payload, headers=headers, timeout=30.0)
            resp.raise_for_status()
            data = resp.json()
        else:
            async with httpx.AsyncClient(timeout=30.0) as client:
                resp = await client.post(url, json=payload, headers=headers)
                resp.raise_for_status()
                data = resp.json()

        text = data["candidates"][0]["content"]["parts"][0]["text"]
        return json.loads(text)

    async def generate_beginner_card(
        self,
        symbol: str,
        company_name: str,
        fundamentals: dict[str, Any],
    ) -> dict[str, Any]:
        """Generate and validate the exact cached Explain-Like-I'm-18 JSON card."""
        sec_url = f"https://www.sec.gov/edgar/browse/?CIK={symbol}"
        prompt = (
            f"You are explaining {company_name} ({symbol}) to a smart 18-year-old beginner investor. "
            "Do NOT calculate stock scores or financial ratios. Return ONLY valid JSON matching this exact schema:\n"
            '{\n'
            '  "how_they_make_money": "2-3 plain English sentences",\n'
            '  "top_competitors": ["Competitor 1", "Competitor 2", "Competitor 3"],\n'
            '  "biggest_risk": "1-2 plain English sentences",\n'
            '  "bull_case": [{"point": "...", "source_url": "https://..."}],\n'
            '  "bear_case": [{"point": "...", "source_url": "https://..."}]\n'
            '}\n'
            f"Context fundamentals: {json.dumps(fundamentals)[:1500]}\n"
            f"Use real public reference URLs (such as {sec_url} or investor relations pages)."
        )

        if not self.settings.gemini_api_key:
            return self._fallback_beginner_card(symbol, company_name, sec_url)

        try:
            raw = await self._call_gemini_json(prompt)
            validated = BeginnerCard.model_validate(raw)
            return validated.model_dump()
        except Exception as exc:  # pragma: no cover - defensive fallback
            logger.warning("Gemini beginner_card fallback for %s: %s", symbol, redact_exc(exc))
            return self._fallback_beginner_card(symbol, company_name, sec_url)

    async def triage_news_headline(
        self,
        symbol: str,
        headline: str,
        summary: str = "",
    ) -> dict[str, Any]:
        """Classify a Finnhub news event into strict JSON: noise | catalyst | urgent_risk."""
        prompt = (
            f"Triage this stock news item for {symbol} for a long-term retail investor. "
            "Return ONLY valid JSON matching this exact schema:\n"
            '{"category": "noise" | "catalyst" | "urgent_risk", "severity_score": 1-10 integer, '
            '"ai_summary": "max 2 plain English sentences"}\n'
            "Use 'urgent_risk' (severity 7-10) ONLY for SEC investigations, accounting fraud, bankruptcy, "
            "product recalls, CEO sudden exit, major guidance cuts, or existential regulatory actions.\n"
            f"Headline: {headline}\n"
            f"Summary: {summary[:600]}"
        )

        if not self.settings.gemini_api_key:
            return self._deterministic_keyword_fallback(headline)

        try:
            raw = await self._call_gemini_json(prompt)
            validated = NewsTriageResult.model_validate(raw)
            return validated.model_dump()
        except Exception as exc:
            logger.warning("Gemini news triage fallback for %s: %s", symbol, redact_exc(exc))
            return self._deterministic_keyword_fallback(headline)

    async def triage_market_radar_headline(
        self,
        headline: str,
        summary: str = "",
    ) -> dict[str, Any]:
        """Triage a market-wide headline (CEO cases, meme squeezes, Anthropic/AI IPOs) into strict JSON."""
        prompt = (
            "You are scanning market-wide financial news for retail investors looking for major stock events "
            "outside their watchlist (e.g. viral squeezes like GameStop, CEO scandals/lawsuits, major IPOs like Anthropic/OpenAI/SpaceX, or big stock catalysts). "
            "Return ONLY valid JSON matching this exact schema:\n"
            '{"event_kind": "breaking_news" | "ipo_buzz", '
            '"symbol": "TICKER or null if private company/macro", '
            '"company_name": "Company Name or null", '
            '"category": "noise" | "catalyst" | "urgent_risk", '
            '"severity_score": 1-10 integer, '
            '"ai_summary": "max 2 plain English sentences explaining why an investor should care"}\n'
            "Use event_kind='ipo_buzz' for IPO filings, valuations, or upcoming public listings (e.g., Anthropic, SpaceX, Stripe). "
            "Use category='noise' with severity 1-3 for unrelated geopolitics or mundane filler.\n"
            f"Headline: {headline}\n"
            f"Summary: {summary[:600]}"
        )

        if not self.settings.gemini_api_key:
            return self._deterministic_radar_fallback(headline)

        try:
            raw = await self._call_gemini_json(prompt)
            validated = MarketRadarTriageResult.model_validate(raw)
            data = validated.model_dump()
            if data.get("symbol"):
                sym = str(data["symbol"]).strip().upper().replace("$", "")
                data["symbol"] = sym if sym.replace(".", "").replace("-", "").isalnum() and len(sym) <= 8 else None
            return data
        except Exception as exc:
            logger.warning("Gemini market radar fallback: %s", redact_exc(exc))
            return self._deterministic_radar_fallback(headline)

    @staticmethod
    def _deterministic_radar_fallback(headline: str) -> dict[str, Any]:
        lower = headline.lower()
        is_ipo = any(k in lower for k in ("ipo", "public listing", "anthropic", "spacex", "stripe", "openai"))
        base = GeminiFlashLiteClient._deterministic_keyword_fallback(headline)
        if is_ipo and base["category"] == "noise":
            base = {
                "category": "catalyst",
                "severity_score": 6,
                "ai_summary": f"Notable IPO watch update: {headline[:180]}.",
            }
        return {
            "event_kind": "ipo_buzz" if is_ipo else "breaking_news",
            "symbol": None,
            "company_name": None,
            **base,
        }

    @staticmethod
    def _fallback_beginner_card(symbol: str, company_name: str, sec_url: str) -> dict[str, Any]:
        return BeginnerCard(
            how_they_make_money=(
                f"{company_name} ({symbol}) generates revenue from its core products and services. "
                "Configure GEMINI_API_KEY in apps/worker to populate the AI-cached plain-English summary."
            ),
            top_competitors=["Sector Peer A", "Sector Peer B"],
            biggest_risk="Competitive pressure, macroeconomic shifts, or execution misses.",
            bull_case=[
                ThesisPoint(
                    point="Review recent 10-K revenue drivers and free cash flow durability.",
                    source_url=sec_url,
                )
            ],
            bear_case=[
                ThesisPoint(
                    point="Review Risk Factors (Item 1A) in the latest SEC 10-K filing.",
                    source_url=sec_url,
                )
            ],
        ).model_dump()

    @staticmethod
    def _deterministic_keyword_fallback(headline: str) -> dict[str, Any]:
        lower = headline.lower()
        urgent_keywords = (
            "sec probe",
            "investigation",
            "subpoena",
            "fraud",
            "accounting",
            "bankruptcy",
            "recall",
            "slashes guidance",
            "guidance cut",
            "doj lawsuit",
        )
        catalyst_keywords = (
            "beats earnings",
            "raises guidance",
            "fda approval",
            "new partnership",
            "buyback",
            "record revenue",
        )
        if any(k in lower for k in urgent_keywords):
            return {
                "category": "urgent_risk",
                "severity_score": 8,
                "ai_summary": f"Potential high-severity risk flagged in headline: {headline[:180]}.",
            }
        if any(k in lower for k in catalyst_keywords):
            return {
                "category": "catalyst",
                "severity_score": 5,
                "ai_summary": f"Potential business catalyst reported: {headline[:180]}.",
            }
        return {
            "category": "noise",
            "severity_score": 2,
            "ai_summary": f"Routine market coverage: {headline[:180]}.",
        }
