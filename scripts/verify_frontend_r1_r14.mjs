import "./register_test_modules.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const {
  computeLiveMacroHedgeSignal,
  computePersonalizedNextMonthPlan,
  computeSystemicMarketRegime,
  getTodayNewYorkIso,
  normalizeMacroSector,
  parseRobinhoodCsv,
  selectPersonalizedSatellites,
} = await import("../apps/web/src/lib/robinhood-sync.ts");
import { computeTaxTimerDays } from "../apps/web/src/lib/utils.ts";

console.log("=== Stocker Final Pre-Launch Frontend & Allocator Audit (R3, R4, R7, R12, R13, R14 + 525k/1.8k Grids) ===");

const balancedBoostFixtures = JSON.parse(readFileSync(
  new URL("../supabase/tests/017_balanced_boost_fixtures.json", import.meta.url), "utf8",
));
for (const {contribution, core, satellite, expected} of balancedBoostFixtures.allocations) {
  const holdings = [["VOO", "core", core], ["SATFIX", "satellite", satellite]]
    .filter(([, , value]) => value > 0);
  const plan = computePersonalizedNextMonthPlan({
    openLots: holdings.map(([symbol, sleeve, value]) => ({
      id: symbol, symbol, sleeve, shares: 1, entry_price: value, purchase_date: "2026-12-01", status: "open",
    })),
    sqlSummary: holdings.map(([symbol, , value]) => ({
      lot_id: symbol, shares: 1, live_price: value, market_value: value, cost_basis: value,
    })),
    livePrices: Object.fromEntries(holdings.map(([symbol, , value]) => [symbol, value])),
    recentTransactions: [], monthlyBudget: contribution, asOfDateStr: "2026-12-29",
  });
  assert.equal(plan.recommendedSatUsd, expected);
}
for (const {description, symbol, expected} of balancedBoostFixtures.sectors) {
  assert.equal(normalizeMacroSector(description, symbol), expected);
}
console.log("Shared SQL and TypeScript Balanced Boost allocation and sector fixtures passed.");

// 1. R3: Prorated acquisition fees match authoritative SQL (2 @ $10 + $1 fee -> -$0.50; 1 remaining -> basis $10.50, P&L -$0.25)
const planTwoShares = computePersonalizedNextMonthPlan({
  sqlSummary: [{lot_id: "l1", shares: 2, cost_basis: 21, market_value: 20.5, live_price: 10.25, is_long_term: false}],
  openLots: [
    {
      id: "l1",
      user_id: "u1",
      symbol: "TEST",
      sleeve: "satellite",
      shares: 2,
      original_shares: 2,
      entry_price: 10,
      acquisition_fees: 1,
      purchase_date: "2026-12-01",
      target_weight_pct: 10,
      profit_target_pct: 25,
      stop_loss_pct: 15,
      status: "open",
      notes: null,
    },
  ],
  recentTransactions: [],
  livePrices: { TEST: 10.25, VOO: 500, QQQM: 200, VXUS: 65 },
  monthlyBudget: 500,
  asOfDateStr: "2026-12-29",
});
assert.equal(Number(planTwoShares.totalCost.toFixed(2)), 21.0);
assert.equal(Number(planTwoShares.totalValue.toFixed(2)), 20.5);
assert.equal(Number(planTwoShares.totalPnlUsd.toFixed(2)), -0.5);

const planOneShareRemaining = computePersonalizedNextMonthPlan({
  sqlSummary: [{lot_id: "l1", shares: 1, cost_basis: 10.5, market_value: 10.25, live_price: 10.25, is_long_term: false}],
  openLots: [
    {
      id: "l1",
      user_id: "u1",
      symbol: "TEST",
      sleeve: "satellite",
      shares: 1,
      original_shares: 2,
      entry_price: 10,
      acquisition_fees: 1,
      purchase_date: "2026-12-01",
      target_weight_pct: 10,
      profit_target_pct: 25,
      stop_loss_pct: 15,
      status: "partial",
      notes: null,
    },
  ],
  recentTransactions: [],
  livePrices: { TEST: 10.25, VOO: 500, QQQM: 200, VXUS: 65 },
  monthlyBudget: 500,
  asOfDateStr: "2026-12-29",
});
assert.equal(Number(planOneShareRemaining.totalCost.toFixed(2)), 10.5);
assert.equal(Number(planOneShareRemaining.totalValue.toFixed(2)), 10.25);
assert.equal(Number(planOneShareRemaining.totalPnlUsd.toFixed(2)), -0.25);
console.log("✅ R3 Prorated acquisition fees passed ($21.00 -> -$0.50; partial 1sh -> $10.50 basis, -$0.25 P&L)");

