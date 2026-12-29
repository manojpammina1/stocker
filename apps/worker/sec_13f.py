"""Official SEC EDGAR Form 13F-HR Super-Investor Tracker (Free Government API).

Tracks low-turnover, multi-year compounder super-investors (per academic 13F Alpha Cloning
research showing low-turnover conviction overlap overcomes the 45-day SEC reporting lag).
Uses ONLY official SEC EDGAR endpoints (https://data.sec.gov & https://www.sec.gov) with a
polite User-Agent header and rate pacing.
"""

from __future__ import annotations

import asyncio
import logging
import re
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from typing import Any

import httpx

from db import SupabaseWorkerDB
from redaction import redact_exc

logger = logging.getLogger(__name__)

SEC_HEADERS = {
    "User-Agent": "StockerResearchApp/1.0 (contact@stocker-research.local)",
    "Accept-Encoding": "gzip, deflate",
}

# 6 legendary low-turnover, high-conviction US super-investors
SUPERINVESTORS: list[dict[str, str]] = [
    {
        "cik": "0001067983",
        "manager_name": "Warren Buffett",
        "fund_name": "Berkshire Hathaway",
        "turnover_style": "very_low_turnover",
    },
    {
        "cik": "0001336528",
        "manager_name": "Bill Ackman",
        "fund_name": "Pershing Square",
        "turnover_style": "concentrated_core",
    },
    {
        "cik": "0001569205",
        "manager_name": "Terry Smith",
        "fund_name": "Fundsmith LLP",
        "turnover_style": "very_low_turnover",
    },
    {
        "cik": "0001112520",
        "manager_name": "Chuck Akre",
        "fund_name": "Akre Capital",
        "turnover_style": "very_low_turnover",
    },
    {
        "cik": "0001061768",
        "manager_name": "Seth Klarman",
        "fund_name": "Baupost Group",
        "turnover_style": "value_low_turnover",
    },
    {
        "cik": "0001709323",
        "manager_name": "Li Lu",
        "fund_name": "Himalaya Capital",
        "turnover_style": "very_low_turnover",
    },
]

