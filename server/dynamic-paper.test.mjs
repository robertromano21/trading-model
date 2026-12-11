import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { deflateRawSync } from "node:zlib";
import { createDynamicPaper } from "./dynamic-paper.js";
import { equityWindow, exchangeSymbols, liveQuote, marketCadence } from "./dynamic-paper-market.js";
import { createPaperModels } from "./paper-models.js";
import { approvedPolicies, discoveryWatch, paperEngineVersion } from "./dynamic-paper-policy.js";
import { createDynamicFeed } from "./dynamic-paper-market.js";
import { completedLearning, learnMarket, learningSchema, learningScore } from "./dynamic-paper-learning.js";
import { forecastHorizons,horizonSchema,matureHorizons } from "./dynamic-paper-horizons.js";

const epoch = Date.parse("2026-11-30T14:30:00Z");
const minute = 60_000;
test("historical references are frozen before multi-session predictions acquire a future opening and closing mark", () => {
  const dir=fixture(), prices=new DatabaseSync(join(dir,"prices.sqlite3")), db=new DatabaseSync(":memory:");
  try {
    prices.exec("CREATE TABLE daily_prices(ticker TEXT,date TEXT,open REAL,close REAL,PRIMARY KEY(ticker,date))");
    const add=prices.prepare("INSERT INTO daily_prices VALUES(?,?,?,?)");
    for (const ticker of ["SPY","QQQ"]) for (const date of ["2026-12-01","2026-12-02","2026-12-03","2026-12-04","2026-12-07"])
      add.run(ticker,date,100,102);
    db.exec(horizonSchema);
    const at=Date.parse("2026-11-30T15:00:00Z"), key="listed:QQQ";
    const market={regime:"rising",priorTrend:"up",quotes:new Map([[key,{assetType:"EQUITY",bid:100,ask:100,askSize:10,bidSize:10}]]),
      candidates:[{ticker:key,n:5,method:"Trend",edge:.001}]};
    forecastHorizons(db,"v","2026-11-30",at,"regular",market,{batch:"original",groups:{"1/buy/up":{allDateMean:.003}}});
    assert.equal(db.prepare("SELECT count(*) n FROM dynamic_horizon_forecasts").get().n,5);
    assert.equal(matureHorizons(db,dir,"2026-12-01",at+86400000),0);
    assert.equal(matureHorizons(db,dir,"2026-12-02",at+2*86400000),1);
    const first=db.prepare("SELECT * FROM dynamic_horizon_forecasts WHERE horizon=1").get();
    assert.equal(first.reference,.003); assert.equal(first.entry_day,"2026-12-01"); assert.equal(first.outcome_day,first.entry_day);
    assert.ok(first.net>0 && first.net<.02);
    assert.equal(matureHorizons(db,dir,"2026-12-08",at+8*86400000),1);
    assert.equal(db.prepare("SELECT outcome_day FROM dynamic_horizon_forecasts WHERE horizon=5").get().outcome_day,"2026-12-07");
  } finally { prices.close(); db.close(); }
});
test("shadow calibration locks its prediction, waits for a future executable quote and a mature outcome", () => {
  const db=new DatabaseSync(":memory:");
  db.exec(learningSchema);
  try {
    const candidate={ticker:"listed:QQQ",edge:.004,method:"Trend",n:5,action:"buy"};
    const context="regular/rising/buy/Trend/5", observations=new Map([[context,{days:40,net:-.01}]]);
    function tick(offset,price) {
      const at=epoch+offset*minute;
      const quote={at,bid:price-.01,ask:price+.01,bidSize:100,askSize:100,assetType:"EQUITY"};
      learnMarket(db,"v","2026-11-30",at,"regular","rising",{quotes:new Map([[candidate.ticker,quote]]),candidates:[candidate]},observations);
    }
    tick(0,100);
    tick(0,200);
    assert.equal(db.prepare("SELECT entry FROM dynamic_forecasts").get().entry,null);
    assert.ok(db.prepare("SELECT scale FROM dynamic_shadow_scales").get().scale<1);
    tick(1,101);
    tick(30,110);
    assert.equal(db.prepare("SELECT net FROM dynamic_forecasts").get().net,null);
    tick(31,99);
    assert.ok(db.prepare("SELECT net FROM dynamic_forecasts").get().net<0);
    assert.equal(completedLearning(db,"v","2026-11-30").size,0);
    assert.equal(completedLearning(db,"v","2026-12-01").get(context).days,1);
    assert.equal(learningScore(candidate,"regular","rising",observations),candidate);
  } finally { db.close(); }
});
const session = (date = "2026-11-30", open = epoch) => ({ date, open, close: open + 390 * minute });
const opportunity = (ticker, edge) => ({ ticker, edge, n: 5, method: "Trend", samples: 16, support: 0, sourceModel: null });
const price = (at, mid = 100) => ({ at, mid, bid: mid - .01, ask: mid + .01, bidSize:10000,askSize:10000,assetType: "EQUITY" });
const fixture = () => mkdtempSync(join(tmpdir(), "dynamic-paper-"));