// 2. R4a: Missing Core quotes -> price=0 (never Infinity sh @ $0.00)
const noQuotePlan = computePersonalizedNextMonthPlan({
  openLots: [],
  recentTransactions: [],
  livePrices: {},
  monthlyBudget: 500,
  asOfDateStr: "2026-12-29",
});
for (const o of noQuotePlan.coreOrders) {
  assert.equal(o.price, 0);
}
console.log("✅ R4a Missing Core quote produces price=0 (no Infinity shares)");

// 3. R4b: Missing or stale SPY defaults to UNKNOWN (never Bull!) and pauses Satellite buys!
for (const badParams of [
  { spyPrice: 0, spyMa200: 500, spyHigh52w: 600 },
  { spyPrice: 550, spyMa200: null, spyHigh52w: 600 },
  { spyPrice: 550, spyMa200: 500, spyHigh52w: null },
  { spyPrice: 550, spyMa200: 500, spyHigh52w: 600, spyQuoteStale: true },
]) {
  const reg = computeSystemicMarketRegime(badParams);
  assert.equal(reg.regime, "unknown", `Expected unknown regime for ${JSON.stringify(badParams)}, got ${reg.regime}`);
  const satPaused = selectPersonalizedSatellites({
    top50: [
      {
        symbol: "AMD",
        company_name: "AMD",
        sector: "Semiconductors",
        last_price: 150,
        rsi_14: 50,
        return_1y_pct: 40,
        momentum_12_1_pct: 35,
        quality_momentum_score: 92,
        all_year_score: 92,
        stress_worst_90d_pct: -12,
        above_200ma: true,
        superinvestor_count: 1,
      },
    ],
    count: 2,
    satelliteUsd: 150,
    blockedSymbols: new Set(),
    coreAllocatedUsd: 350,
    monthlyBudget: 500,
    marketRegime: reg.regime,
  });
  assert.equal(satPaused.satelliteOrders.length, 0);
  assert.equal(satPaused.unallocatedReserveUsd, 150);
}
console.log("✅ R4b Missing/stale SPY -> UNKNOWN regime, Satellite buys paused fail-closed ($150 -> Reserve)");

// 4. R4c: $500 Crash + empty candidates -> $350 Core / $0 Satellites / $150 Reserve
const crashEmptyPlan = computePersonalizedNextMonthPlan({
  openLots: [],
  recentTransactions: [],
  livePrices: { VOO: 500, QQQM: 200, VXUS: 65, SGOV: 100.3, SPY: 450 },
  monthlyBudget: 500,
  asOfDateStr: "2026-12-29",
});
const crashRegime = computeSystemicMarketRegime({ spyPrice: 450, spyMa200: 550, spyHigh52w: 600 });
assert.equal(crashRegime.regime, "systemic_crash");
const crashEmptySat = selectPersonalizedSatellites({
  top50: [],
  count: 2,
  satelliteUsd: crashEmptyPlan.recommendedSatUsd,
  blockedSymbols: new Set(),
  coreAllocatedUsd: crashEmptyPlan.recommendedCoreUsd,
  monthlyBudget: 500,
  reserveSymbol: crashEmptyPlan.reserveSymbol,
  marketRegime: crashRegime.regime,
});
assert.equal(crashEmptyPlan.recommendedCoreUsd, 350);
assert.equal(crashEmptySat.satelliteOrders.reduce((s, o) => s + o.usd, 0), 0);
assert.equal(crashEmptySat.unallocatedReserveUsd, 150);
console.log("✅ R4c $500 Crash + empty candidates -> $350 Core / $0 Satellites / $150 Reserve");

// 5. R7: America/New_York midnight boundary + future lot exclusion + year 2099 CSV rejection
// 2027-01-01T02:00:00Z is 2026-12-31 9:00 PM EST in America/New_York!
assert.equal(getTodayNewYorkIso(new Date("2027-01-01T02:00:00Z")), "2026-12-31");
assert.equal(getTodayNewYorkIso(new Date("2027-01-01T06:00:00Z")), "2027-01-01");
const futureCsv = parseRobinhoodCsv(
  "Activity Date,Instrument,Description,Trans Code,Quantity,Price,Amount\n01/15/2099,VOO,buy,Buy,1,$500,($500.00)",
  "2026-12-29"
);
assert.ok(futureCsv.errors.length > 0 && futureCsv.rows.length === 0, "Year 2099 buy MUST be rejected");