# Well-known issuer name prefixes -> exact US ticker symbol (handles abbreviated 13F issuer names)
ISSUER_ALIASES: dict[str, str] = {
    "APPLE INC": "AAPL",
    "MICROSOFT CORP": "MSFT",
    "ALPHABET INC": "GOOGL",
    "AMAZON COM": "AMZN",
    "META PLATFORMS": "META",
    "NVIDIA CORP": "NVDA",
    "AMERICAN EXPRESS": "AXP",
    "BANK AMER": "BAC",
    "BANK OF AMERICA": "BAC",
    "COCA COLA": "KO",
    "CHEVRON CORP": "CVX",
    "OCCIDENTAL PETE": "OXY",
    "MOODYS CORP": "MCO",
    "CHUBB LTD": "CB",
    "CHUBB LIMITED": "CB",
    "KRAFT HEINZ": "KHC",
    "DAVITA INC": "DVA",
    "VERISIGN INC": "VRSN",
    "KROGER CO": "KR",
    "VISA INC": "V",
    "MASTERCARD INC": "MA",
    "MASTERCARD INCORPORATED": "MA",
    "COSTCO WHSL": "COST",
    "COSTCO WHOLESALE": "COST",
    "BERKSHIRE HATHAWAY": "BRK-B",
    "CHIPOTLE MEXICAN GRILL": "CMG",
    "HILTON WORLDWIDE": "HLT",
    "RESTAURANT BRANDS": "QSR",
    "HOWARD HUGHES": "HHH",
    "BROOKFIELD CORP": "BN",
    "NIKE INC": "NKE",
    "UBER TECHNOLOGIES": "UBER",
    "SEAPORT ENTMT": "SEG",
    "AUTOMATIC DATA PROCESSING": "ADP",
    "STRYKER CORP": "SYK",
    "PHILIP MORRIS": "PM",
    "NOVO NORDISK": "NVO",
    "WATERS CORP": "WAT",
    "IDEXX LABS": "IDXX",
    "METTLER TOLEDO": "MTD",
    "CHURCH DWIGHT": "CHD",
    "MARRIOTT INTL": "MAR",
    "OTIS WORLDWIDE": "OTIS",
    "PEPSICO INC": "PEP",
    "PROCTER GAMBLE": "PG",
    "UNILEVER PLC": "UL",
    "HOME DEPOT": "HD",
    "DOMINOS PIZZA": "DPZ",
    "POOL CORP": "POOL",
    "SIRIUS XM": "SIRI",
    "KKR CO": "KKR",
    "OREILLY AUTOMOTIVE": "ORLY",
    "O REILLY AUTOMOTIVE": "ORLY",
    "AMERICAN TOWER": "AMT",
    "COSTAR GROUP": "CSGP",
    "ROPER TECHNOLOGIES": "ROP",
    "CARMAX INC": "KMX",
    "EAST WEST BANCORP": "EWBC",
    "LIBERTY GLOBAL": "LBTYK",
    "WILLIS TOWERS WATSON": "WTW",
    "ELEVANCE HEALTH": "ELV",
    "WESCO INTL": "WCC",
    "FERGUSON ENTERPRISES": "FERG",
    "FIDELITY NATL": "FIS",
    "CHARTER COMMUNICATIONS": "CHTR",
    "UNITEDHEALTH GROUP": "UNH",
    "ELI LILLY": "LLY",
    "JPMORGAN CHASE": "JPM",
    "GOLDMAN SACHS": "GS",
    "EXXON MOBIL": "XOM",
    "WALMART INC": "WMT",
    "BROADCOM INC": "AVGO",
    "ORACLE CORP": "ORCL",
    "SALESFORCE INC": "CRM",
    "ADOBE INC": "ADBE",
    "NETFLIX INC": "NFLX",
    "TESLA INC": "TSLA",
    "STARBUCKS CORP": "SBUX",
    "MCDONALDS CORP": "MCD",
    "BOOKING HLDGS": "BKNG",
    "BOOKING HOLDINGS": "BKNG",
    "AIRBNB INC": "ABNB",
    "WALT DISNEY": "DIS",
    "DISNEY WALT": "DIS",
    "CATERPILLAR INC": "CAT",
    "GENERAL ELECTRIC": "GE",
    "GE AEROSPACE": "GE",
    "THERMO FISHER": "TMO",
    "ABBVIE INC": "ABBV",
    "JOHNSON JOHNSON": "JNJ",
    "MERCK CO": "MRK",
    "TEXAS INSTRS": "TXN",
    "TEXAS INSTRUMENTS": "TXN",
    "QUALCOMM INC": "QCOM",
    "ADVANCED MICRO DEVICES": "AMD",
    "PAYPAL HLDGS": "PYPL",
    "PAYPAL HOLDINGS": "PYPL",
    "INTUIT INC": "INTU",
    "SERVICENOW INC": "NOW",
    "UNION PAC": "UNP",
    "DEERE CO": "DE",
    "LOWES COS": "LOW",
    "HONEYWELL INTL": "HON",
    "NEXTERA ENERGY": "NEE",
    "CAPITAL ONE": "COF",
    "CITIGROUP INC": "C",
    "NU HLDGS": "NU",
    "AON PLC": "AON",
    "FAIR ISAAC": "FICO",
    "CROCS INC": "CROX",
    "SABLE OFFSHORE": "SOC",
}


def normalize_issuer_name(raw: str) -> str:
    cleaned = re.sub(r"[^A-Z0-9 ]+", " ", raw.upper())
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned


def resolve_symbol_from_issuer(issuer_name: str, sec_name_map: dict[str, str] | None = None) -> str | None:
    """Resolve an official 13F issuer name to a US stock ticker symbol."""
    norm = normalize_issuer_name(issuer_name)
    if not norm:
        return None

    for prefix, sym in ISSUER_ALIASES.items():
        if norm == prefix or norm.startswith(prefix + " "):
            return sym

    if sec_name_map:
        if norm in sec_name_map:
            return sec_name_map[norm]
        # Strip trailing corporate suffixes for fuzzy SEC title match
        trimmed = re.sub(
            r"\b(INC|INCORPORATED|CORP|CORPORATION|CO|LTD|LIMITED|PLC|HOLDINGS|HLDGS|GROUP|COM|NEW|CL [A-Z]|CLASS [A-Z])\b",
            "",
            norm,
        )
        trimmed = re.sub(r"\s+", " ", trimmed).strip()
        if trimmed and trimmed in sec_name_map:
            return sec_name_map[trimmed]

    return None


