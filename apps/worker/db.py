"""Supabase PostgREST service-role client for apps/worker ONLY.

Hard Constraint #5: SUPABASE_SERVICE_ROLE_KEY is strictly isolated to apps/worker.
"""

from __future__ import annotations

from typing import Any

import httpx

from config import WorkerSettings


class SupabaseWorkerDB:
    """Thin async REST client for Supabase tables using the service role key."""

    def __init__(
        self,
        settings: WorkerSettings,
        http_client: httpx.AsyncClient | None = None,
    ) -> None:
        self.settings = settings
        self._http = http_client

    @property
    def configured(self) -> bool:
        return bool(self.settings.supabase_url and self.settings.supabase_service_role_key)

    def _headers(self, prefer: str | None = None) -> dict[str, str]:
        headers = {
            "apikey": self.settings.supabase_service_role_key,
            "Authorization": f"Bearer {self.settings.supabase_service_role_key}",
            "Content-Type": "application/json",
        }
        if prefer:
            headers["Prefer"] = prefer
        return headers

    def _table_url(self, table: str) -> str:
        return f"{self.settings.supabase_url}/rest/v1/{table}"

    async def select(
        self,
        table: str,
        params: dict[str, Any] | None = None,
    ) -> list[dict[str, Any]]:
        if not self.configured:
            return []
        url = self._table_url(table)
        if self._http is not None:
            resp = await self._http.get(url, params=params, headers=self._headers(), timeout=15.0)
            resp.raise_for_status()
            return resp.json()
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.get(url, params=params, headers=self._headers())
            resp.raise_for_status()
            return resp.json()

    async def insert(
        self,
        table: str,
        payload: dict[str, Any] | list[dict[str, Any]],
        upsert: bool = False,
        on_conflict: str | None = None,
    ) -> list[dict[str, Any]]:
        if not self.configured:
            return [payload] if isinstance(payload, dict) else list(payload)
        prefer = "return=representation"
        if upsert:
            prefer = "resolution=merge-duplicates,return=representation"
        params = {"on_conflict": on_conflict} if on_conflict else None
        url = self._table_url(table)
        if self._http is not None:
            resp = await self._http.post(
                url,
                params=params,
                json=payload,
                headers=self._headers(prefer=prefer),
                timeout=15.0,
            )
            resp.raise_for_status()
            return resp.json()
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(
                url,
                params=params,
                json=payload,
                headers=self._headers(prefer=prefer),
            )
            resp.raise_for_status()
            return resp.json()

    async def update(
        self,
        table: str,
        match: dict[str, str],
        payload: dict[str, Any],
    ) -> list[dict[str, Any]]:
        if not self.configured:
            return [payload]
        url = self._table_url(table)
        if self._http is not None:
            resp = await self._http.patch(
                url,
                params=match,
                json=payload,
                headers=self._headers(prefer="return=representation"),
                timeout=15.0,
            )
            resp.raise_for_status()
            return resp.json()
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.patch(
                url,
                params=match,
                json=payload,
                headers=self._headers(prefer="return=representation"),
            )
            resp.raise_for_status()
            return resp.json()

    async def delete(
        self,
        table: str,
        match: dict[str, str],
    ) -> list[dict[str, Any]]:
        if not self.configured:
            return []
        url = self._table_url(table)
        if self._http is not None:
            resp = await self._http.delete(
                url,
                params=match,
                headers=self._headers(prefer="return=representation"),
                timeout=15.0,
            )
            resp.raise_for_status()
            return resp.json()
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.delete(
                url,
                params=match,
                headers=self._headers(prefer="return=representation"),
            )
            resp.raise_for_status()
            return resp.json()

    async def rpc(self, fn_name: str, payload: dict[str, Any] | None = None) -> Any:
        if not self.configured:
            return None
        url = f"{self.settings.supabase_url}/rest/v1/rpc/{fn_name}"
        if self._http is not None:
            resp = await self._http.post(
                url,
                json=payload or {},
                headers=self._headers(),
                timeout=15.0,
            )
            resp.raise_for_status()
            return resp.json()
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(
                url,
                json=payload or {},
                headers=self._headers(),
            )
            resp.raise_for_status()
            return resp.json()