const futureLotPlan = computePersonalizedNextMonthPlan({
  openLots: [
    {
      id: "fut1",
      user_id: "u1",
      symbol: "VOO",
      sleeve: "core",
      shares: 10,
      entry_price: 500,
      purchase_date: "2099-01-15",
      target_weight_pct: 50,
      profit_target_pct: 25,
      stop_loss_pct: 20,
      status: "open",
      notes: null,
    },
  ],
  recentTransactions: [],
  livePrices: { VOO: 500, QQQM: 200, VXUS: 65 },
  monthlyBudget: 500,
  asOfDateStr: "2026-12-29",
});
assert.equal(futureLotPlan.totalValue, 0, "Future-dated lot MUST be excluded from current balances");
console.log("✅ R7 America/New_York date boundary, year 2099 CSV rejection & future-lot exclusion passed");

// 6. R12: SGOV -> SHV -> CASH reserve fallback
const resSgov = computePersonalizedNextMonthPlan({
  openLots: [],
  recentTransactions: [],
  livePrices: { VOO: 500, QQQM: 200, VXUS: 65 },
  monthlyBudget: 500,
  asOfDateStr: "2026-12-29",
});
assert.equal(resSgov.reserveSymbol, "SGOV");
const resShv = computePersonalizedNextMonthPlan({
  openLots: [],
  recentTransactions: [],
  sqlWashSaleLocks: [{ symbol: "SGOV", latest_loss_date: "2026-12-20", clear_date: "2027-01-20" }],
  livePrices: { VOO: 500, QQQM: 200, VXUS: 65 },
  monthlyBudget: 500,
  asOfDateStr: "2026-12-29",
});
assert.equal(resShv.reserveSymbol, "SHV");
const resCash = computePersonalizedNextMonthPlan({
  openLots: [],
  recentTransactions: [],
  sqlWashSaleLocks: [
    { symbol: "SGOV", latest_loss_date: "2026-12-20", clear_date: "2027-01-20" },
    { symbol: "SHV", latest_loss_date: "2026-12-21", clear_date: "2027-01-21" },
  ],
  livePrices: { VOO: 500, QQQM: 200, VXUS: 65 },
  monthlyBudget: 500,
  asOfDateStr: "2026-12-29",
});
assert.equal(resCash.reserveSymbol, "CASH");
console.log("✅ R12 Reserve fallback passed: SGOV -> SHV -> CASH");

// 7. R13: Strict CSV validation (underpaid buy $99 on $100, missing instrument, while preserving RFC-4180, signed dividends, DRIP, 8-dec, options/corp warnings)
const r13Underpaid = parseRobinhoodCsv(
  "Activity Date,Instrument,Description,Trans Code,Quantity,Price,Amount\n12/20/2026,VOO,buy,Buy,1,$100.00,($99.00)",
  "2026-12-29"
);
assert.ok(r13Underpaid.errors.length > 0 && r13Underpaid.rows.length === 0, "R13: $99 cash for 1 @ $100 MUST error");

const r13MissingSym = parseRobinhoodCsv(
  "Activity Date,Instrument,Description,Trans Code,Quantity,Price,Amount\n12/20/2026,,mystery buy,Buy,1,$100.00,($100.00)",
  "2026-12-29"
);
assert.ok(r13MissingSym.errors.length > 0 && r13MissingSym.rows.length === 0, "R13: Buy with missing instrument MUST error");

const r13Preserved = parseRobinhoodCsv(
  [
    "Activity Date,Instrument,Description,Trans Code,Quantity,Price,Amount",
    '12/15/2026,VOO,"Multiline\n""quoted"" buy",Buy,0.12345678,$100.00,($12.35)',
    "12/16/2026,VOO,DRIP reinvest,DRIP,0.01000000,$100.00,($1.00)",
    "12/17/2026,VOO,Div reversal,CDIV,0,$0.00,-$1.25",
    "12/18/2026,NVDA,Call option,BTO,1,$2.00,($200.00)",
    "12/19/2026,NVDA,Stock split,SPL,10,$0.00,$0.00",
  ].join("\n"),
  "2026-12-29"
);
assert.equal(r13Preserved.errors.length, 0, `Unexpected errors: ${r13Preserved.errors.join("; ")}`);
assert.equal(r13Preserved.rows.length, 3);
assert.equal(r13Preserved.rows[0].shares, 0.12345678);
assert.equal(r13Preserved.rows[1].action, "buy");
assert.equal(r13Preserved.rows[2].amount, -1.25);
assert.equal(r13Preserved.reviewWarnings.length, 2);
console.log("✅ R13 CSV strict cash/missing-instrument validation + RFC-4180/DRIP/reversal/warning preservation passed");

