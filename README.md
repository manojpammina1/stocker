# Stocker — Real-Time Stock Research, 24/7 Risk Alerts & Swing Sandbox

**Stocker** is a beginner-friendly stock research, collaborative swing sandbox, 24/7 emergency risk-alert, and private 2027 Core-Satellite (`70–80%` Core / `20–30%` Satellite) portfolio dashboard built in a monorepo (`apps/web`, `apps/worker`, `supabase`).

---

## Architecture & Hard Constraints

All five architectural constraints are codified in [AGENTS.md](./AGENTS.md) and verified automatically:

1. **No Unofficial Brokerage Scraping:** Zero `robin_stocks` or reverse-engineered brokerage integrations. Trades are executed manually using the 4-question **Before You Buy** checklist and **Staged Order Ticket**.
2. **Single-Stream Finnhub Fan-Out:** Only `apps/worker` connects to Finnhub (1 WebSocket, hard cap of `50` unique active symbols, `<= 60` REST calls/minute). Live prices fan out to browsers exclusively via **Supabase Realtime**.
3. **Cache-First AI:** Gemini Flash-Lite runs only inside `apps/worker` background jobs (`ai_cache.py` / `news_watcher.py`) and stores strict JSON in PostgreSQL. Zero LLM calls happen on page load or HTTP `GET`.
4. **Deterministic Math Only:** Conviction Scores (`0–100`, `40/25/20/15` weights), 14-day RSI, 50/200-day moving averages, Traffic Lights, P&L, Risk-to-Reward, and 366-day long-term capital gains tax timers are computed deterministically in Python/SQL.
5. **Strict Owner/Friend Privacy:** `portfolio_lots`, `transactions`, and `validation_log` are protected by Supabase Row Level Security for `role = 'owner'` only. `apps/web` never uses `SUPABASE_SERVICE_ROLE_KEY`.

---

## Publish & Invite Friends Checklist (15-Minute Go-Live)

### Step 1: Collect Free-Tier Keys
- **Supabase** (DB + Invite-Only Auth + Realtime): Project URL, `anon` key, and `service_role` key
- **Finnhub** (Live WebSocket, quotes, news, peers, earnings): Free API key
- **Twelve Data** (or **Tiingo**): Free API key for 5-yr OHLCV + `SPY` Time Machine
- **Financial Modeling Prep (FMP)**: Free API key for ratios, growth & Free Cash Flow
- **Google AI Studio**: Gemini API key (`gemini-2.5-flash-lite`)
- **Discord**: Server channel Webhook URL for instant risk & health alerts
- *(Optional)* **Resend** API key for email alerts & **VAPID** private key for Web Push

### Step 2: Configure Supabase & RLS
1. Run [supabase/migrations/001_initial_schema.sql](./supabase/migrations/001_initial_schema.sql) in the Supabase SQL Editor (or via `psql`).
2. In **Authentication → Providers → Email**, disable **Allow new users to sign up** (enforces invite-only access).
3. In **Authentication → URL Configuration**:
   - **Site URL:** `https://<your-stocker-app>.vercel.app`
   - **Redirect URLs:** add `https://<your-stocker-app>.vercel.app/auth/callback` and `http://localhost:3000/auth/callback`
4. Invite yourself via **Authentication → Users → Invite User**, click the email to set your password on `/set-password`, then promote yourself to `owner`:
   ```sql
   UPDATE public.profiles SET role = 'owner' WHERE email = 'your-owner-email@example.com';
   ```
5. Verify friend isolation (must print `PASS [friend]: portfolio_lots=0, transactions=0, validation_log=0`):
   ```bash
   psql "$SUPABASE_DB_URL" -v ON_ERROR_STOP=1 -f supabase/tests/rls_verification.sql
   ```

### Step 3: Deploy `apps/worker` to Railway (24/7 Live Engine)
1. Push this repo to GitHub and create a Railway service with **Root Directory = `apps/worker`** (uses [apps/worker/Dockerfile](./apps/worker/Dockerfile) and [apps/worker/railway.json](./apps/worker/railway.json)).
2. Add all worker secrets from [.env.example](./.env.example), including a strong random `WORKER_INTERNAL_SECRET`.
3. Verify `GET https://<your-railway-url>/health` returns `{"status": "ok", "ws_connected": true}`.

### Step 4: Deploy `apps/web` to Vercel (Friend-Facing Web App)
1. Import the same GitHub repo in Vercel with **Root Directory = `apps/web`** (uses [apps/web/vercel.json](./apps/web/vercel.json)).
2. Set **ONLY** these 4 environment variables in Vercel:
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY`
   - `WORKER_API_URL` (`https://<your-railway-url>`)
   - `WORKER_INTERNAL_SECRET` (same value as Railway)
   - **NEVER** put `SUPABASE_SERVICE_ROLE_KEY`, `FINNHUB_API_KEY`, or `GEMINI_API_KEY` in Vercel.

### Step 5: Invite Friends for Validation
1. In Supabase **Authentication → Users → Invite User**, enter each friend's email.
2. They click the invite email → land on `/auth/callback` → set their display name & password on `/set-password` → automatically enter `/dashboard` with `role = 'friend'`.
3. Friends can browse live prices, add tickers (up to 50 cap), vote, post Bull/Bear notes, and compete on the `/sandbox` Leaderboard vs `SPY` — while `/portfolio` and `/validation` remain completely invisible and RLS-locked to you.

---

## Local Development

```bash
cp .env.example .env
apps/worker/.venv/bin/python scripts/verify_env.py
apps/worker/.venv/bin/pytest apps/worker/tests -v

# Terminal 1: Python 3.12 worker (.venv only)
cd apps/worker && .venv/bin/uvicorn main:app --host 127.0.0.1 --port 8000

# Terminal 2: Next.js 16.5 frontend (Turbopack)
cd apps/web && npm run dev
```

---

## 90-Day Private Validation Protocol

1. **Daily Uptime Audit (Days 1–90):** Confirm the 9:00 AM ET `daily_health_check` ping arrives in Discord every weekday and logs to `/validation`.
2. **Extended-Hours & Risk Alert Audit:** Whenever a ticker drops `<= -5%` (regular hours), `<= -3%` (pre/after-hours), or triggers an `urgent_risk` headline (`severity >= 7`), review it in `/validation`, note `expected_vs_actual`, and click **Mark Verified**.
3. **Friend Sandbox Feedback:** Have friends open 5–10 paper swings on `/sandbox` and share feedback on the Beginner Cards, Traffic Lights, and Click-to-Learn tooltips.
4. **Go-Live Gate (Day 90):** Scale beyond the initial `$2,000` Core-Satellite seed once alert verification exceeds `90%`.
