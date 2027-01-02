// Exercise server pages and hydrated React callbacks against controlled PostgREST responses.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const web = path.resolve(__dirname, "../apps/web");
const fromWeb = Module.createRequire(path.join(web, "package.json"));
const ts = fromWeb("typescript");
const { JSDOM } = fromWeb("jsdom");
const dom = new JSDOM("<body><main></main></body>", { url: "http://localhost", pretendToBeVisual:true });
Object.assign(global, { self: dom.window, window: dom.window, document: dom.window.document,
  requestAnimationFrame: dom.window.requestAnimationFrame, cancelAnimationFrame: dom.window.cancelAnimationFrame,
  ResizeObserver: class { observe() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle, Node: dom.window.Node,
  Element: dom.window.Element, ShadowRoot: dom.window.ShadowRoot, Document: dom.window.Document,
  DocumentFragment: dom.window.DocumentFragment, HTMLSlotElement: dom.window.HTMLSlotElement,
  NodeFilter: dom.window.NodeFilter, HTMLInputElement: dom.window.HTMLInputElement,
  EventTarget: dom.window.EventTarget, CustomEvent: dom.window.CustomEvent, Event: dom.window.Event,
  HTMLElement: dom.window.HTMLElement, MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true });
// jsdom has no layout engine. Provide a nonzero chart container for Strategy.
dom.window.HTMLElement.prototype.getBoundingClientRect = () => ({x:0,y:0,width:800,height:400,top:0,left:0,right:800,bottom:400});
const React = fromWeb("react");
const { createRoot } = fromWeb("react-dom/client");
const source = path.join(web, "src");
for (const ext of [".ts", ".tsx"]) {
  Module._extensions[ext] = (module, filename) => {
    const compiled = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true }
    });
    module._compile(compiled.outputText, filename);
  };
}
let db, currentPlans = [], realtime;
const original = Module._load;
Module._load = function (id, parent, main) {
  if (id === "lucide-react") return new Proxy({}, {get: () => () => null});
  if (id === "@/lib/supabase/auth") return { requireOwnerProfile: async () => ({profile:{id:"owner",role:"owner"},previewMode:false}), requireAuthenticatedProfile: async () =>
    ({ profile: { id: "owner", role: "owner" }, previewMode: false }) };
  if (id === "@/lib/supabase/server") return { createServerSupabaseClient: async () => db };
  if (id === "@/lib/supabase/client") return { createBrowserSupabaseClient: () => db };
  if (id === "next/navigation") return { ...original.apply(this, arguments), useRouter: () => ({refresh() {}}) };
  if (id.startsWith("@/")) {
    const actual = original.call(this, path.join(source, id.slice(2)), parent, main);
    if (id === "@/lib/robinhood-sync") return {...actual, computePersonalizedNextMonthPlan(params) {
      const result = actual.computePersonalizedNextMonthPlan(params);
      currentPlans.push({params, result});
      return result;
    }};
    return actual;
  }
  return original.apply(this, arguments);
};
const ok = data => ({data, error: null});
const stamp = new Date().toISOString();
const spy = {symbol:"SPY", status:"active", last_price:98, high_52w:100, ma_200:88,
  regular_price_updated_at: new Date(Date.now()-12*86400000).toISOString(), updated_at:stamp};