test("crypto rotation hands off reconciled cash, retains old fills, and leaves open shorts with their original rules", async () => {
  const dataDir = fixture();
  const dir = join(dataDir, "Research", "crypto", "paper");
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "crypto_intraday.sqlite3"));
  db.exec("CREATE TABLE accounts(id INTEGER PRIMARY KEY,state TEXT); CREATE TABLE decisions(account INTEGER,candle INTEGER,payload TEXT)");
  const stamp = "2026-11-30T21:00:00Z";
  const flat = { id: 224, symbol: "BTC", strategy: "Original momentum", qty: 0, cash: 10018, equity: 10018,
    profitCash: 18, totalReturn: .0018, decision: { at: stamp } };
  const short = { ...flat, id: 259, qty: 1, symbol: "ETH", positionSide: "short" };
  const mismatched = { ...flat, id: 225 };
  for (const account of [flat, short, mismatched]) db.prepare("INSERT INTO accounts VALUES(?,?)").run(account.id, JSON.stringify(account));
  const decision = db.prepare("INSERT INTO decisions VALUES(?,?,?)");
  decision.run(224, 1, JSON.stringify({ at: "2026-11-30T20:45:00Z", equity: 9999,
    fill: { at: "2026-11-30T20:45:00Z", qty: 1, fee: 1, price: 100, side: "BUY" } }));
  decision.run(224, 2, JSON.stringify({ at: stamp, equity: 10018, fill: { at: stamp, qty: 1, fee: 1, price: 120, side: "SELL" } }));
  writeFileSync(join(dir, "crypto_intraday_status.json"), JSON.stringify({ accounts: [flat, short, mismatched], initialEquity: 10000 }));
  let clock = Date.parse("2026-12-01T04:00:00Z"), candidates = [];
  const options = { dataDir, now: () => clock, cryptoEnabled: () => true, loadSession: async () => null,
    loadMarket: async () => ({ at: clock, candidates, quotes: new Map([
      ["ETH", { ...price(clock), assetType: "CRYPTO" }], ["SPY", price(clock)]]) }) };
  const paper = createDynamicPaper(options);
  await paper.tick();
  assert.equal(paper.status().accounts, 0);
  assert.equal(paper.cryptoStatus().total, 3);
  assert.equal(paper.cryptoModel(224).equity, 10018);
  assert.equal(paper.cryptoModel(259), null);
  assert.equal(paper.cryptoModel(225), null);
  assert.deepEqual(db.prepare("SELECT id FROM rotation_handoffs").all().map(({ id }) => id), [224]);
  db.close();

  clock += 30_000;
  candidates = [opportunity("SPY", .05), opportunity("ETH", .03)];
  const restarted = createDynamicPaper(options);
  await restarted.tick();
  const models = createPaperModels(dataDir, { cryptoSummaries: restarted.cryptoSummaries, cryptoModel: restarted.cryptoModel });
  const model = models.model("intraday", 224);
  assert.equal(model.rotating, true);
  assert.match(model.backtestLabel, /prior rules$/);
  assert.equal(model.accounting.fillCount, 3);
  assert.deepEqual(model.trades.map(({ ticker }) => ticker), ["ETH", "BTC", "BTC"]);
  assert.equal(model.positions[0].ticker, "ETH");
  assert.equal(models.series(model, "trades").rows.length, 3);
  assert.ok(Math.abs(model.accounting.recordedExecutionCosts - (2 + model.trades[0].fee)) < 1e-9);
  assert.equal(restarted.cryptoStatus().fills, 1);
});

