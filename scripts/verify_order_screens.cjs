// Exercise server pages and hydrated React callbacks against controlled PostgREST responses.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const web = path.resolve(__dirname, "../apps/web");
const fromWeb = Module.createRequire(path.join(web, "package.json"));
const ts = fromWeb("typescript");
const { JSDOM } = fromWeb("jsdom");
const dom = new JSDOM("<body><main></main></body>", { url: "http://localhost" });
Object.assign(global, { window: dom.window, document: dom.window.document,
  HTMLElement: dom.window.HTMLElement, MutationObserver: dom.window.MutationObserver,
  IS_REACT_ACT_ENVIRONMENT: true });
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
    channel() { return { on(_, __, callback) { realtime = callback; return this; }, subscribe() { return this; } }; },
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
async function main() {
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