function fixture() {
  const tables = { shared_tickers: [spy, ...["VOO","QQQM","VXUS"].map(symbol => ({
    symbol, status:"active", last_price:100, regular_price_updated_at:stamp}))]};
    return {
      tables,
      from(name) {
        const result = ok(tables[name] || []);
        const query = new Proxy({}, {get: (_, k) => k === "then" ?
          (resolve => resolve(result)) : () => query});
        return query;
      },
      rpc: async () => ok([]),
      channel(name) {
        return {
          on(_, __, callback) {
            if (!String(name || "").startsWith("pending-satellite-")) realtime = callback;
            return this;
          },
          subscribe() { return this; },
        };
      },
      removeChannel() {},
    };
}
const container = document.querySelector("main");
const findButton = text => [...container.querySelectorAll("button")].find(b => b.textContent.includes(text));
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}
function clientProps(node) {
  if (!React.isValidElement(node)) return;
  if (typeof node.type === "function" && node.type.name.endsWith("Client")) return node.props;
  return React.Children.toArray(node.props.children).map(clientProps).find(Boolean);
}
async function verifyOrderSafety() {
  const amd = {symbol:"AMD", status:"active", last_price:100, regular_price_updated_at:stamp,
    updated_at:stamp, company_name:"AMD", sector:"Tech", quality_momentum_score:90,
    momentum_12_1_pct:25, rsi_14:50, above_200ma:true, return_1y_pct:30, stress_worst_90d_pct:-15};
  const locks = ["VOO","SGOV","SHV"].map(symbol => ({
    symbol, latest_loss_date:symbol === "VOO" ? null : "2026-12-02",
    clear_date:symbol === "VOO" ? "2026-12-03" : "2099-01-01"
  }));
  for (const name of ["portfolio","playbook","strategy"]) {
    const page = fromWeb(path.join(source, "app", name, "page.tsx")).default;
    db = fixture();
    db.tables.shared_tickers[0] = {...spy, regular_price_updated_at:stamp};
    db.tables.shared_tickers.push({...amd, status:"hydrating"});
    db.tables.seasonal_top50_picks = [amd];
    db.tables.news_events = [{symbol:"SPY",severity_score:9,headline:"Test",published_at:stamp}];
    db.rpc = async method => ok(method === "get_active_wash_sale_locks" ? locks : []);
    const props = clientProps(await page());
    assert.equal((props.livePrices ?? props.corePrices).AMD, undefined, name);
    db.tables.shared_tickers.pop();
    db.tables.shared_tickers.push(amd);
    const root = createRoot(container);
    await React.act(async () => root.render(await page()));
    assert.match(container.textContent, /Purchases blocked for VOO/);
    const plan = currentPlans.at(-1).result;
    assert.equal(plan.coreOrders.find(x => x.symbol === "VOO").recommendedUsd, 0);
    assert.equal(plan.reserveSymbol, "CASH");
    if (name === "playbook") {
      assert.match(container.textContent, /Park 30% in CASH/);
      assert.doesNotMatch(container.textContent, /park [^.!]{0,35}in (SGOV|SHV)/i);
    }
    if (name !== "strategy") {
      await React.act(async () => findButton(name === "portfolio" ? "Before You Buy" : "Confirm Actual Fills").click());
      const dialog = document.querySelector('[role="dialog"]');
      assert.ok(dialog);
      if (name === "portfolio") {
        assert.match(dialog.textContent, /Purchase paused/);
        assert.doesNotMatch(dialog.textContent, /Place manually in Robinhood/);
      } else {
        assert.match(dialog.textContent, /QQQM/);
        assert.doesNotMatch(dialog.textContent, /\b(VOO|SGOV|SHV|CASH)\b/);
      }
      await React.act(async () => [...dialog.querySelectorAll("button")].find(b => b.textContent === "Close").click());
    }
    function verifyCandidate(eligible) {
      if (name === "portfolio") {
        const label = [...container.querySelectorAll("div")].find(el => el.textContent === "Allocate to Satellite");
        assert.equal(label.nextElementSibling.textContent, eligible ? "$61.00" : "$0.00");
      } else {
        const links = container.querySelectorAll('a[href="/ticker/AMD"]');
        assert.equal(links.length > 0, eligible, name + " AMD order eligibility");
      }
    }
    verifyCandidate(true);
    for (const patch of [{status:"archived",last_price:null}, {status:"hydrating"},
                         {last_price:null}, {regular_price_updated_at:spy.regular_price_updated_at}]) {
      await React.act(async () => realtime({new:{...amd, ...patch}}));
      verifyCandidate(false);
      await React.act(async () => realtime({new:amd}));
      verifyCandidate(true);
    }
    await React.act(async () => root.unmount());
  }
  console.log("Rendered Portfolio, Playbook and Strategy evidence, reserve and Realtime checks passed.");
}