test("cohorts fund once per live session, with 100 initially and 50 on the next session", async () => {
  const dataDir = fixture();
  let clock = epoch - minute, current = session(), markets = 0;
  const loadMarket = async () => {
    markets++;
    return { at: clock, quotes: new Map(), candidates: [] };
  };
  const options = { dataDir, now: () => clock, loadSession: async () => current, loadMarket, activeLimit: 150 };
  const paper = createDynamicPaper(options);
  await paper.tick();
  assert.equal(markets, 0);
  paper.configure(true);
  await paper.tick();
  assert.equal(paper.status().accounts, 0);
  clock += 2 * minute;
  await Promise.all([paper.tick(), paper.tick()]);
  assert.equal(markets, 1);
  assert.equal(paper.status().accounts, 100);
  assert.equal(paper.status().lastCohort.accounts, 100);
  const restarted = createDynamicPaper(options);
  await restarted.tick();
  assert.equal(restarted.status().accounts, 100);
  assert.equal(restarted.model(100).equity, 10000);
  current = null;
  clock += 24 * 60 * minute;
  await restarted.tick();
  assert.equal(restarted.status().accounts, 100);
  current = session("2026-12-02", epoch + 2 * 24 * 60 * minute);
  clock += 24 * 60 * minute;
  await restarted.tick();
  assert.equal(restarted.status().accounts, 150);
  assert.equal(restarted.status().lastCohort.accounts, 50);
  assert.equal(restarted.model(101).trades.length, 0);
  const tomorrow = epoch + 3 * 24 * 60 * minute;
  current = session("2026-12-03", tomorrow);
  clock = tomorrow + minute;
  await restarted.tick();
  assert.equal(restarted.status().accounts, 200);
  assert.equal(restarted.status().activeAccounts, 150);
  assert.equal(restarted.model(1).archived, true);
  assert.equal(restarted.model(51).archived, false);
});

test("fresh opportunities rotate after the hold threshold and fills reconcile equity", async () => {
  const dataDir = fixture();
  let clock = epoch + minute, candidates = [];
  const paper = createDynamicPaper({ dataDir, now: () => clock, loadSession: async () => session(),
    loadMarket: async () => ({ at: clock, candidates, quotes: new Map([["SPY", price(clock)], ["GLD", price(clock, 180)]]) }) });
  paper.configure(true);
  await paper.tick();
  const chosen = paper.summaries().find((row) => paper.model(row.id).settings.positions === 1).id;
  clock += 30_000;
  candidates = [opportunity("SPY", .005)];
  await paper.tick();
  assert.equal(paper.model(chosen).positions[0].ticker, "SPY");
  clock += 22 * minute;
  candidates = [opportunity("SPY", .003), opportunity("GLD", .018)];
  await paper.tick();
  const switched = paper.model(chosen);
  assert.deepEqual(switched.positions.map((p) => p.ticker), ["GLD"]);
  assert.match(switched.trades[1].reason, /Rotated into GLD/);
  assert.equal(switched.trades[0].samples, 16);
  const bookCash = 10000 - switched.trades.reduce((sum, row) => sum + row.shares * row.fill_price + row.execution_cost, 0);
  assert.ok(Math.abs(bookCash - switched.cash) < 1e-8);
  assert.ok(Math.abs(bookCash + switched.positions[0].marketValue - switched.equity) < 1e-8);
  await paper.tick();
  assert.equal(paper.model(chosen).trades.length, 3);

  paper.configure(false);
  clock = session().close + 236 * minute;
  await paper.tick();
  clock+=minute;
  await paper.tick();
  assert.deepEqual(paper.model(chosen).positions, []);
  assert.equal(paper.model(chosen).trades[0].reason, "Extended session close");
  clock = Date.parse("2026-12-01T05:00:30Z");
  await paper.tick();
  assert.equal(paper.model(chosen).dailyDate, "2026-11-30");
});