// 8. IRS Leap-Year Anniversary Check: March 1, 2027 to March 1, 2028 remains short-term!
const mar1Tax = computeTaxTimerDays("2027-03-01", "2028-03-01");
assert.equal(mar1Tax.isLongTerm, false);
assert.equal(mar1Tax.daysRemaining, 1);
assert.equal(mar1Tax.eligibleDate, "2028-03-02");
const mar2Tax = computeTaxTimerDays("2027-03-01", "2028-03-02");
assert.equal(mar2Tax.isLongTerm, true);
assert.equal(mar2Tax.daysRemaining, 0);
console.log("✅ IRS Tax Timer: Mar 1, 2027 -> Mar 1, 2028 short-term; Mar 2, 2028 long-term");

// 9. Raw $90.04 / $80.04 drawdown boundaries + $1/$20/$49 small deposits + $500 1-Sat -> $350/$61/$89
assert.equal(computeSystemicMarketRegime({ spyPrice: 90.04, spyMa200: 85, spyHigh52w: 100 }).regime, "bull");
assert.equal(computeSystemicMarketRegime({ spyPrice: 80.04, spyMa200: 75, spyHigh52w: 100 }).regime, "correction");
assert.equal(computeSystemicMarketRegime({ spyPrice: 79.99, spyMa200: 75, spyHigh52w: 100 }).regime, "systemic_crash");
for (const tiny of [1, 20, 49]) {
  const p = computePersonalizedNextMonthPlan({
    openLots: [],
    recentTransactions: [],
    livePrices: { VOO: 500, QQQM: 200, VXUS: 65, SGOV: 100.3 },
    monthlyBudget: tiny,
    asOfDateStr: "2026-12-29",
  });
  const total = p.coreOrders.reduce((s, o) => s + o.recommendedUsd, 0) + p.recommendedSatUsd + p.lockedCoreReserveUsd;
  assert.equal(total, tiny);
}
const oneSat = selectPersonalizedSatellites({
  top50: [
    {
      symbol: "AMD",
      company_name: "AMD",
      sector: "Semiconductors",
      last_price: 150,
      rsi_14: 50,
      return_1y_pct: 40,
      momentum_12_1_pct: 35,
      quality_momentum_score: 92,
      all_year_score: 92,
      stress_worst_90d_pct: -12,
      above_200ma: true,
      superinvestor_count: 1,
    },
  ],
  count: 2,
  satelliteUsd: 150,
  blockedSymbols: new Set(),
  currentInvestedTotal: 0,
  coreAllocatedUsd: 350,
  monthlyBudget: 500,
  marketRegime: "bull",
  maxSingleStockPct: 15,
});
assert.equal(oneSat.satelliteOrders[0].usd, 61);
assert.equal(oneSat.unallocatedReserveUsd, 89);
console.log("✅ Mandatory examples passed ($500 1-Sat -> $350/$61/$89, $1/$20/$49, raw $90.04/$80.04)");