async function verifyLeaderboard() {
  const {SandboxClient} = fromWeb(path.join(source, "components/sandbox-client.tsx"));
  db = fixture();
  const root = createRoot(container);
  const trades = ["owner","friend"].map(id => ({id,user_id:id,symbol:"QQQ",status:"open",
    entry_price:100,stake_amount:100,spy_entry_price:500,profit_target_pct:20,stop_loss_pct:8,
    created_at:stamp,opened_at:stamp,profiles:{display_name:id}}));
  await React.act(async () => root.render(React.createElement(SandboxClient, {
    profile:{id:"owner"}, initialTrades:trades,initialPrices:{QQQ:110},spyLivePrice:null,
    qqqLivePrice:110,spyReturn1yPct:null,qqqReturn1yPct:null,previewMode:false
  })));
  function check(expected) {
    const rows = [...container.querySelectorAll("table")].at(-1).querySelectorAll("tbody tr");
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.match(row.cells[3].textContent, /\+10\.00%/);
      assert.deepEqual([row.cells[4].textContent,row.cells[5].textContent],expected);
    }
  }
  check(["N/A","N/A"]);
  await React.act(async () => realtime({new:{symbol:"SPY",status:"active",last_price:500}}));
  check(["0.00%","+10.00%"]);
  await React.act(async () => realtime({new:{symbol:"SPY",status:"archived",last_price:null}}));
  check(["N/A","N/A"]);
  await React.act(async () => root.unmount());
  console.log("Rendered two-investor leaderboard missing, flat and removed SPY passed.");
}

async function verifyPendingSatellitePanel() {
  db = fixture();
  db.tables.shared_tickers[0] = {...spy, regular_price_updated_at:stamp};
  let updateMonitor;
  const writes = [];
  const opportunity = {
    symbol:"SATUI", generation:1, last_price:125, regular_price_updated_at:stamp,
    expires_at:new Date(Date.now()+60_000).toISOString(), maximum_amount:50,
    estimated_shares:0.4, remaining_pending:50, projected_exposure:12.5,
  };
  let review = {
    cycle_id:"january", original_allocation:150, previous_unused:0, confirmed_purchases:50, applied_purchases:50,
    pending:100, scheduled_reserve:1500, dip_reserve:125, optional_reserve_recorded:true, cash_available:100, cash_verified_at:stamp,
    parked:0, locations:{}, reserve_fallback:"SGOV", core_commitment:0, flagged_purchases:0, status:"eligible",
    last_success_at:stamp, opportunities:[opportunity],
    cycles:[{id:"january", cycle_month:"2027-01-01", confirmed_contribution:500, original_allocation:150, spent:50, adjusted:0}],
  };
  db.rpc = async (method, params) => {
    if (method === "get_pending_satellite_review") return ok(review);
    if (method === "review_satellite_order") {
      writes.push([method, params]);
      return ok({...opportunity, ticket_id:"ticket"});
    }
    return ok([]);
  };
  db.channel = () => ({
    on(_, config, cb) { if (config.table === "satellite_monitor_runs") updateMonitor = cb; return this; },
    subscribe() { return this; },
  });
  const page = fromWeb(path.join(source, "app", "playbook", "page.tsx")).default;
  const root = createRoot(container);
  await React.act(async () => root.render(await page()));
  assert.match(container.textContent, /Pending Satellite Budget/);
  assert.match(container.textContent, /Remaining pending budget\$100\.00/);
  assert.match(container.textContent, /Stock exposure after purchase 12\.5%/);
  // F6 regressions: when optional reserve & active cycle are recorded and core_commitment === 0,
  // Quick View hides the duplicate $1,625 Optional One-Time Cash Park box, avoids "Top 0 Concentrated Picks",
  // and does not pre-fill duplicate Core ETF orders in "Confirm Actual Fills".
  assert.doesNotMatch(container.textContent, /Optional One-Time Cash Park/);
  assert.match(container.textContent, /Managed in Pending Budget/);
  assert.doesNotMatch(container.textContent, /Top 0 Concentrated Picks/);
  await React.act(async () => findButton("Confirm Actual Fills").click());
  const fillDialog = document.querySelector('[role="dialog"]');
  assert.ok(fillDialog);
  assert.doesNotMatch(fillDialog.textContent, /\b(VOO|QQQM|VXUS)\b/);
  await React.act(async () => [...fillDialog.querySelectorAll("button")].find(b => b.textContent === "Close").click());
  review = {...review, core_commitment:50};
  await React.act(async () => updateMonitor());
  await React.act(async () => findButton("Confirm Actual Fills").click());
  const partialCoreDialog = document.querySelector('[role="dialog"]');
  assert.match(partialCoreDialog.textContent, /VOO/);
  const shareInputs = partialCoreDialog.querySelectorAll('input[step="0.00000001"]');
  assert.ok(shareInputs.length > 0);
  assert.ok([...shareInputs].every(input => input.value === ""));
  await React.act(async () => [...partialCoreDialog.querySelectorAll("button")]
    .find(button => button.textContent === "Close").click());
  assert.equal(writes.length, 0);
  await React.act(async () => findButton("View history").click());
  assert.match(container.textContent, /2027-01 · \$500\.00 contribution/);
  await React.act(async () => findButton("Review order").click());
  assert.equal(writes[0][0], "review_satellite_order");
  assert.match(container.textContent, /Manual order ticket for SATUI/);
  review = {...review, scheduled_reserve:0, dip_reserve:0, optional_reserve_recorded:true, scheduled_shortfall:15, reserve_loss:315, status:"funding_reconciliation", opportunities:[]};
  await React.act(async () => updateMonitor());
  assert.doesNotMatch(container.textContent, /Optional One-Time Cash Park/);
  assert.match(container.textContent, /Scheduled funding shortfall \$15\.00/);
  review = {...review, status:"market_restricted", opportunities:[]};
  await React.act(async () => updateMonitor());
  assert.doesNotMatch(container.textContent, /Manual order ticket for SATUI/);
  assert.match(container.textContent, /Market conditions or an urgent risk/);
  await React.act(async () => root.unmount());
  console.log("Rendered pending budget, history, staged order revalidation, and expired opportunity passed.");
}