test("stale or delayed execution quotes are rejected and Schwab symbols fit in one quote batch", () => {
  const now = epoch + 300_000;
  const quote = { bid: 99.95, ask: 100.05, last: 100, tradeTime: now - 10_000 };
  assert.equal(liveQuote(quote, "EQUITY", now, session()).mid, 100);
  assert.equal(liveQuote({ ...quote, delayed: true }, "EQUITY", now, session()), null);
  assert.equal(liveQuote({ ...quote, quoteTime: "invalid" }, "EQUITY", now, session()), null);
  assert.equal(liveQuote({ ...quote, tradeTime: now - 180_000 }, "EQUITY", now, session()), null);
  assert.equal(liveQuote({ ...quote, tradeTime: now + 10_000 }, "EQUITY", now, session()), null);
  assert.ok(exchangeSymbols.length <= 40);
});

test("a session close cannot finalize an unpriced holding", async () => {
  const dataDir = fixture();
  const today = session();
  let clock = epoch + minute, quotes = true;
  const paper = createDynamicPaper({ dataDir, loadSession: async () => today, now: () => clock,
    loadMarket: async () => ({ at: clock, quotes: new Map(quotes ? [["SPY", price(clock)]] : []), candidates: [opportunity("SPY", .01)] }) });
  paper.configure(true);
  await paper.tick();
  assert.equal(paper.model(1).positions.length, 1);
  quotes = false;
  clock = Date.parse("2026-12-01T05:00:30Z");
  await paper.tick();
  assert.equal(paper.model(1).dailyDate, undefined);
  assert.equal(paper.model(1).positions.length, 1);
  const db = new DatabaseSync(join(dataDir, "Research", "dynamic-paper.sqlite3"), { readOnly: true });
  try { assert.equal(db.prepare("SELECT final FROM daily WHERE account=1").get().final, 0); }
  finally { db.close(); }
});

test("premarket equities, after-hours equities, and overnight crypto share the same ledger", async () => {
  const dataDir = fixture();
  const today = session();
  let clock = today.open - 140 * minute, candidates = [opportunity("SPY", .01)];
  const paper = createDynamicPaper({ dataDir, loadSession: async () => today, now: () => clock,
    loadMarket: async () => ({ at: clock, candidates, quotes: new Map([
      ["SPY", price(clock)], ["GLD", price(clock, 180)], ["BTC", { ...price(clock, 70000), assetType: "CRYPTO" }],
    ]) }) });
  paper.configure(true);
  await paper.tick();
  assert.equal(paper.status().activeAccounts, 100);
  assert.match(paper.status().market, /pre-market/);
  assert.equal(paper.model(1).trades.length,0);
  clock+=minute;
  await paper.tick();
  assert.equal(paper.model(1).trades[0].ticker, "SPY");
  clock = today.close + 10 * minute;
  candidates = [opportunity("GLD", .015)];
  await paper.tick();
  assert.match(paper.status().market, /after-hours/);
  clock+=minute;
  await paper.tick();
  assert.equal(paper.model(1).positions[0].ticker, "GLD");
  clock = today.close + 237 * minute;
  await paper.tick();
  clock+=minute;
  await paper.tick();
  assert.deepEqual(paper.model(1).positions, []);
  clock = Date.parse("2026-12-01T04:59:30Z");
  candidates = [opportunity("BTC", .03), opportunity("SPY", .08)];
  await paper.tick();
  const beforeMidnight = paper.model(1);
  assert.deepEqual(beforeMidnight.positions.map((p) => p.ticker), ["BTC"]);
  assert.equal(paper.status().market, "Spot crypto only");
  clock += minute;
  await paper.tick();
  const next = paper.model(1);
  assert.equal(next.dailyDate, "2026-11-30");
  assert.equal(next.intradayDate, "2026-12-01");
  assert.equal(next.positions[0].ticker, "BTC");
  assert.equal(next.trades.length, beforeMidnight.trades.length);
  assert.equal(paper.status().activeAccounts, 100);
});