// 10. 525,000 Core Rounding Scenarios (5 budgets x 50 VOO x 50 QQQM x 42 VXUS = 525,000!)
const coreBudgets = [50, 250, 500, 1000, 2500];
let coreTested = 0;
let coreRoundingFailures = 0;
const corePricesGrid = { VOO: 500, QQQM: 200, VXUS: 65 };
for (const budget of coreBudgets) {
  for (let vIdx = 0; vIdx < 50; vIdx++) {
    const vooVal = vIdx === 0 ? 0 : vIdx * 3 + (vIdx > 10 ? vIdx * 20 : 0);
    for (let qIdx = 0; qIdx < 50; qIdx++) {
      const qqqVal = qIdx === 0 ? 0 : qIdx * 5 + (qIdx > 10 ? qIdx * 15 : 0);
      for (let xIdx = 0; xIdx < 42; xIdx++) {
        const vxVal = xIdx === 0 ? 0 : xIdx * 7 + (xIdx > 10 ? xIdx * 10 : 0);
        coreTested += 1;
        const lots = [];
        if (vooVal > 0) {
          lots.push({ id: "v", user_id: "u", symbol: "VOO", sleeve: "core", shares: vooVal / 500, entry_price: 500, purchase_date: "2026-01-01", target_weight_pct: 50, profit_target_pct: 25, stop_loss_pct: 20, status: "open", notes: null });
        }
        if (qqqVal > 0) {
          lots.push({ id: "q", user_id: "u", symbol: "QQQM", sleeve: "core", shares: qqqVal / 200, entry_price: 200, purchase_date: "2026-01-01", target_weight_pct: 25, profit_target_pct: 25, stop_loss_pct: 20, status: "open", notes: null });
        }
        if (vxVal > 0) {
          lots.push({ id: "x", user_id: "u", symbol: "VXUS", sleeve: "core", shares: vxVal / 65, entry_price: 65, purchase_date: "2026-01-01", target_weight_pct: 25, profit_target_pct: 25, stop_loss_pct: 20, status: "open", notes: null });
        }
        const plan = computePersonalizedNextMonthPlan({
          sqlSummary: lots.map(lot => ({
            lot_id: lot.id, shares: lot.shares, live_price: lot.entry_price,
            market_value: lot.entry_price * lot.shares, cost_basis: lot.entry_price * lot.shares,
          })),
          openLots: lots,
          recentTransactions: [],
          livePrices: corePricesGrid,
          monthlyBudget: budget,
          asOfDateStr: "2026-12-29",
        });
        const coreSum = plan.coreOrders.reduce((s, o) => s + o.recommendedUsd, 0);
        if (coreSum + plan.lockedCoreReserveUsd !== plan.recommendedCoreUsd || coreSum + plan.lockedCoreReserveUsd + plan.recommendedSatUsd !== budget) {
          coreRoundingFailures += 1;
        }
      }
    }
  }
}
assert.equal(coreTested, 525000);
assert.equal(coreRoundingFailures, 0, `Core rounding failures: ${coreRoundingFailures}`);
console.log(`✅ 525,000 Core Rounding Scenarios PASSED (${coreTested} tested, 0 failures)`);

// 11. 1,800 Concentration-Cap Scenarios (5 budgets x 6 core x 5 sat x 4 cand x 3 regimes = 1,800!)
let capTested = 0;
let capFailures = 0;
let capBudgetFailures = 0;
for (const budget of [50, 250, 500, 1000, 2500]) {
  for (const coreVal of [0, 3, 250, 1000, 5000, 15000]) {
    for (const satVal of [0, 50, 200, 800, 3000]) {
      for (const nCand of [0, 1, 2, 4]) {
        for (const marketRegime of ["bull", "correction", "unknown"]) {
          capTested += 1;
          const heldBySymbol = {};
          if (coreVal > 0) {
            heldBySymbol.VOO = { shares: coreVal / 500, marketValue: coreVal, costBasis: coreVal, pnlPct: 0, sleeve: "core" };
          }
          if (satVal > 0) {
            heldBySymbol.SAT1 = { shares: satVal / 100, marketValue: satVal, costBasis: satVal, pnlPct: 0, sleeve: "satellite" };
          }
          const coreBudget = Math.round(budget * 0.7);
          const satBudget = budget - coreBudget;
          const candidates = Array.from({ length: nCand }, (_, idx) => ({
            symbol: `SAT${idx + 1}`,
            company_name: `Sat ${idx + 1}`,
            sector: `Sector ${idx + 1}`,
            last_price: 100,
            rsi_14: 50,
            return_1y_pct: 30,
            momentum_12_1_pct: 25,
            quality_momentum_score: 90 - idx,
            all_year_score: 90 - idx,
            stress_worst_90d_pct: -15,
            above_200ma: true,
            superinvestor_count: 1,
          }));
          const sel = selectPersonalizedSatellites({
            top50: candidates,
            count: 2,
            satelliteUsd: satBudget,
            blockedSymbols: new Set(),
            heldBySymbol,
            currentInvestedTotal: coreVal + satVal,
            coreAllocatedUsd: coreBudget,
            monthlyBudget: budget,
            marketRegime,
            maxSingleStockPct: 15,
          });
          const satAdded = sel.satelliteOrders.reduce((s, p) => s + p.usd, 0);
          if (coreBudget + satAdded + sel.unallocatedReserveUsd !== budget) capBudgetFailures += 1;
          const actualPostEquity = coreVal + satVal + coreBudget + satAdded;
          for (const pick of sel.satelliteOrders) {
            const prevVal = pick.symbol === "SAT1" ? satVal : 0;
            if ((prevVal + pick.usd) / actualPostEquity > 0.15 + 1e-9) {
              capFailures += 1;
            }
          }
        }
      }
    }
  }
}
assert.equal(capTested, 1800);
assert.equal(capBudgetFailures, 0);
assert.equal(capFailures, 0);
console.log(`✅ 1,800 Concentration-Cap Scenarios PASSED (${capTested} tested, 0 budget failures, 0 cap failures)`);

