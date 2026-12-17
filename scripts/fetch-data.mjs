#!/usr/bin/env node
/**
 * Fetches live & historical daily Pendle data from free, no-auth public APIs
 * and writes compact normalized JSON to data/pendle.json.
 *
 * Sources:
 *  - DefiLlama TVL:           https://api.llama.fi/protocol/pendle
 *  - DefiLlama Daily Revenue: https://api.llama.fi/summary/fees/pendle?dataType=dailyRevenue
 *  - DefiLlama Daily Fees:    https://api.llama.fi/summary/fees/pendle?dataType=dailyFees
 *  - Binance Vision Klines:   https://data-api.binance.vision/api/v3/klines (global, no geo-block)
 *  - CoinGecko 365d Supply:   https://api.coingecko.com/api/v3/coins/pendle/market_chart (market cap / price)
 *  - Pendle v2 ETH Markets:   https://api-v2.pendle.finance/core/v1/1/markets?limit=100&is_active=true
 *
 * Clock convention: every field of row D is as of the END of UTC day D.
 *  - Price:      Binance daily close of candle D (the only price source).
 *  - Supply:     CoinGecko market cap / CoinGecko price of the 00:00 UTC snapshot stamped D+1.
 *  - Market cap: supply x Binance close.
 *  - TVL:        DefiLlama 00:00 UTC snapshot stamped D+1.
 *  - Revenue/fees: accrued during day D (DefiLlama stamps them with the day's start).
 * The same logic is mirrored in pullLiveApis() in app.js; keep the two in step.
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
  binanceKlines: (startMs) =>
    `https://data-api.binance.vision/api/v3/klines?symbol=PENDLEUSDT&interval=1d&startTime=${startMs}&limit=1000`,
  llamaCoins: (startUnix) =>
    `https://coins.llama.fi/chart/coingecko:pendle?start=${startUnix}&span=365&period=1d`,
  pendleMarketsEth: 'https://api-v2.pendle.finance/core/v1/1/markets?limit=100&is_active=true'
};

const toUtcDate = (ts, isMs = false) => new Date(isMs ? ts : ts * 1000).toISOString().slice(0, 10);
// The UTC day a point-in-time snapshot closes: 00:00 on D+1 belongs to D, an intraday (live) point to its own day.
const toCloseDate = (ms) => toUtcDate(ms - 1, true);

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

  // 2. CoinGecko 365d circulating supply (graceful fallback if shared runner gets 429).
  //    CoinGecko daily points are 00:00 UTC snapshots, a different clock from the Binance close, so they are
  //    never used as the price: only supply = market cap / price of the same snapshot is kept.
  const supplyMap = {};
  let usedCgFallback = false;

  try {
    const cg = await fetchJson(ENDPOINTS.cg, 2, 15000);
    const cgPriceAt = new Map((cg.prices || []).map(([ts, val]) => [ts, Number(val)]));
    for (const [ts, val] of cg.market_caps || []) {
      const d = toCloseDate(ts);
      const px = cgPriceAt.get(ts);
      if (val > 0 && px > 0 && supplyMap[d] === undefined) supplyMap[d] = Number(val) / px;
    }
  } catch (err) {
    usedCgFallback = true;
    console.warn('CoinGecko rate-limited or failed, using DefiLlama/Binance supply anchor:', err.message);
    // Preserve previous exact CoinGecko supply where still valid
    if (prev?.dailyRaw) {
      for (const row of prev.dailyRaw) {
        if (row[6] === 0 && row[2] > 0 && row[1] > 0) supplyMap[row[0]] = row[2] / row[1];
      }
    }
    if (!Object.keys(priceMap).length) {
      // Last resort when Binance is down too: DefiLlama prices (not close-aligned)
      const lc = await fetchJson(ENDPOINTS.llamaCoins(Math.floor(Date.now() / 1000) - 365 * 86400));
      for (const pt of lc?.coins?.['coingecko:pendle']?.prices || []) {
        priceMap[toUtcDate(pt.timestamp, false)] = Number(pt.price);
      }
    }
  }

  // Anchor circulating supply from earliest exact CoinGecko day (or DefiLlama protocol mcap / latest price)
  const cgExactDates = Object.keys(supplyMap).sort();
  const cgExactStart = cgExactDates[0] || prev?.cgExactStart || null;

  let anchorSupply = cgExactDates.length ? supplyMap[cgExactDates[0]] : prev?.anchorSupply || null;
  const latestPriceDates = Object.keys(priceMap).sort();
  const latestPrice = latestPriceDates.length ? priceMap[latestPriceDates[latestPriceDates.length - 1]] : 0;
  let latestSupply = anchorSupply;
  if (!cgExactDates.length && tvlRaw.mcap > 0 && latestPrice > 0) {
    latestSupply = tvlRaw.mcap / latestPrice;
    if (!anchorSupply) anchorSupply = latestSupply;
  }
  if (!anchorSupply) throw new Error('Unable to derive circulating supply from live APIs');

  // 3. DefiLlama TVL, Daily Revenue, Daily Fees
  //    TVL points are 00:00 UTC snapshots: row D takes the one stamped D+1 (end of day D). If that point is
  //    missing, the day's own 00:00 snapshot is used instead.
  const tvlMap = {};
  const tvlStartMap = {};
  for (const pt of tvlRaw.tvl || []) {
    const d = toCloseDate(pt.date * 1000);
    if (tvlMap[d] === undefined) tvlMap[d] = Number(pt.totalLiquidityUSD);
    tvlStartMap[toUtcDate(pt.date, false)] = Number(pt.totalLiquidityUSD);
  }
  for (const d of Object.keys(tvlStartMap)) tvlMap[d] ??= tvlStartMap[d];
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
    const hasExact = supplyMap[d] > 0;
    // Pre-CG dates use earliest CG supply anchor; later days without a CG point carry the last known supply
    if (hasExact) latestSupply = supplyMap[d];
    const sup = hasExact ? supplyMap[d] : cgExactStart && d < cgExactStart ? anchorSupply : latestSupply;
    const mc = p * sup;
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

  const payload = {
    fetchedAt: new Date().toISOString(),
    cgExactStart,
    anchorSupply: Number(anchorSupply.toFixed(2)),
    usedCgFallback,
    priorRevFees,
    dailyRaw,
    marketsEth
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