test("a premarket buy misses a rising ask and a later limit fill is bounded by price and displayed size", async () => {
  const dataDir=fixture(), today=session();
  let clock=today.open-90*minute,mark=100;
  const paper=createDynamicPaper({dataDir,loadSession:async()=>today,now:()=>clock,loadMarket:async()=>({
    at:clock,candidates:[opportunity("SPY",.015)],quotes:new Map([["SPY",{...price(clock,mark),bidSize:3,askSize:2}]])
  })});
  paper.configure(true);
  await paper.tick();
  clock+=minute; mark=102;
  await paper.tick();
  assert.equal(paper.model(1).trades.length,0);
  clock+=minute; mark=101;
  await paper.tick();
  const fill=paper.model(1).trades[0];
  assert.equal(fill.order_type,"limit"); assert.equal(fill.shares,2);
  assert.ok(fill.fill_price<=fill.limit_price); assert.ok(fill.placed<fill.quote_at);
});

test("extended quote time, five-minute transitions, and early closes constrain equity eligibility", () => {
  const early = { ...session(), close: epoch + 210 * minute };
  const after = early.close + 10 * minute;
  const q = { bid: 99.98, ask: 100.02, quoteTime: after, tradeTime: after };
  assert.equal(equityWindow(early, early.close + minute), null);
  assert.equal(equityWindow(early, early.open - minute), null);
  assert.equal(equityWindow(early, early.close + 240 * minute), null);
  assert.ok(liveQuote(q, "EQUITY", after, early));
  assert.equal(liveQuote({ ...q, quoteTime: early.close }, "EQUITY", after, early), null);
  assert.equal(liveQuote({ ...q, bidTime: early.close, askTime: after }, "EQUITY", after, early), null);
  assert.equal(liveQuote({ ...q, quoteTime: null }, "EQUITY", after, early), null);
  assert.ok(liveQuote(q, "CRYPTO", after, null));
});