const blankDate = parseRobinhoodCsv([
  "Activity Date,Instrument,Description,Trans Code,Quantity,Price,Amount",
  "12/01/2026,PRICE,broker,Buy,100,10.009,($1000.90)",
  ",PRICE,broker,Sell,100,10.005,$1000.50",
].join("\n"), "2026-12-29");
assert.match(blankDate.errors.join("\n"), /Row 3.*date/i);

// Finding #8 (777d4bc): Malformed instrument symbol A@MD must be rejected (never sanitized to AMD)
const badSymbol = parseRobinhoodCsv([
  "Activity Date,Instrument,Description,Trans Code,Quantity,Price,Amount",
  "12/01/2026,A@MD,broker,Buy,1,100,($100.00)",
].join("\n"), "2026-12-29");
assert.equal(badSymbol.rows.length, 0);
assert.match(badSymbol.errors.join("\n"), /A@MD/);
for (const instrument of ["A..MD","AMD.","A MD","A//MD","-AMD","Aß","BRK/-B","brk/b","BRK.B","BRK-B","amd"]) {
  const parsed = parseRobinhoodCsv([
    "Activity Date,Instrument,Description,Trans Code,Quantity,Price,Amount",
    `12/01/2026,${instrument},broker,Buy,1,100,($100.00)`,
  ].join("\n"), "2026-12-29");
  if (["brk/b","BRK.B","BRK-B","amd"].includes(instrument)) {
    assert.deepEqual(parsed.errors, []);
    assert.equal(parsed.rows[0].symbol, instrument.toUpperCase().replace("/", "-"));
  } else {
    assert.equal(parsed.rows.length, 0);
    assert.ok(parsed.errors.length);
  }
}
const sale = parseRobinhoodCsv(
  "Activity Date,Instrument,Description,Trans Code,Quantity,Price,Amount\n12/02/2026,CENT,broker,Sell,1,10,$10.01",
  "2026-12-29"
);
assert.deepEqual(sale.errors, []);
assert.equal(sale.rows[0].amount, 10.01);
assert.equal(sale.rows[0].fees, 0);

// Finding #4 (777d4bc): Locked SGOV + SHV with severity-9 SPY alert must recommend CASH, never SGOV!
const lockedMacro = computeLiveMacroHedgeSignal(
  [],
  [{ symbol: "SPY", headline: "Severe shock", severity_score: 9, published_at: "2026-12-30T10:00:00Z" }],
  { reserveSymbol: "CASH", blockedSymbols: new Set(["SGOV", "SHV"]) }
);
assert.doesNotMatch(lockedMacro.actionTitle, /Park 30% in SGOV/i);
assert.match(lockedMacro.actionTitle, /CASH/);
for (const reserveSymbol of ["SGOV","SHV","CASH"]) {
  const blockedSymbols = new Set(reserveSymbol === "SGOV" ? [] : reserveSymbol === "SHV" ? ["SGOV"] : ["SGOV","SHV"]);
  const normal = computeLiveMacroHedgeSignal([{symbol:"SGOV",last_price:100}], [], {reserveSymbol, blockedSymbols});
  assert.ok(normal.actionTitle.includes(reserveSymbol));
  assert.ok(normal.actionDetail.includes(reserveSymbol));
  for (const blocked of blockedSymbols) assert.ok(!normal.actionTitle.includes(blocked));
}
console.log("✅ 777d4bc Audit Regressions PASSED (A@MD rejected, locked SGOV/SHV banner -> CASH)");

const { execFileSync } = await import("node:child_process");
const { fileURLToPath } = await import("node:url");
execFileSync(process.execPath, [fileURLToPath(new URL("./verify_order_screens.cjs", import.meta.url))], {stdio:"inherit"});