def parse_13f_infotable_xml(
    xml_bytes: bytes,
    sec_name_map: dict[str, str] | None = None,
    top_n: int = 15,
) -> list[dict[str, Any]]:
    """Parse an official SEC 13F-HR XML infotable, aggregate multi-account lines, and compute weights."""
    root = ET.fromstring(xml_bytes)

    def _local(tag: str) -> str:
        return tag.split("}", 1)[-1] if "}" in tag else tag

    by_key: dict[str, dict[str, Any]] = {}
    total_portfolio_value = 0

    for elem in root.iter():
        if _local(elem.tag) != "infoTable":
            continue
        issuer = ""
        cusip = ""
        val_raw = 0
        shares = 0
        put_call = ""

        for child in elem:
            ctag = _local(child.tag)
            text = (child.text or "").strip()
            if ctag == "nameOfIssuer":
                issuer = text
            elif ctag == "cusip":
                cusip = text
            elif ctag == "value":
                try:
                    val_raw = int(float(text))
                except ValueError:
                    val_raw = 0
            elif ctag == "putCall":
                put_call = text.upper()
            elif ctag == "shrsOrPrnAmt":
                for sub in child:
                    if _local(sub.tag) == "sshPrnamt":
                        try:
                            shares = int(float((sub.text or "0").strip()))
                        except ValueError:
                            shares = 0

        if put_call in ("PUT", "CALL") or val_raw <= 0 or not issuer:
            continue  # Skip options derivatives — focus strictly on long equity positions

        # Note: Post-2023 SEC 13F XML reports value in exact dollars (older filings used $1,000s);
        # relative portfolio_weight_pct is invariant to unit scale, and we normalize display USD.
        total_portfolio_value += val_raw
        symbol = resolve_symbol_from_issuer(issuer, sec_name_map)
        if not symbol:
            continue

        cur = by_key.get(symbol)
        if cur is None:
            by_key[symbol] = {
                "symbol": symbol,
                "issuer_name": issuer,
                "cusip": cusip,
                "value_usd": val_raw,
                "shares": shares,
            }
        else:
            cur["value_usd"] += val_raw
            cur["shares"] += shares

    if total_portfolio_value <= 0:
        return []

    rows = sorted(by_key.values(), key=lambda r: r["value_usd"], reverse=True)[:top_n]
    for row in rows:
        row["portfolio_weight_pct"] = round((row["value_usd"] / total_portfolio_value) * 100.0, 2)
    return rows