test("opt-in policy waits for a later quote, respects depth, and resumes its ledger after rollback", async () => {
  const validation = { engineSha256:paperEngineVersion, replaySha256:"a".repeat(64), inputSha256:"b".repeat(64),
    executionParity:true, independentWindows:30, lowerNetLift:.001, doubleCostLift:.002,
    frozenOn:"2026-01-01",holdoutStart:"2026-02-02",holdoutEnd:"2026-10-30" };
  const candidate = { kind:"dynamic-rank-v2",seed:1,confirmation:false,horizon:5,validation,
    universe:[{key:"listed:ABC",sessions:["regular"]},{key:"spot:ABC",sessions:["spot"]}] };
  const policies=approvedPolicies({version:1,policies:[candidate]});
  assert.throws(()=>approvedPolicies({version:1,policies:[{...candidate, validation:{...validation,executionParity:false}}]}));
  const dataDir=fixture();
  let clock=epoch+minute, quoteClock=clock, priceLevel=100, active=true;
  const source={...opportunity("listed:ABC",.02),spread:.0002,support:999};
  const options={dataDir,policies,now:()=>clock,loadSession:async()=>session(),loadMarket:async()=>({
    at:clock,quotes:new Map(),candidates:[],policyMarket:{at:clock,quotes:new Map([
      ["listed:ABC",{...price(quoteClock,priceLevel),bidSize:1,askSize:2}],
      ["spot:ABC",{...price(quoteClock),assetType:"CRYPTO",bidSize:1,askSize:2}]]),candidates:active?[source]:[]}})};
  const paper=createDynamicPaper(options);
  paper.configure(true);
  await paper.tick();
  assert.equal(paper.model(1).trades.length,0);
  assert.equal(paper.model(2).settings.version,1);
  clock+=30000;
  await paper.tick();
  assert.equal(paper.model(1).trades.length,0);
  clock+=30000;
  quoteClock=clock;
  const restarted=createDynamicPaper(options);
  await restarted.tick();
  assert.equal(restarted.model(1).positions[0].shares,2);
  assert.equal(restarted.model(2).positions[0].shares,2);
  assert.equal(restarted.model(2).settings.version,1);
  assert.equal(restarted.model(1).settings.policy.revision,policies[0].revision);
  // Disable activation. Only this book's standing exits may still consume its quotes.
  // Keeping another horizon active must not authorize entries on the retired revision.
  const replacement=approvedPolicies({version:1,policies:[{...candidate,seed:2,horizon:21}]});
  const rolledBack=createDynamicPaper({...options,policies:replacement});
  priceLevel=80;
  active=false;
  clock+=30000; quoteClock=clock;
  await rolledBack.tick();
  assert.equal(rolledBack.model(1).positions[0].shares,1);
  clock+=30000;
  await rolledBack.tick();
  assert.equal(rolledBack.model(1).positions[0].shares,1);
  clock+=30000; quoteClock=clock;
  await rolledBack.tick();
  assert.equal(rolledBack.model(1).positions.length,0);
  assert.equal(rolledBack.model(1).trades.length,3);
  assert.ok(rolledBack.model(1).cash<10000);
  const db=new DatabaseSync(join(dataDir,"Research","dynamic-paper.sqlite3"),{readOnly:true});
  assert.equal(db.prepare("select count(*) n from market_evidence").get().n,6);
  db.close();
});

test("automatic discovery samples dated active instruments and excludes future observations", () => {
  const dir=fixture();
  const db=new DatabaseSync(join(dir,"prices.sqlite3"));
  db.exec("CREATE TABLE daily_prices(ticker,date,close,volume)");
  const insert=db.prepare("INSERT INTO daily_prices VALUES(?,?,20,100)");
  for (const ticker of ["A","B","C","D","E","F","G","H","I","J"]) insert.run(ticker,"2026-11-27");
  insert.run("FUTURE","2026-11-30");
  db.close();
  const watch=discoveryWatch(undefined,()=>{},dir);
  const batch=watch(epoch);
  assert.equal(batch.length,8);
  assert.equal(batch.includes("listed:FUTURE"),false);
  assert.notDeepEqual(batch,watch(epoch+300000));
  assert.deepEqual(watch(epoch+12*86400000),[]);
});

test("discovery keeps a listed ticker separate from a coin and rejects stale features and untyped stock quotes", async () => {
  const dataDir=fixture(), day="2026-11-30";
  mkdirSync(join(dataDir,"Research","crypto","spot"),{recursive:true});
  const db=new DatabaseSync(join(dataDir,"prices.sqlite3"));
  db.exec("create table daily_prices(ticker text,date text,close real)");
  const insert=db.prepare("insert into daily_prices values (?,?,?)");
  const bars=[];
  for(let i=0;i<95;i++){
    const d=new Date(Date.parse("2026-11-29T00:00:00Z")-(94-i)*86400000).toISOString().slice(0,10);
    insert.run("ABC",d,100+i);
    bars.push([d,20,25,19,20+i,100].join(","));
  }
  db.close();
  writeFileSync(join(dataDir,"Research","crypto","spot","ABC.csv"),"date,open,high,low,close,volume\n"+bars.join("\n"));
  const at=epoch+minute;
  const stock={bid:199.99,ask:200.01,bidTime:at,askTime:at,askSize:10,bidSize:20,realtime:true,assetType:"EQUITY"};
  const feed=createDynamicFeed({dataDir,now:()=>at,confirmation:false,stockQuotes:async()=>({quotes:{ABC:stock}}),
    cryptoQuote:async()=>null, cryptoBook:async()=>({bid:119.99,ask:120.01,tradeTime:at,askSize:2,bidSize:2})});
  const load=previous=>feed({...session(day),previous},["listed:ABC","spot:ABC"]);
  const both=await load("2026-11-29");
  assert.equal(both.quotes.has("ABC"),false);
  assert.deepEqual([...both.policyMarket.quotes.keys()].sort(),["listed:ABC","spot:ABC"]);
  assert.ok(both.policyMarket.candidates.some(c=>c.ticker==="listed:ABC"));
  assert.ok(!(await load("2026-11-27")).policyMarket.candidates.some(c=>c.ticker==="listed:ABC"));
  stock.assetType="INDEX";
  assert.ok(!(await load("2026-11-29")).policyMarket.quotes.has("listed:ABC"));
});

