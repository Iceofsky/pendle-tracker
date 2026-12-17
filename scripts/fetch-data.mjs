#!/usr/bin/env node
/**
 * Fetches live & historical daily Pendle data from free, no-auth public APIs
 * and writes compact normalized JSON to data/pendle.json.
 *
 * Sources:
 *  - DefiLlama TVL:           https://api.llama.fi/protocol/pendle
 *  - DefiLlama Daily Revenue: https://api.llama.fi/summary/fees/pendle?dataType=dailyRevenue
 *  - DefiLlama Daily Fees:    https://api.llama.fi/summary/fees/pendle?dataType=dailyFees
 *  - Binance Vision Klines:   https://data-api.binance.vision/api/v3/klines (PENDLE, ETH, BTC; global, no geo-block)
 *  - CoinGecko 365d MCap:     https://api.coingecko.com/api/v3/coins/pendle/market_chart
 *  - Pendle v2 ETH Markets:   https://api-v2.pendle.finance/core/v1/1/markets?limit=100&is_active=true
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_PATH = path.resolve(__dirname, '..', 'data', 'pendle.json');
const MIN_DATE = '2024-01-01'; // Exclude noisy pre-2024 bootstrap period

const ENDPOINTS = {
  tvl: 'https://api.llama.fi/protocol/pendle',
  rev: 'https://api.llama.fi/summary/fees/pendle?dataType=dailyRevenue',
  fees: 'https://api.llama.fi/summary/fees/pendle?dataType=dailyFees',
  cg: 'https://api.coingecko.com/api/v3/coins/pendle/market_chart?vs_currency=usd&days=365&interval=daily',
  binanceKlines: (startMs, symbol = 'PENDLEUSDT') =>
    `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}&interval=1d&startTime=${startMs}&limit=1000`,
  llamaCoins: (startUnix) =>
    `https://coins.llama.fi/chart/coingecko:pendle?start=${startUnix}&span=365&period=1d`,
  pendleMarketsEth: 'https://api-v2.pendle.finance/core/v1/1/markets?limit=100&is_active=true'
};

const toUtcDate = (ts, isMs = false) => new Date(isMs ? ts : ts * 1000).toISOString().slice(0, 10);

async function fetchJson(url, retries = 3, timeoutMs = 20000) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'PendleCycleTracker/1.0'
        }
      });
      clearTimeout(timer);
      if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      lastErr = err;
      if (i < retries) {
        await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
      }
    }
  }
  throw lastErr;
}

// Daily closes for a Binance symbol from startMs to today, paging 1000 candles at a time.
const BREADTH_COINS = '1INCH AAVE ADA ALGO APT ARB ATOM AVAX AXS BCH BNB BTC CFX CHZ COMP CRV DOGE DOT DYDX EGLD ENS ETC ETH FET FIL GMX GRT HBAR ICP IMX INJ JUP KAVA KSM LDO LINK LTC MANA NEAR OP PENDLE PEPE QNT RUNE SAND SEI SNX SOL STX SUI SUSHI TAO THETA TIA TRX UNI VET WLD XLM XRP XTZ YFI ZEC ZRX'.split(' ');

// [date, share above own 200-day average, coins counted] for each day from MIN_DATE with at least 10 coins counted.
function computeBreadth(closesByCoin) {
  const cnt = new Map(), up = new Map();
  for (const rows of Object.values(closesByCoin)) {
    let sum = 0;
    for (let i = 0; i < rows.length; i++) {
      sum += rows[i][1]; if (i >= 200) sum -= rows[i - 200][1];
      if (i < 199) continue;
      const d = rows[i][0]; cnt.set(d, (cnt.get(d) || 0) + 1);
      if (rows[i][1] > sum / 200) up.set(d, (up.get(d) || 0) + 1);
    }
  }
  return [...cnt.keys()].filter((d) => d >= MIN_DATE && cnt.get(d) >= 10).sort().map((d) => [d, Number(((up.get(d) || 0) / cnt.get(d)).toFixed(3)), cnt.get(d)]);
}

async function fetchDailyCloses(symbol, startMs) {
  let klines = [];
  let from = startMs;
  while (from < Date.now()) {
    const page = await fetchJson(ENDPOINTS.binanceKlines(from, symbol));
    if (!Array.isArray(page) || !page.length) break;
    klines = klines.concat(page);
    if (page.length < 1000) break;
    from = page[page.length - 1][0] + 86400000;
  }
  return klines.map((k) => [toUtcDate(k[0], true), Number(k[4])]);
}

function loadPrevious() {
  try {
    if (fs.existsSync(OUT_PATH)) {
      return JSON.parse(fs.readFileSync(OUT_PATH, 'utf8'));
    }
  } catch (_) {}
  return null;
}

async function main() {
  const prev = loadPrevious();
  const startMs = Date.UTC(2023, 11, 15); // 2023-12-15 (clean buffer before 2024-01-01)

  console.log('Fetching DefiLlama, Binance Vision, and Pendle v2...');
  const [tvlRaw, revRaw, feesRaw, marketsRaw, binK1] = await Promise.all([
    fetchJson(ENDPOINTS.tvl),
    fetchJson(ENDPOINTS.rev),
    fetchJson(ENDPOINTS.fees),
    fetchJson(ENDPOINTS.pendleMarketsEth).catch((e) => {
      console.warn('Pendle v2 markets fetch failed, falling back to previous:', e.message);
      return null;
    }),
    fetchJson(ENDPOINTS.binanceKlines(startMs)).catch((e) => {
      console.warn('Binance Vision page 1 failed:', e.message);
      return null;
    })
  ]);

  // 1. Full 2023+ daily prices from Binance Vision
  const priceMap = {};
  if (Array.isArray(binK1) && binK1.length) {
    let klines = binK1;
    let lastMs = binK1[binK1.length - 1][0];
    while (klines.length % 1000 === 0 && lastMs + 86400000 < Date.now()) {
      const next = await fetchJson(ENDPOINTS.binanceKlines(lastMs + 86400000)).catch(() => []);
      if (!Array.isArray(next) || !next.length) break;
      klines = klines.concat(next);
      lastMs = next[next.length - 1][0];
      if (next.length < 1000) break;
    }
    for (const k of klines) {
      priceMap[toUtcDate(k[0], true)] = Number(k[4]);
    }
  }

  // 2. CoinGecko 365d exact price & market cap (graceful fallback if shared runner gets 429)
  const cgPriceMap = {};
  const mcapMap = {};
  let usedCgFallback = false;

  try {
    const cg = await fetchJson(ENDPOINTS.cg, 2, 15000);
    for (const [ts, val] of cg.prices || []) {
      const d = toUtcDate(ts, true);
      cgPriceMap[d] = Number(val);
      priceMap[d] = Number(val);
    }
    for (const [ts, val] of cg.market_caps || []) {
      mcapMap[toUtcDate(ts, true)] = Number(val);
    }
  } catch (err) {
    usedCgFallback = true;
    console.warn('CoinGecko rate-limited or failed, using DefiLlama/Binance supply anchor:', err.message);
    // Preserve previous exact CoinGecko market caps where still valid
    if (prev?.dailyRaw) {
      for (const row of prev.dailyRaw) {
        if (row[6] === 0 && row[2] > 0) mcapMap[row[0]] = row[2];
      }
    }
    if (!Object.keys(priceMap).length) {
      const lc = await fetchJson(ENDPOINTS.llamaCoins(Math.floor(Date.now() / 1000) - 365 * 86400));
      for (const pt of lc?.coins?.['coingecko:pendle']?.prices || []) {
        priceMap[toUtcDate(pt.timestamp, false)] = Number(pt.price);
      }
    }
  }

  // Anchor circulating supply from earliest exact CoinGecko day (or DefiLlama protocol mcap / latest price)
  const cgExactDates = Object.keys(mcapMap)
    .filter((d) => mcapMap[d] > 0 && (cgPriceMap[d] > 0 || priceMap[d] > 0))
    .sort();
  const cgExactStart = cgExactDates[0] || prev?.cgExactStart || null;

  let anchorSupply = prev?.anchorSupply || null;
  if (cgExactStart && mcapMap[cgExactStart] > 0 && (cgPriceMap[cgExactStart] || priceMap[cgExactStart]) > 0) {
    anchorSupply = mcapMap[cgExactStart] / (cgPriceMap[cgExactStart] || priceMap[cgExactStart]);
  }
  const latestPriceDates = Object.keys(priceMap).sort();
  const latestPrice = latestPriceDates.length ? priceMap[latestPriceDates[latestPriceDates.length - 1]] : 0;
  let latestSupply = anchorSupply;
  if (cgExactDates.length) {
    const lastCg = cgExactDates[cgExactDates.length - 1];
    latestSupply = mcapMap[lastCg] / (cgPriceMap[lastCg] || priceMap[lastCg]);
  } else if (tvlRaw.mcap > 0 && latestPrice > 0) {
    latestSupply = tvlRaw.mcap / latestPrice;
    if (!anchorSupply) anchorSupply = latestSupply;
  }
  if (!anchorSupply) throw new Error('Unable to derive circulating supply from live APIs');

  // 3. DefiLlama TVL, Daily Revenue, Daily Fees
  const tvlMap = {};
  for (const pt of tvlRaw.tvl || []) {
    tvlMap[toUtcDate(pt.date, false)] = Number(pt.totalLiquidityUSD);
  }
  const revMap = {};
  for (const [ts, val] of revRaw.totalDataChart || []) {
    revMap[toUtcDate(ts, false)] = Number(val);
  }
  const feesMap = {};
  for (const [ts, val] of feesRaw.totalDataChart || []) {
    feesMap[toUtcDate(ts, false)] = Number(val);
  }

  const revDatesAll = Object.keys(revMap).sort();
  const revIdx = new Map(revDatesAll.map((d, i) => [d, i]));

  const allDates = Object.keys(priceMap)
    .filter(
      (d) =>
        d >= MIN_DATE &&
        priceMap[d] > 0 &&
        tvlMap[d] > 0 &&
        revMap[d] !== undefined &&
        feesMap[d] !== undefined &&
        (revIdx.get(d) ?? -1) >= 29
    )
    .sort();

  if (!allDates.length) throw new Error('No aligned daily dates found across APIs');

  const firstDate = allDates[0];
  const priorRevFees = revDatesAll
    .filter((d) => d < firstDate)
    .slice(-35)
    .map((d) => [d, Math.round(revMap[d] || 0), Math.round(feesMap[d] || 0)]);

  const dailyRaw = allDates.map((d) => {
    const p = priceMap[d];
    const hasExact = mcapMap[d] > 0;
    // Pre-CG dates use earliest CG supply anchor; post-CG fallback days use latest supply
    const sup = cgExactStart && d < cgExactStart ? anchorSupply : (latestSupply || anchorSupply);
    const mc = hasExact ? mcapMap[d] : p * sup;
    return [
      d,
      Number(p.toFixed(4)),
      Math.round(mc),
      Math.round(tvlMap[d]),
      Math.round(revMap[d]),
      Math.round(feesMap[d]),
      hasExact ? 0 : 1
    ];
  });

  // 4. Pendle v2 Active ETH Mainnet Markets (upcoming maturity cliffs)
  let marketsEth = prev?.marketsEth || [];
  if (marketsRaw && Array.isArray(marketsRaw.results)) {
    const nowMs = Date.now();
    const list = [];
    for (const m of marketsRaw.results) {
      const expMs = Date.parse(m.expiry || '');
      if (!Number.isFinite(expMs) || expMs <= nowMs) continue;
      list.push([
        m.proName || m.simpleName || m.name || m.symbol || 'Pool',
        m.protocol || '',
        new Date(expMs).toISOString().slice(0, 10),
        Math.round(Number(m.liquidity?.usd || 0)),
        Math.round(Number(m.tradingVolume?.usd || 0)),
        Number(((Number(m.impliedApy || 0)) * 100).toFixed(2)),
        Number(((Number(m.underlyingApy || 0)) * 100).toFixed(2))
      ]);
    }
    list.sort((a, b) => (a[2] !== b[2] ? a[2].localeCompare(b[2]) : b[3] - a[3]));
    marketsEth = list;
  }

  // 5. PENDLE, ETH & BTC daily closes from one source and one clock (Binance, end of UTC day).
  //    Feeds the Buy/Sell Zones tab; starts mid-2023 so 200-day averages exist from Jan 2024. Non-fatal.
  const majors = { ...(prev?.majors || {}) };
  //    ETH, BTC, UNI and TAO go back to 2021 (or listing) so their own zones on that tab have several cycles.
  const longStartMs = Date.UTC(2021, 0, 1);
  for (const [key, symbol, startMs] of [['pendle', 'PENDLEUSDT', Date.UTC(2023, 5, 1)], ['eth', 'ETHUSDT', longStartMs], ['btc', 'BTCUSDT', longStartMs], ['uni', 'UNIUSDT', longStartMs], ['tao', 'TAOUSDT', longStartMs]]) {
    try {
      const closes = await fetchDailyCloses(symbol, startMs);
      if (closes.length) majors[key] = closes;
    } catch (e) {
      console.warn(`Binance ${symbol} fetch failed, keeping previous:`, e.message);
    }
  }

  // 6. Market breadth: share of a fixed basket of liquid Binance coins whose close is above their own 200-day
  //    average (same 64-coin list as the 2026-12-17 research). Feeds the breadth-thrust signal. Non-fatal.
  let breadth = prev?.breadth || [];
  try {
    const closes = {};
    const queue = [...BREADTH_COINS];
    const worker = async () => { while (queue.length) { const c = queue.shift(); try { closes[c] = await fetchDailyCloses(`${c}USDT`, Date.UTC(2023, 4, 1)); } catch (e) { console.warn(`Breadth: ${c} failed:`, e.message); } } };
    await Promise.all(Array.from({ length: 6 }, worker));
    const got = Object.keys(closes).length;
    if (got >= BREADTH_COINS.length * 0.8) breadth = computeBreadth(closes);
    else console.warn(`Breadth: only ${got}/${BREADTH_COINS.length} coins fetched, keeping previous.`);
  } catch (e) {
    console.warn('Breadth failed, keeping previous:', e.message);
  }

  const payload = {
    fetchedAt: new Date().toISOString(),
    cgExactStart,
    anchorSupply: Number(anchorSupply.toFixed(2)),
    usedCgFallback,
    priorRevFees,
    dailyRaw,
    marketsEth,
    majors,
    breadth
  };

  fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
  fs.writeFileSync(OUT_PATH, JSON.stringify(payload));
  console.log(
    `Wrote ${OUT_PATH}: ${dailyRaw.length} daily rows (${dailyRaw[0][0]} -> ${dailyRaw[dailyRaw.length - 1][0]}), ${marketsEth.length} active ETH markets.`
  );
}

main().catch((err) => {
  console.error('Data fetch failed:', err);
  process.exit(1);
});