async function main() {
  await verifyOrderSafety();
  await verifyPendingSatellitePanel();
  await verifyLeaderboard();
  for (const name of ["portfolio","playbook","strategy"]) {
    const page = fromWeb(path.join(source, "app", name, "page.tsx")).default;
    db = fixture();
    let props = clientProps(await page());
    assert.equal(props.spyQuoteStale, true, name);
    assert.equal((props.livePrices ?? props.corePrices).SPY, undefined);
    db.tables.shared_tickers[0] = {...spy, regular_price_updated_at:stamp};
    db.tables.shared_tickers[1].last_price = null;
    db.rpc = async () => ({data:null, error:{message:"RPC unavailable"}});
    props = clientProps(await page());
    assert.equal(props.spyQuoteStale, false);
    assert.equal((props.livePrices ?? props.corePrices).VOO, undefined);
    assert.match(props.ledgerLoadError, /RPC unavailable/);
  }

  const page = fromWeb(path.join(source, "app/portfolio/page.tsx")).default;
  for (const order of ["quote-first","ledger-first","reload-error"]) {
    db = fixture();
    const root = createRoot(container);
    await React.act(async () => root.render(await page()));
    const wash = deferred(), quote = deferred();
    let summaries = 0;
    db.rpc = async name => {
      if (name === "import_robinhood_csv") return ok({buys_added:1});
      if (name === "get_active_wash_sale_locks") return wash.promise;
      if (name === "get_owner_portfolio_summary") return ++summaries === 1 ? ok([]) : quote.promise;
      throw Error(name);
    };
    const input = container.querySelector("input[type=file]");
    Object.defineProperty(input, "files", {value:[{name:"test.csv", text:async () =>
      "Activity Date,Instrument,Description,Trans Code,Quantity,Price,Amount\n12/01/2026,PRICE,broker,Buy,100,10.009,($1000.90)"}]});
    await React.act(async () => input.dispatchEvent(new dom.window.Event("change",{bubbles:true})));
    await React.act(async () => findButton("Commit").click());
    assert.match(container.textContent, /Atomically synced/);
    assert.equal(findButton("Retry Refresh").disabled, true);
    await React.act(async () => realtime({new:{...spy, regular_price_updated_at:stamp}}));
    const resolveLocks = () => wash.resolve(order === "reload-error" ?
      {data:null,error:{message:"lock read failed"}} :
      ok([{symbol:"VOO",clear_date:"2099-01-02",sold_date:"2026-12-02"}]));
    const finish = order === "quote-first" ? [() => quote.resolve(ok([])), resolveLocks] :
      [resolveLocks, () => quote.resolve(ok([]))];
    for (const resolve of finish) await React.act(async () => resolve());
    if (order === "reload-error") {
      assert.equal(findButton("Retry Refresh").disabled, false);
      assert.match(container.textContent, /lock read failed/);
      assert.match(container.textContent, /Atomically synced/);
    } else {
      assert.equal(findButton("Retry Refresh"), undefined);
      assert.equal(currentPlans.at(-1).params.sqlWashSaleLocks[0].symbol, "VOO");
    }
    await React.act(async () => root.unmount());
  }
  console.log("Three server pages, missing quotes, RPC failure and three import/quote callback schedules passed.");
}
main().catch(error => { console.error(error); process.exitCode = 1; });