test("held stocks use a recorded near-close quote until the completed bar arrives on the next scan", async () => {
  const dataDir = fixture();
  const research = join(dataDir, "Research");
  mkdirSync(research, { recursive: true });
  const prices = new DatabaseSync(join(dataDir, "prices.sqlite3"));
  const paper = new DatabaseSync(join(research, "dynamic-paper.sqlite3"));
  try {
    prices.exec("CREATE TABLE daily_prices(ticker,date,close,PRIMARY KEY(ticker,date))");
    const add = prices.prepare("INSERT INTO daily_prices VALUES(?,?,?)");
    for (let i = 0; i < 95; i++) {
      const day = new Date(Date.parse("2026-11-25") - (94 - i) * 86400000).toISOString().slice(0, 10);
      for (const symbol of ["SPY", "QQQ"]) add.run(symbol, day, 100 + i);
    }
    paper.exec("CREATE TABLE market_evidence(bucket INTEGER PRIMARY KEY,at,payload)");
    const evidence = paper.prepare("INSERT INTO market_evidence VALUES (?,?,?)");
    const previousClose = Date.parse("2026-11-27T18:00:00Z");
    const save = (at, quoteAt, symbol, mid) => {
      const payload = { at, quotes: [[symbol, { at: quoteAt, mid, assetType: "EQUITY" }]] };
      evidence.run(Math.floor(at / marketCadence), at, deflateRawSync(JSON.stringify(payload)));
    };
    save(previousClose - 30_000, previousClose - 31_000, "QQQ", 200);
    save(previousClose + 30_000, previousClose + 29_000, "QQQ", 300);
    save(previousClose - 3 * minute, previousClose - 3 * minute, "SPY", 101);
    let at = epoch + minute, requested;
    const feed = createDynamicFeed({ dataDir, now: () => at, confirmation: false, cryptoQuote: async () => null,
      stockQuotes: async (symbols) => {
        requested = symbols;
        return { quotes: { QQQ: { bid: 205, ask: 205.01, bidTime: at, askTime: at,
          bidSize: 100, askSize: 100, realtime: true, assetType: "EQUITY" } } };
      } });
    const today = { ...session(), previous: "2026-11-27", previousPrior: "2026-11-25", previousClose };
    const first = await feed(today, [], [], ["listed:QQQ", "listed:SPY"]);
    assert.deepEqual(requested.slice(0, 2), ["QQQ", "SPY"]);
    assert.deepEqual(first.heldCloses, [
      { key: "listed:QQQ", expected: "2026-11-27", through: "2026-11-27", quoteAt: previousClose - 31_000 },
      { key: "listed:SPY", expected: "2026-11-27", through: "2026-11-25", quoteAt: null },
    ]);
    assert.ok(first.candidates.some(c => c.ticker === "QQQ" && c.closeSource === "recorded quote" && c.historyThrough === "2026-11-27"));
    assert.ok(!first.policyMarket.candidates.some(c => c.ticker === "listed:QQQ"));
    add.run("QQQ", "2026-11-27", 201);
    at += marketCadence;
    const confirmed = await feed(today, [], [], ["listed:QQQ", "listed:SPY"]);
    assert.equal(confirmed.heldCloses[0].quoteAt, null);
    assert.ok(confirmed.candidates.some(c => c.ticker === "QQQ" && c.historyThrough === "2026-11-27" && !c.closeSource));
  } finally { paper.close(); prices.close(); }
});