class SEC13FTracker:
    """Fetches official SEC EDGAR Form 13F-HR holdings for legendary low-turnover super-investors."""

    def __init__(
        self,
        db: SupabaseWorkerDB,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.db = db
        self._http = http_client
        self._sec_name_map: dict[str, str] | None = None

    async def _get(self, url: str) -> httpx.Response:
        if self._http is not None:
            resp = await self._http.get(url, headers=SEC_HEADERS, timeout=25.0)
            resp.raise_for_status()
            return resp
        async with httpx.AsyncClient(timeout=25.0, headers=SEC_HEADERS, follow_redirects=True) as client:
            resp = await client.get(url)
            resp.raise_for_status()
            return resp

    async def _load_sec_ticker_map(self) -> dict[str, str]:
        if self._sec_name_map is not None:
            return self._sec_name_map
        mapping: dict[str, str] = {}
        try:
            resp = await self._get("https://www.sec.gov/files/company_tickers.json")
            data = resp.json()
            if isinstance(data, dict):
                for entry in data.values():
                    if not isinstance(entry, dict):
                        continue
                    title = str(entry.get("title") or "")
                    ticker = str(entry.get("ticker") or "").upper()
                    if not title or not ticker:
                        continue
                    norm = normalize_issuer_name(title)
                    mapping.setdefault(norm, ticker)
                    trimmed = re.sub(
                        r"\b(INC|INCORPORATED|CORP|CORPORATION|CO|LTD|LIMITED|PLC|HOLDINGS|HLDGS|GROUP)\b",
                        "",
                        norm,
                    )
                    trimmed = re.sub(r"\s+", " ", trimmed).strip()
                    if trimmed:
                        mapping.setdefault(trimmed, ticker)
        except Exception as exc:
            logger.warning("Could not load SEC company_tickers.json: %s", redact_exc(exc))
        self._sec_name_map = mapping
        return mapping

    async def fetch_manager_latest_13f(self, manager: dict[str, str]) -> list[dict[str, Any]]:
        """Download and parse the latest Form 13F-HR filing for one super-investor."""
        cik_padded = manager["cik"].zfill(10)
        cik_int = str(int(cik_padded))
        sec_map = await self._load_sec_ticker_map()

        sub_resp = await self._get(f"https://data.sec.gov/submissions/CIK{cik_padded}.json")
        recent = (sub_resp.json().get("filings") or {}).get("recent") or {}
        forms = recent.get("form") or []
        accessions = recent.get("accessionNumber") or []
        filing_dates = recent.get("filingDate") or []
        report_dates = recent.get("reportDate") or []

        target_acc = None
        filing_date = None
        report_period = None
        for idx, form in enumerate(forms):
            if form == "13F-HR":
                target_acc = str(accessions[idx]).replace("-", "")
                filing_date = str(filing_dates[idx])[:10] if idx < len(filing_dates) else None
                report_period = str(report_dates[idx])[:10] if idx < len(report_dates) else None
                break

        if not target_acc:
            return []

        await asyncio.sleep(0.25)
        idx_url = f"https://www.sec.gov/Archives/edgar/data/{cik_int}/{target_acc}/index.json"
        idx_resp = await self._get(idx_url)
        items = (idx_resp.json().get("directory") or {}).get("item") or []

        xml_candidates = [
            str(it.get("name"))
            for it in items
            if str(it.get("name") or "").lower().endswith(".xml")
            and "primary" not in str(it.get("name") or "").lower()
            and "xsl" not in str(it.get("name") or "").lower()
        ]
        if not xml_candidates:
            return []

        # Pick the infoTable XML (prefer filename containing 'info', otherwise largest/first non-primary XML)
        xml_name = next((n for n in xml_candidates if "info" in n.lower()), xml_candidates[0])
        await asyncio.sleep(0.25)
        xml_url = f"https://www.sec.gov/Archives/edgar/data/{cik_int}/{target_acc}/{xml_name}"
        xml_resp = await self._get(xml_url)

        parsed = parse_13f_infotable_xml(xml_resp.content, sec_name_map=sec_map, top_n=15)
        now_iso = datetime.now(timezone.utc).isoformat()
        return [
            {
                "id": f"{cik_padded}:{row['symbol']}",
                "cik": cik_padded,
                "manager_name": manager["manager_name"],
                "fund_name": manager["fund_name"],
                "turnover_style": manager["turnover_style"],
                "filing_date": filing_date,
                "report_period": report_period,
                "symbol": row["symbol"],
                "issuer_name": row["issuer_name"],
                "cusip": row["cusip"],
                "value_usd": row["value_usd"],
                "shares": row["shares"],
                "portfolio_weight_pct": row["portfolio_weight_pct"],
                "updated_at": now_iso,
            }
            for row in parsed
        ]

    async def sync_all_superinvestors(self) -> dict[str, Any]:
        """Sync latest 13F-HR filings for all 6 low-turnover super-investors into Supabase."""
        all_rows: list[dict[str, Any]] = []
        synced_ids_by_cik: dict[str, set[str]] = {}
        managers_ok = 0

        for mgr in SUPERINVESTORS:
            try:
                rows = await self.fetch_manager_latest_13f(mgr)
                if rows:
                    all_rows.extend(rows)
                    cik_padded = mgr["cik"].zfill(10)
                    synced_ids_by_cik[cik_padded] = {str(r["id"]) for r in rows if r.get("id")}
                    managers_ok += 1
                await asyncio.sleep(0.3)
            except Exception as exc:
                logger.warning("SEC 13F sync failed for %s: %s", mgr["fund_name"], redact_exc(exc))

        pruned_removed = 0
        if all_rows:
            await self.db.insert(
                "superinvestor_holdings",
                all_rows,
                upsert=True,
                on_conflict="id",
            )
            # M5: Prune exited/removed 13F holdings for each successfully synced manager!
            for cik_padded, current_ids in synced_ids_by_cik.items():
                try:
                    existing_rows = await self.db.select(
                        "superinvestor_holdings",
                        params={"select": "id,cik", "cik": f"eq.{cik_padded}"},
                    )
                    for old_row in existing_rows:
                        old_id = str(old_row.get("id") or "")
                        if old_id and old_id not in current_ids and hasattr(self.db, "delete"):
                            await self.db.delete("superinvestor_holdings", {"id": f"eq.{old_id}"})
                            pruned_removed += 1
                except Exception as exc:
                    logger.warning("Could not prune stale 13F holdings for CIK %s: %s", cik_padded, redact_exc(exc))

        return {
            "managers_synced": managers_ok,
            "holdings_saved": len(all_rows),
            "holdings_pruned": pruned_removed,
        }

    async def get_symbol_overlap_map(self) -> dict[str, list[str]]:
        """Return {symbol: ['Warren Buffett (Berkshire Hathaway)', ...]} from cached DB rows."""
        rows = await self.db.select(
            "superinvestor_holdings",
            params={"select": "symbol,manager_name,fund_name,portfolio_weight_pct"},
        )
        overlap: dict[str, list[str]] = {}
        for r in rows:
            sym = str(r.get("symbol") or "").upper()
            if not sym:
                continue
            label = f"{r.get('manager_name')} ({r.get('fund_name')})"
            overlap.setdefault(sym, [])
            if label not in overlap[sym]:
                overlap[sym].append(label)
        return overlap