test("held spot coins use a quote near the UTC rollover before the Eastern date changes", async () => {
  const dataDir = fixture();
  const spot = join(dataDir, "Research", "crypto", "spot");
  mkdirSync(spot, { recursive: true });
  const cutoff = Date.parse("2026-12-01T00:00:00Z");
  const times = Array.from({ length: 95 }, (_, i) => new Date(cutoff - (96 - i) * 86400000).toISOString().slice(0, 10));
  const rows = times.map((day, i) => `${day},0,0,0,${100 + i},0`);
  const csv = join(spot, "BTC.csv");
  const write = () => writeFileSync(csv, ["date,open,high,low,close,volume", ...rows].join("\n"));
  write();
  const recorded = new DatabaseSync(join(dataDir, "Research", "dynamic-paper.sqlite3"));
  try {
    const at = cutoff - marketCadence;
    recorded.exec("CREATE TABLE market_evidence(bucket INTEGER PRIMARY KEY,at,payload)");
    recorded.prepare("INSERT INTO market_evidence VALUES (?,?,?)").run(Math.floor(at / marketCadence), at,
      deflateRawSync(JSON.stringify({ at, quotes: [["BTC", { at, mid: 200, assetType: "CRYPTO" }]] })));
  } finally { recorded.close(); }
  let now = cutoff + marketCadence;
  const feed = createDynamicFeed({ dataDir, now: () => now, confirmation: false,
    cryptoQuote: async (coin) => coin === "BTC" ? { bid: 205, ask: 205.01, tradeTime: now } : null });
  const load = () => feed(null, [], [], ["spot:BTC"]);
  const before = await load();
  assert.deepEqual(before.heldCloses, [{ key: "spot:BTC", expected: "2026-11-30", through: "2026-11-30", quoteAt: cutoff - marketCadence }]);
  rows.push("2026-11-30,0,0,0,202,0");
  write();
  now += marketCadence;
  const after = await load();
  assert.equal(after.heldCloses[0].through, "2026-11-30");
  assert.equal(after.heldCloses[0].quoteAt, null);
});

test("a falling market produces a held-position sale and a separately priced funded inverse opportunity", async () => {
  const dataDir=fixture(), db=new DatabaseSync(join(dataDir,"prices.sqlite3"));
  db.exec("create table daily_prices(ticker text,date text,close real)");
  const save=db.prepare("insert into daily_prices values(?,?,?)");
  for(let i=0;i<100;i++) {
    const d=new Date(Date.parse("2026-11-27T00:00:00Z")-(99-i)*86400000).toISOString().slice(0,10);
    save.run("SPY",d,200-i);
    save.run("SH",d,100+i);
  }
  db.close();
  const at=epoch+minute;
  const quote = price=>({bid:price-.01,ask:price+.01,bidTime:at,askTime:at,bidSize:10,askSize:10,realtime:true,assetType:"EQUITY"});
  let hedge=quote(201);
  const feed=createDynamicFeed({dataDir,now:()=>at,confirmation:false,cryptoQuote:async()=>null,
    stockQuotes:async()=>({quotes:{SPY:quote(100),SH:hedge}})});
  const load=()=>feed({...session(),previous:"2026-11-27"});
  const first=await load();
  assert.ok(first.policyMarket.candidates.some(c=>c.action==="sell" && c.ticker==="listed:SPY" && c.edge>0));
  assert.ok(first.policyMarket.candidates.some(c=>c.action==="hedge" && c.trigger==="listed:SPY" && c.ticker==="listed:SH"));
  assert.ok(!first.candidates.some(c=>c.ticker==="SH"));
  hedge={...hedge,bidTime:at-180000};
  assert.ok(!(await load()).policyMarket.candidates.some(c=>c.action==="hedge"));
});
