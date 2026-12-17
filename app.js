const CACHE_KEY = 'pendle_cycle_app_cache_v2'; // bump when the cached dataset shape changes
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const MIN_DATE = '2024-01-01'; // Exclude pre-2024 bootstrap noise
const PVI_REV_DAYS = 90;    // Revenue run-rate window for PVI pillars
const PVI_REV_CLIP = 5;     // Cap each day's revenue at 5x its trailing 90d median
const PVI_SMOOTH_DAYS = 7;  // Geometric-mean window for MCap and TVL in PVI pillars
const PVI_MIN_HIST = 90;    // Days of history before a PVI reading is treated as causal

const ENDPOINTS = {
  staticFeed: './data/pendle.json',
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

const state = {
  rawDataset: null,
  rowsAll: [],
  rowsWindow: [],
  tfDays: 9999, // Default ALL (2024 -> present)
  activeTab: 'overview',
  ovShowTvl: true,
  ovLogPrice: false,
  logPrice: false,
  zoneLogPrice: true,
  zoneCoin: 'btc',
  heat: null,
  logPs: false,
  btScope: 'mature',
  weights: { ps: 50, mt: 30, ry: 20 },
  sortCol: 'date',
  sortDir: 'desc',
  searchQuery: '',
  tableLimit: 30,
  cliffSelectedExpiry: null,
  cliffSearch: ''
};

// ---------- Theme Persistence ----------
(function initTheme() {
  const saved = localStorage.getItem('pendle_theme');
  if (saved === 'light') {
    document.documentElement.classList.remove('dark');
    document.documentElement.classList.add('light');
  }
  const icon = document.getElementById('theme-icon');
  if (icon) icon.textContent = document.documentElement.classList.contains('light') ? '🌙' : '☀️';
})();

// ---------- Formatters & Math ----------
const cssVar = (name, fb) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fb;
const toUtcDate = (ts, isMs = false) => new Date(isMs ? ts : ts * 1000).toISOString().slice(0, 10);

function fmtUsd(v) {
  if (v == null || !isFinite(v)) return '--';
  const abs = Math.abs(v), sign = v < 0 ? '-' : '';
  if (abs >= 1e9) return sign + '$' + (abs / 1e9).toFixed(2) + 'B';
  if (abs >= 1e6) return sign + '$' + (abs / 1e6).toFixed(2) + 'M';
  if (abs >= 1e3) return sign + '$' + (abs / 1e3).toFixed(1) + 'K';
  return sign + '$' + abs.toFixed(2);
}
const fmtPrice = (v) => (v == null || !isFinite(v)) ? '--' : '$' + (v >= 10 ? v.toFixed(2) : v.toFixed(v < 2 ? 4 : 2));
const fmtAxisPrice = (v) => (v >= 1000 ? '$' + (v / 1000).toFixed(v >= 10000 ? 0 : 1) + 'k' : fmtPrice(v));
const fmtPct = (v, signed = true) => (v == null || !isFinite(v)) ? '--' : (signed && v > 0 ? '+' : '') + v.toFixed(1) + '%';
const fmtMult = (v, dec = 1) => (v == null || !isFinite(v)) ? '--' : v.toFixed(dec) + 'x';

function quantile(sorted, q) {
  if (!sorted.length) return 0;
  const pos = (sorted.length - 1) * q, b = Math.floor(pos);
  return sorted[b + 1] !== undefined ? sorted[b] + (pos - b) * (sorted[b + 1] - sorted[b]) : sorted[b];
}
function percentileRank(sorted, val) {
  if (!sorted.length) return 50;
  let below = 0, eq = 0;
  for (const x of sorted) { if (x < val) below++; else if (x === val) eq++; else break; }
  return ((below + 0.5 * eq) / sorted.length) * 100;
}
function regimeInfo(pvi) {
  if (pvi < 25) return { label: 'Deep Value', color: '#10b981', bg: 'rgba(16,185,129,0.14)' };
  if (pvi < 45) return { label: 'Attractive', color: '#14b8a6', bg: 'rgba(20,184,166,0.14)' };
  if (pvi < 65) return { label: 'Fair Value', color: '#f59e0b', bg: 'rgba(245,158,11,0.14)' };
  if (pvi < 80) return { label: 'Stretched', color: '#f97316', bg: 'rgba(249,115,22,0.14)' };
  return { label: 'Overheated', color: '#ef4444', bg: 'rgba(239,68,68,0.14)' };
}

// ---------- Data Loading (Hourly Feed + Live Client Refresh) ----------
async function fetchWithRetry(url, retries = 2, timeoutMs = 15000) {
  let err;
  for (let i = 0; i <= retries; i++) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetch(url, { signal: ctrl.signal, headers: { Accept: 'application/json' } });
      clearTimeout(t);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) {
      clearTimeout(t);
      err = e;
      if (i < retries) await new Promise((res) => setTimeout(res, 600 * (i + 1)));
    }
  }
  throw err;
}

function readCache() {
  try {
    const p = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null');
    if (p && p.fetchedAt && p.dailyRaw && (Date.now() - Date.parse(p.fetchedAt)) < CACHE_TTL_MS) return p;
  } catch (_) {}
  return null;
}
function writeCache(p) { try { localStorage.setItem(CACHE_KEY, JSON.stringify(p)); } catch (_) {} }

// Daily closes for a Binance symbol from startMs to today, 1000 candles per request.
async function fetchDailyCloses(symbol, startMs) {
  let out = [], from = startMs;
  while (from < Date.now()) {
    const page = await fetchWithRetry(ENDPOINTS.binanceKlines(from, symbol));
    if (!Array.isArray(page) || !page.length) break;
    out = out.concat(page.map((k) => [toUtcDate(k[0], true), Number(k[4])]));
    if (page.length < 1000) break;
    from = page[page.length - 1][0] + 86400000;
  }
  return out;
}

async function pullLiveApis(fallbackBase) {
  const startMs = Date.UTC(2023, 11, 15);
  const [tvlRaw, revRaw, feesRaw, marketsRaw, binK1] = await Promise.all([
    fetchWithRetry(ENDPOINTS.tvl),
    fetchWithRetry(ENDPOINTS.rev),
    fetchWithRetry(ENDPOINTS.fees),
    fetchWithRetry(ENDPOINTS.pendleMarketsEth).catch(() => null),
    fetchWithRetry(ENDPOINTS.binanceKlines(startMs)).catch(() => null)
  ]);

  const priceMap = {};
  if (Array.isArray(binK1) && binK1.length) {
    let klines = binK1;
    let lastMs = binK1[binK1.length - 1][0];
    while (klines.length % 1000 === 0 && lastMs + 86400000 < Date.now()) {
      const k2 = await fetchWithRetry(ENDPOINTS.binanceKlines(lastMs + 86400000)).catch(() => []);
      if (!Array.isArray(k2) || !k2.length) break;
      klines = klines.concat(k2);
      lastMs = k2[k2.length - 1][0];
      if (k2.length < 1000) break;
    }
    for (const k of klines) priceMap[toUtcDate(k[0], true)] = Number(k[4]);
  }

  const cgPriceMap = {}, mcapMap = {};
  try {
    const cg = await fetchWithRetry(ENDPOINTS.cg, 1, 12000);
    for (const [ts, v] of (cg.prices || [])) { const d = toUtcDate(ts, true); cgPriceMap[d] = Number(v); priceMap[d] = Number(v); }
    for (const [ts, v] of (cg.market_caps || [])) mcapMap[toUtcDate(ts, true)] = Number(v);
  } catch (_) {
    if (fallbackBase?.dailyRaw) {
      for (const row of fallbackBase.dailyRaw) if (row[6] === 0 && row[2] > 0) mcapMap[row[0]] = row[2];
    }
    if (!Object.keys(priceMap).length) {
      const lc = await fetchWithRetry(ENDPOINTS.llamaCoins(Math.floor(Date.now() / 1000) - 365 * 86400));
      for (const pt of (lc?.coins?.['coingecko:pendle']?.prices || [])) priceMap[toUtcDate(pt.timestamp, false)] = Number(pt.price);
    }
  }

  const cgDates = Object.keys(mcapMap).filter((d) => mcapMap[d] > 0 && (cgPriceMap[d] > 0 || priceMap[d] > 0)).sort();
  const cgExactStart = cgDates[0] || fallbackBase?.cgExactStart || null;
  let anchorSupply = fallbackBase?.anchorSupply || null;
  if (cgExactStart) anchorSupply = mcapMap[cgExactStart] / (cgPriceMap[cgExactStart] || priceMap[cgExactStart]);
  const latestDates = Object.keys(priceMap).sort();
  const latestPrice = latestDates.length ? priceMap[latestDates[latestDates.length - 1]] : 0;
  let latestSupply = anchorSupply;
  if (cgDates.length) {
    const lastCg = cgDates[cgDates.length - 1];
    latestSupply = mcapMap[lastCg] / (cgPriceMap[lastCg] || priceMap[lastCg]);
  } else if (tvlRaw.mcap > 0 && latestPrice > 0) {
    latestSupply = tvlRaw.mcap / latestPrice;
    if (!anchorSupply) anchorSupply = latestSupply;
  }

  const tvlMap = {}, revMap = {}, feesMap = {};
  for (const pt of (tvlRaw.tvl || [])) tvlMap[toUtcDate(pt.date, false)] = Number(pt.totalLiquidityUSD);
  for (const [ts, v] of (revRaw.totalDataChart || [])) revMap[toUtcDate(ts, false)] = Number(v);
  for (const [ts, v] of (feesRaw.totalDataChart || [])) feesMap[toUtcDate(ts, false)] = Number(v);

  const revDatesAll = Object.keys(revMap).sort();
  const revIdx = new Map(revDatesAll.map((d, i) => [d, i]));
  const allDates = Object.keys(priceMap)
    .filter((d) => d >= MIN_DATE && priceMap[d] > 0 && tvlMap[d] > 0 && revMap[d] !== undefined && feesMap[d] !== undefined && (revIdx.get(d) ?? -1) >= 29)
    .sort();
  if (!allDates.length) throw new Error('No aligned daily dates returned');

  const firstDate = allDates[0];
  const priorRevFees = revDatesAll.filter((d) => d < firstDate).slice(-35).map((d) => [d, Math.round(revMap[d] || 0), Math.round(feesMap[d] || 0)]);
  const dailyRaw = allDates.map((d) => {
    const p = priceMap[d], hasExact = mcapMap[d] > 0;
    const sup = cgExactStart && d < cgExactStart ? anchorSupply : (latestSupply || anchorSupply);
    return [d, Number(p.toFixed(4)), Math.round(hasExact ? mcapMap[d] : p * sup), Math.round(tvlMap[d]), Math.round(revMap[d]), Math.round(feesMap[d]), hasExact ? 0 : 1];
  });

  let marketsEth = fallbackBase?.marketsEth || [];
  if (marketsRaw && Array.isArray(marketsRaw.results)) {
    const nowMs = Date.now();
    const list = [];
    for (const m of marketsRaw.results) {
      const expMs = Date.parse(m.expiry || '');
      if (!isFinite(expMs) || expMs <= nowMs) continue;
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

  // PENDLE / ETH / BTC closes for the Buy / Sell Zones tab. Refreshed here too, so the zones never lag the
  // rest of a live pull; on failure the previous copy is kept.
  const majors = { ...(fallbackBase?.majors || {}) };
  await Promise.all(MAJOR_FEEDS.map(async ([key, symbol, startMs]) => {
    try { const closes = await fetchDailyCloses(symbol, startMs); if (closes.length) majors[key] = closes; } catch (_) {}
  }));

  return { fetchedAt: new Date().toISOString(), cgExactStart, anchorSupply, priorRevFees, dailyRaw, marketsEth, majors, breadth: fallbackBase?.breadth || [], sourceMode: 'live' };
}

// ---------- Derived Metrics & Signals ----------
function computeDerivedRows() {
  const ds = state.rawDataset;
  if (!ds) return;
  const rfMap = new Map();
  for (const [d, r, f] of (ds.priorRevFees || [])) rfMap.set(d, { rev: r, fees: f });
  for (const t of ds.dailyRaw) rfMap.set(t[0], { rev: t[4], fees: t[5] });
  const rfDates = Array.from(rfMap.keys()).sort();
  const rfIndex = new Map(rfDates.map((d, i) => [d, i]));

  const base = [];
  for (const [date, price, mcap, tvl, rev, fees, isEst] of ds.dailyRaw) {
    if (date < MIN_DATE) continue;
    const idx = rfIndex.get(date);
    if (idx === undefined || idx < 29) continue;
    let rev7 = 0, rev30 = 0, fees30 = 0;
    for (let j = idx - 29; j <= idx; j++) {
      const it = rfMap.get(rfDates[j]);
      rev30 += it.rev; fees30 += it.fees;
      if (j >= idx - 6) rev7 += it.rev;
    }
    const revAnn = rev30 * 12, rev7Ann = rev7 * (365 / 7), feesAnn = fees30 * 12;
    if (revAnn <= 0 || tvl <= 0 || mcap <= 0) continue;
    base.push({
      date, price, mcap, tvl, rev, fees, estMcap: Boolean(isEst),
      rev7Ann, rev30, fees30, revAnn, feesAnn,
      revVelPct: ((rev7Ann / revAnn) - 1) * 100,
      ps: mcap / revAnn, pf: feesAnn > 0 ? mcap / feesAnn : mcap / revAnn,
      mcapTvl: mcap / tvl, revYieldBps: (revAnn / tvl) * 10000,
      takeRate: fees30 > 0 ? (rev30 / fees30) * 100 : 0
    });
  }

  for (let i = 0; i < base.length; i++) {
    const r = base[i];
    r.fwd30 = i + 30 < base.length ? ((base[i + 30].price / r.price) - 1) * 100 : null;
    r.fwd60 = i + 60 < base.length ? ((base[i + 60].price / r.price) - 1) * 100 : null;
    r.fwd90 = i + 90 < base.length ? ((base[i + 90].price / r.price) - 1) * 100 : null;
    r.fwdTvl30 = i + 30 < base.length ? ((base[i + 30].tvl / r.tvl) - 1) * 100 : null;
    r.tvlRet7 = i >= 7 ? ((r.tvl / base[i - 7].tvl) - 1) * 100 : null;
    r.tvlRet14 = i >= 14 ? ((r.tvl / base[i - 14].tvl) - 1) * 100 : null;
    r.pRet14 = i >= 14 ? ((r.price / base[i - 14].price) - 1) * 100 : null;
    r.pRet90 = i >= 90 ? ((r.price / base[i - 90].price) - 1) * 100 : null;
    if (i >= 90) {
      let s = 0; for (let j = i - 89; j <= i; j++) s += base[j].tvl;
      r.tvlVs90 = ((r.tvl / (s / 90)) - 1) * 100;
    } else r.tvlVs90 = null;
    r.isBuyZone = r.tvlVs90 !== null && r.tvlVs90 < -15 && r.pRet90 < -25 && r.pRet14 > 0;
    r.isSellZone = r.tvlVs90 !== null && r.tvlVs90 > 20 && r.pRet90 > 30;
  }

  // --- PVI inputs, de-noised ---
  // Daily revenue is extremely lumpy (single days up to ~250x the median). A raw 30d sum lets one
  // spike swing P/S ~9x for exactly 30 days, then snap back. So the PVI uses a robust run-rate:
  // each day is capped at PVI_REV_CLIP x its trailing 90d median, then averaged over 90 days.
  // MCap and TVL use 7d geometric means to drop day-to-day price/TVL jitter.
  const revSeries = rfDates.map((d) => rfMap.get(d).rev);
  const trailMedian = (i, w) => quantile(revSeries.slice(Math.max(0, i - w + 1), i + 1).sort((a, b) => a - b), 0.5);
  const clipped = revSeries.map((v, i) => Math.min(v, PVI_REV_CLIP * trailMedian(i, 90)));
  const geoMean = (i, key, w) => { let s = 0, n = 0; for (let j = Math.max(0, i - w + 1); j <= i; j++) { s += Math.log(base[j][key]); n++; } return Math.exp(s / n); };
  for (let i = 0; i < base.length; i++) {
    const r = base[i], idx = rfIndex.get(r.date), from = Math.max(0, idx - PVI_REV_DAYS + 1);
    let s = 0; for (let j = from; j <= idx; j++) s += clipped[j];
    r.revRun = (s / (idx - from + 1)) * 365;
    const mcapS = geoMean(i, 'mcap', PVI_SMOOTH_DAYS), tvlS = geoMean(i, 'tvl', PVI_SMOOTH_DAYS);
    r.psCore = r.revRun > 0 ? mcapS / r.revRun : r.ps;
    r.mtCore = mcapS / tvlS;
    r.ryCore = r.revRun > 0 ? (r.revRun / tvlS) * 10000 : r.revYieldBps;
  }

  // --- PVI percentiles, strictly causal ---
  // Each day is ranked only against days up to and including itself (trailing tfDays, or expanding for ALL),
  // so the historical PVI line and its backtest carry no lookahead. The latest reading is unchanged by this.
  // The first PVI_MIN_HIST days have too little history and are ranked against that first block (flagged as warm-up).
  const win = state.tfDays >= 9000 ? base : base.slice(-state.tfDays);
  const L = state.tfDays >= 9000 ? Infinity : state.tfDays;
  const wSum = (state.weights.ps + state.weights.mt + state.weights.ry) || 1;
  const w1 = state.weights.ps / wSum, w2 = state.weights.mt / wSum, w3 = state.weights.ry / wSum;
  const sorted = { ps: [], mt: [], ry: [] };
  const ins = (a, x) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } a.splice(lo, 0, x); };
  const del = (a, x) => { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } a.splice(lo, 1); };
  const warm = Math.min(PVI_MIN_HIST, base.length);
  for (let i = 0; i < warm; i++) { ins(sorted.ps, base[i].psCore); ins(sorted.mt, base[i].mtCore); ins(sorted.ry, base[i].ryCore); }
  for (let i = 0; i < base.length; i++) {
    const r = base[i];
    if (i >= warm) {
      ins(sorted.ps, r.psCore); ins(sorted.mt, r.mtCore); ins(sorted.ry, r.ryCore);
      const out = i - L;
      if (out >= 0) { const o = base[out]; del(sorted.ps, o.psCore); del(sorted.mt, o.mtCore); del(sorted.ry, o.ryCore); }
    }
    r.pviWarmup = i < warm;
    r.pctPs = percentileRank(sorted.ps, r.psCore);
    r.pctMt = percentileRank(sorted.mt, r.mtCore);
    r.pctRyInv = 100 - percentileRank(sorted.ry, r.ryCore);
    r.pvi = w1 * r.pctPs + w2 * r.pctMt + w3 * r.pctRyInv;
  }

  state.rowsAll = base;
  state.rowsWindow = win;
}

// ---------- PVI Predictive Test ----------
// Spearman rank correlation (IC) between PVI and forward log price return. Because daily rows overlap
// (a 90d forward window shares 89 days with the next row), significance comes from a circular-shift
// permutation test that keeps both series' autocorrelation intact, not from the row count.
function rankVals(a) {
  const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]), r = new Array(a.length);
  for (let i = 0; i < idx.length;) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2; i = j + 1; }
  return r;
}
function spearman(x, y) {
  const n = x.length; if (n < 10) return NaN;
  const rx = rankVals(x), ry = rankVals(y), mu = (n - 1) / 2;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { const a = rx[i] - mu, b = ry[i] - mu; sxy += a * b; sxx += a * a; syy += b * b; }
  return sxy / Math.sqrt(sxx * syy);
}
function predictiveTest(x, y, h) {
  const ic = spearman(x, y);
  let ge = 0, n = 0;
  for (let s = h; s < y.length - h; s += 3) {
    const ys = y.map((_, i) => y[(i + s) % y.length]);
    if (Math.abs(spearman(x, ys)) >= Math.abs(ic)) ge++;
    n++;
  }
  return { ic, p: n ? ge / n : NaN, days: x.length, indep: Math.floor(x.length / h) };
}
function pviPredictiveTest(rows, h) {
  const pts = rows.filter((r) => !r.pviWarmup && r['fwd' + h] != null);
  return predictiveTest(pts.map((r) => r.pvi), pts.map((r) => Math.log(1 + r['fwd' + h] / 100)), h);
}

// ---------- Cycle Heat: tested buy / sell zones ----------
// Twelve indicators in three families, each turned into a causal percentile (rank vs. its own history up to
// that day), averaged per family, then averaged across families. High = hot (overbought), low = washed out.
// Families were chosen from a 27-indicator scan: over 2024-2026, 90-day mean reversion in price, the ETH/BTC
// regime and TVL/revenue trend carried the signal; P/S-style valuation and trend-following did not.
// Prices come from one source and clock (Binance daily closes) so PENDLE, ETH and BTC line up to the day.
const HEAT_BUY = 25, HEAT_SELL = 50, HEAT_MIN_OBS = 120, HEAT_HALF_LIFE = 365;
const HEAT_FAMILIES = [
  { key: 'price', name: 'Price overbought / oversold', comps: [
    ['RSI 14d', 'rsi14', (v) => v.toFixed(0)], ['Bollinger %B 20d', 'pctB', (v) => v.toFixed(2)], ['Price / 200d average', 'mayer', (v) => v.toFixed(2) + 'x'],
    ['Z-score vs 200d', 'z200', (v) => v.toFixed(1)], ['Position in 365d range', 'pos365', (v) => (v * 100).toFixed(0) + '%'], ['Drawdown from 365d high', 'dd365', (v) => (v * 100).toFixed(0) + '%']] },
  { key: 'market', name: 'ETH / BTC regime', comps: [
    ['ETH / 200d average', 'ethMayer', (v) => v.toFixed(2) + 'x'], ['BTC / 200d average', 'btcMayer', (v) => v.toFixed(2) + 'x'], ['ETH 90d return', 'eth90', (v) => fmtPct((Math.exp(v) - 1) * 100)]] },
  { key: 'fund', name: 'TVL & revenue trend', comps: [
    ['TVL / 90d average', 'tvl90', (v) => v.toFixed(2) + 'x'], ['TVL 30d change', 'tvl30', (v) => fmtPct((Math.exp(v) - 1) * 100)], ['Revenue 90d growth', 'rev90g', (v) => fmtPct((Math.exp(v) - 1) * 100)]] }
];
// Zones need several indicators flashing at once, not just a low average. An indicator "flashes" when it is in
// the bottom (oversold) or top (hot) 20% of its own history. Counts were set from 2024-2026 outcomes:
// 3+ hot was followed by a loss every time; 9+ oversold by gains about three times in four; 5-8 oversold was too early.
const FLASH_LOW = 20, FLASH_HIGH = 80, ZONE_BUY_N = 9, ZONE_WATCH_N = 5, ZONE_SELL_N = 3;
const ZONES = {
  buy: { key: 'buy', label: 'BUY ZONE', color: '#10b981', bg: 'rgba(16,185,129,0.14)', rule: `${ZONE_BUY_N}+ of 12 oversold` },
  watch: { key: 'watch', label: 'WATCH · WASHING OUT', color: '#f59e0b', bg: 'rgba(245,158,11,0.14)', rule: `${ZONE_WATCH_N}–${ZONE_BUY_N - 1} of 12 oversold` },
  neutral: { key: 'neutral', label: 'NEUTRAL', color: '#8b9ab5', bg: 'rgba(139,154,181,0.14)', rule: 'few flashing either way' },
  sell: { key: 'sell', label: 'SELL ZONE', color: '#ef4444', bg: 'rgba(239,68,68,0.14)', rule: `${ZONE_SELL_N}+ of 12 hot` }
};
// The rule above (12 indicators, 20/80 flash levels, 9 / 5 / 3 counts) was frozen on this date and must not be
// re-tuned. Signals from this date on are a true forward test; earlier ones were used to design the rule.
const RULE_LOCKED = '2026-12-17';
// Daily closes pulled from Binance. PENDLE needs history from mid-2023; the other coins go back further so
// their own zones have several cycles behind them.
const MAJOR_FEEDS = [['pendle', 'PENDLEUSDT', Date.UTC(2023, 5, 1)], ['eth', 'ETHUSDT', Date.UTC(2021, 0, 1)], ['btc', 'BTCUSDT', Date.UTC(2021, 0, 1)], ['uni', 'UNIUSDT', Date.UTC(2021, 0, 1)], ['tao', 'TAOUSDT', Date.UTC(2021, 0, 1)]];
const ZONE_COINS = [{ key: 'btc', sym: 'BTC' }, { key: 'eth', sym: 'ETH' }, { key: 'uni', sym: 'UNI' }, { key: 'tao', sym: 'TAO' }];
// Out-of-sample test of the zones (research run 2026-12-17): 55 Binance coins never used to build or choose any rule.
// Local top/bottom = extreme close within 30 days either side; caught = zone on within 7 days; chance = same zone
// series shifted in time. follow = share of signals followed by that turn within 30 days; move = median further move.
const MASKED_TEST = {
  run: '2026-12-17', coins: 55,
  bottom: { other: [397, 1078], chance: 21, follow: 54, move: -21 },
  top: { other: [647, 1095], chance: 37, follow: 60, move: 27 }
};
// Round trips: buy the first day in the buy zone, hold, sell the first day in the sell zone.
function zoneRoundTrips(rows) {
  const trips = []; let pos = null;
  const close = (i, open) => { const seg = rows.slice(pos, i + 1), a = rows[pos], b = rows[i]; trips.push({ buyDate: a.date, buyPrice: a.price, sellDate: b.date, sellPrice: b.price, ret: ((b.price / a.price) - 1) * 100, worst: ((Math.min(...seg.map((r) => r.price)) / a.price) - 1) * 100, days: i - pos, open, forward: a.date >= RULE_LOCKED }); };
  rows.forEach((r, i) => { if (pos == null) { if (r.zone === 'buy') pos = i; } else if (r.zone === 'sell') { close(i, false); pos = null; } });
  if (pos != null) close(rows.length - 1, true);
  return trips;
}
// Local bottoms / tops: the lowest / highest close within PIVOT_DAYS either side. They are only known in
// hindsight (the last PIVOT_DAYS can't be judged yet) and are used to score the zones, never to trigger them.
const PIVOT_DAYS = 30;
function zonePivots(rows) {
  const out = [];
  for (let i = PIVOT_DAYS; i + PIVOT_DAYS < rows.length; i++) {
    const seg = rows.slice(i - PIVOT_DAYS, i + PIVOT_DAYS + 1).map((r) => r.price), r = rows[i];
    const type = r.price === Math.min(...seg) ? 'bottom' : r.price === Math.max(...seg) ? 'top' : null;
    if (!type) continue;
    const want = type === 'bottom' ? 'buy' : 'sell';
    const near = rows.slice(Math.max(0, i - 7), i + 8).some((x) => x.zone === want);
    // First day the matching zone flashed in this run-up (walk back, allowing gaps of up to 20 days).
    let first = null, gap = 0;
    const floor = Math.max(out.length ? out[out.length - 1].i + 1 : 0, i - 120); // never reach back past the previous top / bottom
    for (let j = i; j >= floor && gap <= 20; j--) { if (rows[j].zone === want) { first = j; gap = 0; } else gap++; }
    out.push({ i, type, date: r.date, price: r.price, lights: type === 'bottom' ? r.nLow : r.nHigh, caught: near, firstDate: first != null ? rows[first].date : null, firstPrice: first != null ? rows[first].price : null, lead: first != null ? i - first : null });
  }
  return out;
}
const zoneOf = (nLow, nHigh) => (nHigh >= ZONE_SELL_N ? ZONES.sell : nLow >= ZONE_BUY_N ? ZONES.buy : nLow >= ZONE_WATCH_N ? ZONES.watch : ZONES.neutral);
function computeHeat() {
  const ds = state.rawDataset, mj = ds?.majors;
  state.heat = null;
  if (!mj?.pendle?.length || !mj?.eth?.length || !mj?.btc?.length || !state.rowsAll.length) return;
  const lastDate = state.rowsAll[state.rowsAll.length - 1].date; // last complete day in the fundamentals feed
  const P = mj.pendle.filter((r) => r[0] <= lastDate), E = new Map(mj.eth), B = new Map(mj.btc);
  const fund = new Map(state.rowsAll.map((r) => [r.date, r]));
  const D = P.map((r) => r[0]), p = P.map((r) => r[1]), n = D.length, start = D.findIndex((d) => d >= MIN_DATE);
  if (start < 0 || n - start < HEAT_MIN_OBS + 30) return;
  const e = D.map((d) => E.get(d) ?? null), b = D.map((d) => B.get(d) ?? null);
  // Fundamentals occasionally miss a day; carry the last value forward so one gap cannot blank a 90-day average.
  const carry = (key) => { let last = null; return D.map((d) => { const v = fund.get(d)?.[key]; if (v != null) last = v; return d >= MIN_DATE ? last : null; }); };
  const tvl = carry('tvl'), rev = carry('revRun'), lp = p.map(Math.log);
  const sma = (a, i, w) => { if (i < w - 1) return null; let t = 0; for (let j = i - w + 1; j <= i; j++) { if (a[j] == null) return null; t += a[j]; } return t / w; };
  const sdev = (a, i, w) => { const m = sma(a, i, w); if (m == null) return null; let t = 0; for (let j = i - w + 1; j <= i; j++) t += (a[j] - m) ** 2; return Math.sqrt(t / w); };
  const roc = (a, i, h) => (i >= h && a[i] != null && a[i - h] != null && a[i - h] > 0 ? Math.log(a[i] / a[i - h]) : null);
  const ratio = (a, i, w) => { const m = sma(a, i, w); return m ? a[i] / m : null; };
  const ext = (a, i, w, fn) => fn(...a.slice(Math.max(0, i - w + 1), i + 1));
  const rsi = (() => { const o = new Array(n).fill(null); let g = 0, l = 0; for (let i = 1; i < n; i++) { const c = p[i] - p[i - 1], u = Math.max(c, 0), d = Math.max(-c, 0); if (i <= 14) { g += u / 14; l += d / 14; } else { g = (g * 13 + u) / 14; l = (l * 13 + d) / 14; } if (i >= 14) o[i] = 100 - 100 / (1 + g / (l || 1e-12)); } return o; })();
  const raw = {
    rsi14: (i) => rsi[i],
    pctB: (i) => { const m = sma(p, i, 20), sd = sdev(p, i, 20); return m && sd ? (p[i] - (m - 2 * sd)) / (4 * sd) : null; },
    mayer: (i) => ratio(p, i, 200),
    z200: (i) => { const m = sma(lp, i, 200), sd = sdev(lp, i, 200); return m != null && sd ? (lp[i] - m) / sd : null; },
    pos365: (i) => { if (i < 180) return null; const lo = Math.log(ext(p, i, 365, Math.min)), hi = Math.log(ext(p, i, 365, Math.max)); return (lp[i] - lo) / ((hi - lo) || 1); },
    dd365: (i) => (i < 180 ? null : p[i] / ext(p, i, 365, Math.max) - 1),
    ethMayer: (i) => ratio(e, i, 200), btcMayer: (i) => ratio(b, i, 200), eth90: (i) => roc(e, i, 90),
    tvl90: (i) => ratio(tvl, i, 90), tvl30: (i) => roc(tvl, i, 30), rev90g: (i) => roc(rev, i, 90)
  };
  // Causal percentile: rank each value against its own history up to that day (needs HEAT_MIN_OBS days first).
  const val = {}, pct = {};
  for (const k of Object.keys(raw)) {
    const v = D.map((_, i) => (i >= start ? raw[k](i) : null)), sorted = [], o = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      if (v[i] == null || !isFinite(v[i])) continue;
      let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < v[i]) lo = m + 1; else hi = m; }
      sorted.splice(lo, 0, v[i]);
      if (sorted.length >= HEAT_MIN_OBS) o[i] = ((lo + 0.5) / sorted.length) * 100;
    }
    val[k] = v; pct[k] = o;
  }
  const rows = [];
  for (let i = start; i < n; i++) {
    const fam = {}; let ok = true;
    for (const f of HEAT_FAMILIES) { let t = 0; for (const c of f.comps) { const x = pct[c[1]][i]; if (x == null) { ok = false; break; } t += x; } if (!ok) break; fam[f.key] = t / f.comps.length; }
    if (!ok) continue;
    const fwd = (h) => (i + h < n ? ((p[i + h] / p[i]) - 1) * 100 : null);
    const ks = Object.keys(raw), nLow = ks.filter((k) => pct[k][i] < FLASH_LOW).length, nHigh = ks.filter((k) => pct[k][i] > FLASH_HIGH).length;
    rows.push({
      nLow, nHigh, zone: zoneOf(nLow, nHigh).key, btcM: sma(b, i, 200) ? b[i] / sma(b, i, 200) : null,
      date: D[i], price: p[i], eth: e[i], btc: b[i], fam, heat: (fam.price + fam.market + fam.fund) / 3,
      fwd30: fwd(30), fwd90: fwd(90), dip90: i + 90 < n ? (Math.min(...p.slice(i, i + 91)) / p[i] - 1) * 100 : null,
      ret14: i >= 14 ? ((p[i] / p[i - 14]) - 1) * 100 : null,
      comps: Object.fromEntries(Object.keys(raw).map((k) => [k, { v: val[k][i], pct: pct[k][i] }]))
    });
  }
  if (!rows.length) return;
  const i = n - 1;
  state.heat = { rows, pivots: zonePivots(rows), staleDays: Math.round((Date.parse(lastDate) - Date.parse(rows[rows.length - 1].date)) / 86400000), levels: { sma20: sma(p, i, 20), sma50: sma(p, i, 50), sma200: sma(p, i, 200), hi365: ext(p, i, 365, Math.max), lo365: ext(p, i, 365, Math.min), ethSma200: sma(e, i, 200), btcSma200: sma(b, i, 200) } };
}
// The same confluence rule for other coins, in the form it was cross-tested: the 6 price indicators plus the
// ETH / BTC backdrop ones that are not the coin itself (no TVL / revenue). Counts keep the locked proportions:
// buy at 75% of indicators oversold, sell at 25% hot. Percentiles are causal (each day ranked on its own past).
let coinZoneCache = {};
function computeCoinZones(key) {
  const mj = state.rawDataset?.majors, src = mj?.[key];
  if (!src?.length || !mj?.eth?.length || !mj?.btc?.length || !state.rowsAll.length) return null;
  const lastDate = state.rowsAll[state.rowsAll.length - 1].date, ck = `${key}|${src.length}|${lastDate}`;
  if (coinZoneCache[key]?.ck === ck) return coinZoneCache[key];
  const P = src.filter((r) => r[0] <= lastDate), E = new Map(mj.eth), B = new Map(mj.btc);
  const D = P.map((r) => r[0]), p = P.map((r) => r[1]), n = D.length, lp = p.map(Math.log);
  const e = D.map((d) => E.get(d) ?? null), b = D.map((d) => B.get(d) ?? null);
  const sma = (a, i, w) => { if (i < w - 1) return null; let t = 0; for (let j = i - w + 1; j <= i; j++) { if (a[j] == null) return null; t += a[j]; } return t / w; };
  const sdev = (a, i, w) => { const m = sma(a, i, w); if (m == null) return null; let t = 0; for (let j = i - w + 1; j <= i; j++) t += (a[j] - m) ** 2; return Math.sqrt(t / w); };
  const roc = (a, i, h) => (i >= h && a[i] != null && a[i - h] != null && a[i - h] > 0 ? Math.log(a[i] / a[i - h]) : null);
  const ratio = (a, i, w) => { const m = sma(a, i, w); return m ? a[i] / m : null; };
  const ext = (a, i, w, fn) => fn(...a.slice(Math.max(0, i - w + 1), i + 1));
  const rsi = (() => { const o = new Array(n).fill(null); let g = 0, l = 0; for (let i = 1; i < n; i++) { const c = p[i] - p[i - 1], u = Math.max(c, 0), d = Math.max(-c, 0); if (i <= 14) { g += u / 14; l += d / 14; } else { g = (g * 13 + u) / 14; l = (l * 13 + d) / 14; } if (i >= 14) o[i] = 100 - 100 / (1 + g / (l || 1e-12)); } return o; })();
  const raw = [
    ['RSI 14d', (i) => rsi[i]],
    ['Bollinger %B 20d', (i) => { const m = sma(p, i, 20), sd = sdev(p, i, 20); return m && sd ? (p[i] - (m - 2 * sd)) / (4 * sd) : null; }],
    ['Price / 200d average', (i) => ratio(p, i, 200)],
    ['Z-score vs 200d', (i) => { const m = sma(lp, i, 200), sd = sdev(lp, i, 200); return m != null && sd ? (lp[i] - m) / sd : null; }],
    ['Position in 365d range', (i) => { if (i < 180) return null; const lo = Math.log(ext(p, i, 365, Math.min)), hi = Math.log(ext(p, i, 365, Math.max)); return (lp[i] - lo) / ((hi - lo) || 1); }],
    ['Drawdown from 365d high', (i) => (i < 180 ? null : p[i] / ext(p, i, 365, Math.max) - 1)]
  ];
  if (key !== 'btc') raw.push(['BTC / 200d average', (i) => ratio(b, i, 200)]);
  if (key !== 'btc' && key !== 'eth') raw.push(['ETH / 200d average', (i) => ratio(e, i, 200)], ['ETH 90d return', (i) => roc(e, i, 90)]);
  if (key === 'eth') raw.push(['BTC 90d return', (i) => roc(b, i, 90)]);
  const K = raw.length, buyN = Math.ceil(K * 0.75), sellN = Math.ceil(K * 0.25), watchN = Math.ceil(K * 5 / 12);
  const pct = raw.map(([, f]) => {
    const sorted = [], o = new Array(n).fill(null);
    for (let i = 0; i < n; i++) {
      const v = f(i); if (v == null || !isFinite(v)) continue;
      let lo = 0, hi = sorted.length; while (lo < hi) { const m = (lo + hi) >> 1; if (sorted[m] < v) lo = m + 1; else hi = m; }
      sorted.splice(lo, 0, v);
      if (sorted.length >= HEAT_MIN_OBS) o[i] = ((lo + 0.5) / sorted.length) * 100;
    }
    return o;
  });
  const rows = [];
  for (let i = 0; i < n; i++) {
    if (pct.some((c) => c[i] == null)) continue;
    const nLow = pct.filter((c) => c[i] < FLASH_LOW).length, nHigh = pct.filter((c) => c[i] > FLASH_HIGH).length;
    rows.push({ date: D[i], price: p[i], sma200: sma(p, i, 200), nLow, nHigh, zone: nHigh >= sellN ? 'sell' : nLow >= buyN ? 'buy' : nLow >= watchN ? 'watch' : 'neutral', fwd90: i + 90 < n ? ((p[i + 90] / p[i]) - 1) * 100 : null });
  }
  if (rows.length < 60) return null;
  return (coinZoneCache[key] = { ck, rows, pivots: zonePivots(rows), K, buyN, sellN, watchN, names: raw.map((r) => r[0]) });
}
function renderCoinZones() {
  const coin = ZONE_COINS.find((c) => c.key === state.zoneCoin) || ZONE_COINS[0], h = computeCoinZones(coin.key);
  document.getElementById('coin-tabs').innerHTML = ZONE_COINS.map((c) => `<button data-coin="${c.key}" class="px-3 py-1 rounded-md text-xs font-medium border ${c.key === coin.key ? 'bg-[var(--foreground)] text-[var(--background)] border-[var(--foreground)]' : 'border-[var(--border)] text-[var(--muted-foreground)]'}">${c.sym}</button>`).join('');
  const body = document.getElementById('coin-body'), empty = document.getElementById('coin-empty');
  body.classList.toggle('hidden', !h); empty.classList.toggle('hidden', Boolean(h));
  if (!h) { empty.textContent = `${coin.sym} prices are not loaded yet. They arrive with the next data refresh (hourly), or press Refresh.`; return; }
  const all = h.rows, rows = state.tfDays >= 9000 ? all : all.slice(-state.tfDays), cur = all[all.length - 1], z = ZONES[cur.zone];
  // BTC and ETH trended up over the test period: there the zones lost to holding (BTC 0.34x vs 3.84x) and the
  // 200-day trend rule won (7.2x, ETH 9.5x), so for them the action is the trend rule and the zones are context only.
  const trendCoin = coin.key === 'btc' || coin.key === 'eth', above = cur.sma200 != null && cur.price > cur.sma200;
  const pill = document.getElementById('coin-pill');
  if (trendCoin) { pill.textContent = above ? 'HOLD · ABOVE 200-DAY AVG' : 'OUT · BELOW 200-DAY AVG'; pill.style.color = above ? '#10b981' : '#ef4444'; pill.style.background = above ? 'rgba(16,185,129,0.14)' : 'rgba(239,68,68,0.14)'; }
  else { pill.textContent = z.label; pill.style.color = z.color; pill.style.background = z.bg; }
  document.getElementById('coin-now').innerHTML = `<strong class="text-[var(--foreground)]">${coin.sym} ${fmtPrice(cur.price)}</strong> on ${cur.date}: ${cur.nLow} of ${h.K} indicators oversold, ${cur.nHigh} hot. Buy zone needs ${h.buyN}+ oversold, sell zone ${h.sellN}+ hot.` + (trendCoin ? ` <strong class="text-[var(--foreground)]">For ${coin.sym}, use the 200-day trend rule instead:</strong> hold while the price closes above its 200-day average (${fmtAxisPrice(cur.sma200)}, dashed line), be out below it. Price is ${fmtPct(((cur.price / cur.sma200) - 1) * 100)} vs the average.` : '');
  const trendCol = (r) => (r.sma200 != null && r.price > r.sma200 ? '#10b981' : '#ef4444');
  const readout = (r) => {
    const rz = ZONES[r.zone], f = r.fwd90 != null ? ` · next 90 days ${fmtPct(r.fwd90)}` : '';
    document.getElementById('coin-hover-val').innerHTML = trendCoin
      ? `${r.date}: ${fmtPrice(r.price)} · <span style="color:${trendCol(r)}">${r.price > r.sma200 ? 'HOLD · above' : 'OUT · below'} 200-day avg ${fmtAxisPrice(r.sma200)}</span> · zones read ${rz.label.split(' · ')[0].toLowerCase()}${f}`
      : `${r.date}: ${fmtPrice(r.price)} · <span style="color:${rz.color}">${rz.label}</span> · ${r.nLow} oversold, ${r.nHigh} hot${f}`;
  };
  document.getElementById('coin-legend').innerHTML = trendCoin
    ? `Price coloured by the 200-day trend rule: <span style="color:#10b981">green = hold</span> (close above the 200-day average), <span style="color:#ef4444">red = out</span> (below it). Dashed line = 200-day average.`
    : 'Price coloured by zone: <span style="color:#10b981">buy</span> · <span style="color:#f59e0b">watch</span> · <span style="color:#8b9ab5">neutral</span> · <span style="color:#ef4444">sell</span>. ▲ ▼ = real local bottoms / tops (filled = zone caught it). Green bars = indicators oversold.';
  readout(cur);
  const off = all.length - rows.length;
  renderDualChart('chart-coin', {
    data: rows, height: 320, leftFmt: fmtAxisPrice, leftLog: state.zoneLogPrice, rightMin: 0, rightMax: h.K * 3, rightFmt: (v) => (v <= h.K ? v.toFixed(0) : ''),
    leftSeries: [{ accessor: (r) => r.price, color: ZONES.neutral.color, width: 2.6, colorFn: trendCoin ? trendCol : (r) => ZONES[r.zone].color }].concat(trendCoin ? [{ accessor: (r) => r.sma200, color: '#e5e7eb', width: 1.2, dash: '5 4' }] : []),
    markers: trendCoin ? [] : h.pivots.filter((v) => v.i >= off).map((v) => ({ index: v.i - off, value: v.price, dir: v.type === 'bottom' ? 'up' : 'down', stroke: v.type === 'bottom' ? ZONES.buy.color : ZONES.sell.color, fill: v.caught ? (v.type === 'bottom' ? ZONES.buy.color : ZONES.sell.color) : 'var(--card)' })),
    rightSeries: trendCoin ? undefined : [{ accessor: (r) => r.nLow, color: '#10b981', type: 'bars' }],
    onHover: readout, onLeave: () => readout(cur)
  });
  const side = (type) => { const pv = h.pivots.filter((v) => v.type === type); return `${pv.filter((v) => v.caught).length} of ${pv.length}`; };
  const share = (zk) => Math.round((all.filter((r) => r.zone === zk).length / all.length) * 100);
  if (trendCoin) {
    let sw = 0; for (let k = 1; k < all.length; k++) if ((all[k].price > all[k].sma200) !== (all[k - 1].price > all[k - 1].sma200)) sw++;
    document.getElementById('coin-note').innerHTML = `Why the trend rule for ${coin.sym}: from 2018 to 2026, holding only while above the 200-day average turned 1 into ${coin.key === 'btc' ? '7.2×' : '9.5×'}, against ${coin.key === 'btc' ? '3.84×' : '1.60×'} for holding and ${coin.key === 'btc' ? '0.34×' : '0.42×'} for buying in the buy zone and selling in the sell zone. Its zones are price-only and stay "hot" for months in an uptrend, so they sold far too early. The rule switches about ${Math.round(sw / Math.max(1, all.length / 365))} times a year here; expect some whipsaws around the line.`;
    return;
  }
  document.getElementById('coin-note').innerHTML = `Since ${all[0].date}: sell zone was on at <strong style="color:${ZONES.sell.color}">${side('top')} local tops</strong>, buy zone at <strong style="color:${ZONES.buy.color}">${side('bottom')} local bottoms</strong>. For scale: the sell zone is on ${share('sell')}% of days and the buy zone ${share('buy')}%, so a zone that is on often catches more turns by default. Uses ${h.K} indicators: ${h.names.join(', ')}. No TVL or revenue here, so this is a price-and-market read only.${trendCoin ? ` On ${coin.sym}, buying in the buy zone and selling in the sell zone turned 1 into ${coin.key === 'btc' ? '0.34×' : '0.42×'} from 2018 to 2026, against ${coin.key === 'btc' ? '3.84×' : '1.60×'} for holding and ${coin.key === 'btc' ? '7.2×' : '9.5×'} for the 200-day trend rule. In an uptrend the price indicators stay hot for months, so red here means stretched, not sell.` : ''}${coin.key === 'tao' ? ' TAO has a short history and was not part of the 8-token test above.' : ''}`;
}
// Entry / exit checklist from the 2026-12-17 cross-coin research (docs/entry-exit-guide.md).
// Entry: a buy zone in the last 60 days, then a close above the prior 20-day high, while BTC is above its 200-day average.
// Exit ladder once a sell zone has flashed: 1/3 on the flash, 1/3 on the first close below the 20-day average,
// 1/3 when the price closes 15% below its highest close since the flash.
// Round trips under the guide rule: buy zone, then a close above the prior 20-day high within 60 days while BTC is above
// its 200-day average; after the next sell zone, sell a third on the flash, a third on the first close below the
// 20-day average and the rest 15% below the high since the flash. Sell price = average of the three.
function guideTrades(all) {
  const p = all.map((r) => r.price), out = []; let lastEp = -99, armed = null, pos = null;
  const sma20 = (i) => (i >= 19 ? p.slice(i - 19, i + 1).reduce((a, b) => a + b, 0) / 20 : null);
  for (let i = 0; i < all.length; i++) {
    const z = all[i].zone;
    if (!pos) {
      if (z === 'buy') { if (i - lastEp > 20) armed = i; lastEp = i; }
      if (armed != null && i - armed > 60) armed = null;
      if (armed != null && i >= 20 && p[i] > Math.max(...p.slice(i - 20, i)) && all[i].btcM > 1) { pos = { i, legs: [], peak: p[i], sell: false }; armed = null; }
    } else {
      pos.peak = Math.max(pos.peak, p[i]);
      if (z === 'sell' && !pos.sell) { pos.sell = true; pos.legs.push(p[i]); pos.peakS = p[i]; }
      if (pos.sell) pos.peakS = Math.max(pos.peakS, p[i]);
      if (pos.sell && pos.legs.length === 1 && sma20(i) != null && p[i] < sma20(i)) pos.legs.push(p[i]);
      else if (pos.sell && pos.legs.length === 2 && p[i] < pos.peakS * 0.85) pos.legs.push(p[i]);
      if (pos.legs.length === 3) {
        const sp = pos.legs.reduce((a, b) => a + b, 0) / 3;
        out.push({ buyDate: all[pos.i].date, buyPrice: p[pos.i], sellDate: all[i].date, sellPrice: sp, ret: (sp / p[pos.i] - 1) * 100, days: i - pos.i, worst: (Math.min(...p.slice(pos.i, i + 1)) / p[pos.i] - 1) * 100 });
        pos = null;
      }
    }
  }
  if (pos) { const i = all.length - 1; out.push({ buyDate: all[pos.i].date, buyPrice: p[pos.i], sellDate: all[i].date, sellPrice: p[i], ret: (p[i] / p[pos.i] - 1) * 100, days: i - pos.i, worst: (Math.min(...p.slice(pos.i)) / p[pos.i] - 1) * 100, open: true }); }
  return out;
}
function pendleAction(h) {
  if (!h) return null;
  const all = h.rows, lv = h.levels, n = all.length, i = n - 1, p = all.map((r) => r.price), cur = all[i];
  let ep = null, last = -99; for (let k = 0; k < n; k++) if (all[k].zone === 'buy') { if (k - last > 20) ep = k; last = k; }
  const armed = ep != null && i - ep <= 60, hi20 = Math.max(...p.slice(i - 20, i)), btcOk = cur.btc > lv.btcSma200, brk = cur.price > hi20;
  let sell = null; for (let k = n - 1; k >= 0 && k >= n - 365; k--) { if (all[k].zone === 'buy') break; if (all[k].zone === 'sell') sell = k; }
  const need = [];
  if (!brk) need.push(`a close above ${fmtPrice(hi20)} (${fmtPct(((hi20 / cur.price) - 1) * 100)})`);
  if (!btcOk) need.push(`BTC back above its 200-day average (${fmtAxisPrice(lv.btcSma200)}, now ${fmtPct(((cur.btc / lv.btcSma200) - 1) * 100)})`);
  let v;
  if (sell != null) v = { label: 'SELL · EXIT LADDER ON', color: '#ef4444', bg: 'rgba(239,68,68,0.14)', text: `The sell zone flashed on ${all[sell].date}. Follow the exit ladder: sell in thirds.` };
  else if (armed && brk && btcOk) v = { label: 'ENTER · ALL 3 ENTRY STEPS MET', color: '#10b981', bg: 'rgba(16,185,129,0.14)', text: 'Buy zone, 20-day breakout and BTC above its 200-day average are all in place.' };
  else if (armed) v = { label: 'WAIT · BUY ZONE, NOT CONFIRMED', color: '#f59e0b', bg: 'rgba(245,158,11,0.14)', text: `PENDLE is in a buy zone, which means cheap, not that it has bottomed. Buying the first buy-zone day lost money on most coins tested. Enter after ${need.join(' and ')}.` };
  else v = { label: 'HOLD · NO SETUP', color: '#8b9ab5', bg: 'rgba(139,154,181,0.14)', text: 'No buy-zone setup and no sell zone. Nothing to do.' };
  return { ...v, ep, armed, hi20, brk, btcOk, sell };
}
function renderGuide(all, lv) {
  const n = all.length, i = n - 1, p = all.map((r) => r.price), cur = all[i];
  let ep = null, last = -99; for (let k = 0; k < n; k++) if (all[k].zone === 'buy') { if (k - last > 20) ep = k; last = k; }
  const armed = ep != null && i - ep <= 60, hi20 = Math.max(...p.slice(i - 20, i)), sma20 = p.slice(i - 19).reduce((a, b) => a + b, 0) / 20;
  const btcOk = cur.btc > lv.btcSma200, brk = cur.price > hi20;
  let sell = null; for (let k = n - 1; k >= 0 && k >= n - 365; k--) { if (all[k].zone === 'buy') break; if (all[k].zone === 'sell') sell = k; }
  const peak = sell != null ? Math.max(...p.slice(sell)) : null;
  const step = (ok, t, d) => `<li class="flex gap-2"><span class="mt-0.5 w-4 shrink-0 font-bold" style="color:${ok ? '#10b981' : 'var(--muted-foreground)'}">${ok ? '✓' : '○'}</span><span><span class="text-[var(--foreground)] font-medium">${t}</span> <span class="text-[var(--muted-foreground)]">${d}</span></span></li>`;
  const verdict = armed && brk && btcOk ? ['ENTER', '#10b981'] : armed ? ['WAIT', '#f59e0b'] : ['NO SETUP', 'var(--muted-foreground)'];
  document.getElementById('guide-entry').innerHTML = `<div class="flex items-center justify-between"><h3 class="font-semibold text-sm">Bottom entry</h3><span class="text-xs font-semibold" style="color:${verdict[1]}">${verdict[0]}</span></div><ol class="space-y-1.5 mt-2">` +
    step(armed, '1. Buy zone flashed in the last 60 days.', ep != null ? `Last started ${all[ep].date}${armed ? `, ${60 - (i - ep)} days left` : ', expired'}.` : 'None yet.') +
    step(brk, '2. Close above the highest close of the prior 20 days.', `Trigger ${fmtPrice(hi20)}, ${fmtPct(((hi20 / cur.price) - 1) * 100)} from ${fmtPrice(cur.price)}.`) +
    step(btcOk, '3. BTC above its 200-day average.', `BTC ${fmtAxisPrice(cur.btc)} vs ${fmtAxisPrice(lv.btcSma200)} (${fmtPct(((cur.btc / lv.btcSma200) - 1) * 100)}).`) + '</ol>';
  const s1 = sell != null, s2 = s1 && p.slice(sell).some((v, k) => k + sell >= 19 && v < p.slice(k + sell - 19, k + sell + 1).reduce((a, b) => a + b, 0) / 20), s3 = s1 && cur.price < peak * 0.85;
  document.getElementById('guide-exit').innerHTML = `<div class="flex items-center justify-between"><h3 class="font-semibold text-sm">Top exit (sell in thirds)</h3><span class="text-xs font-semibold" style="color:${s1 ? '#ef4444' : 'var(--muted-foreground)'}">${s1 ? 'SELLING' : 'HOLD'}</span></div><ol class="space-y-1.5 mt-2">` +
    step(s1, '1. Sell zone flashes: sell 1/3.', s1 ? `Flashed ${all[sell].date} at ${fmtPrice(p[sell])}.` : 'Not since the last buy zone.') +
    step(s2, '2. First close below the 20-day average: sell 1/3.', `20-day average now ${fmtPrice(sma20)}.`) +
    step(s3, '3. Close 15% below the high since the flash: sell the rest.', s1 ? `Stop ${fmtPrice(peak * 0.85)}.` : 'Armed after step 1.') + '</ol>';
}
// Market breadth (share of 64 liquid coins above their own 200-day average, from the hourly feed) and the
// buy-back plan from the 2026-12-17 research. Thrust = breadth up 15+ points from its lowest of the prior 20 days:
// the strongest single entry confirmation tested (+15% median 90 days, ~61% winners on unseen coins).
const THRUST_PTS = 0.15;
function renderBreadthPlan(all) {
  const B = (state.rawDataset?.breadth || []).filter((r) => r[0] >= all[0].date);
  const box = document.getElementById('breadth-body'), none = document.getElementById('breadth-empty');
  box.classList.toggle('hidden', B.length < 30); none.classList.toggle('hidden', B.length >= 30);
  if (B.length < 30) return;
  const px = new Map(all.map((r) => [r.date, r.price]));
  const rows = B.map(([date, b, n], i) => {
    const prior = B.slice(Math.max(0, i - 20), i).map((x) => x[1]), lo = prior.length ? Math.min(...prior) : null;
    return { date, b, n, lo20: lo, thrust: lo != null && b - lo > THRUST_PTS, price: px.get(date) ?? null };
  });
  let lastT = -99; const starts = []; rows.forEach((r, i) => { if (r.thrust) { if (i - lastT > 20) starts.push(i); lastT = i; } });
  const cur = rows[rows.length - 1], need = cur.lo20 + THRUST_PTS, recent = starts.length && rows.length - 1 - starts[starts.length - 1] <= 20 ? rows[starts[starts.length - 1]] : null;
  const view = state.tfDays >= 9000 ? rows : rows.slice(-state.tfDays), off = rows.length - view.length;
  const status = recent
    ? `<span class="font-semibold text-[#10b981]">Thrust on ${recent.date}.</span> Breadth jumped from ${(recent.lo20 * 100).toFixed(0)}% to ${(recent.b * 100).toFixed(0)}%: early sign of a V-shaped turn. If you want insurance against a V, this is the trigger to buy back.`
    : `<span class="font-semibold text-[var(--foreground)]">No thrust.</span> A thrust needs breadth at ${(need * 100).toFixed(0)}% or more (20-day low ${(cur.lo20 * 100).toFixed(0)}% + 15 points).`;
  document.getElementById('breadth-now').innerHTML = `<span class="text-2xl font-bold tabular-nums" style="color:${cur.b < 0.1 ? '#10b981' : cur.b > 0.85 ? '#ef4444' : 'var(--foreground)'}">${(cur.b * 100).toFixed(0)}%</span> <span class="text-[var(--muted-foreground)]">of ${cur.n} coins above their 200-day average on ${cur.date}.</span> ${status}`;
  const readout = (r) => { document.getElementById('breadth-hover').innerHTML = `${r.date}: breadth ${(r.b * 100).toFixed(0)}%${r.thrust ? ' · <span style="color:#10b981">thrust</span>' : ''}${r.price != null ? ` · PENDLE ${fmtPrice(r.price)}` : ''}`; };
  readout(cur);
  renderDualChart('chart-breadth', {
    data: view, height: 220, leftMin: 0, leftMax: 100, leftFmt: (v) => v.toFixed(0) + '%', rightLog: true, rightFmt: fmtPrice,
    bands: [{ from: 0, to: 10, fill: 'rgba(16,185,129,0.10)', label: 'Washed out < 10%', labelColor: '#10b981' }, { from: 85, to: 100, fill: 'rgba(239,68,68,0.10)', label: 'Euphoric > 85%', labelColor: '#ef4444' }],
    leftSeries: [{ accessor: (r) => r.b * 100, color: '#a78bfa', width: 2 }],
    rightSeries: [{ accessor: (r) => r.price, color: '#38bdf8', width: 1.3 }],
    markers: starts.filter((i) => i >= off).map((i) => ({ index: i - off, value: rows[i].b * 100, dir: 'up', stroke: '#10b981', fill: '#10b981' })),
    onHover: readout, onLeave: () => readout(cur)
  });
  // Buy-back plan: sell part, buy back a third at -20 / -35 / -50% from the sale price, the rest on the checklist
  // ENTER (20-day breakout + BTC above its 200-day average), or sooner on a breadth thrust.
  const inp = document.getElementById('plan-sale');
  if (!inp.value) inp.value = (Number(localStorage.getItem('pendle_plan_sale')) || all[all.length - 1].price).toFixed(4);
  const sale = Number(inp.value) || all[all.length - 1].price, now = all[all.length - 1].price;
  const act = pendleAction(state.heat);
  const leg = (t, lvl, d) => `<tr><td class="py-1.5 pr-3">${t}</td><td class="py-1.5 px-2.5 text-right font-semibold">${lvl}</td><td class="py-1.5 pl-2.5 text-[var(--muted-foreground)]">${d}</td></tr>`;
  const lvl = (f) => { const v = sale * f; return [fmtPrice(v), now <= v ? '<span class="text-[#10b981] font-medium">at or below now</span>' : `${fmtPct(((v / now) - 1) * 100)} from now`]; };
  const [l1, d1] = lvl(0.8), [l2, d2] = lvl(0.65), [l3, d3] = lvl(0.5);
  document.getElementById('plan-tbody').innerHTML =
    leg('Buy back 1/3', l1, `−20% from sale · ${d1}`) + leg('Buy back 1/3', l2, `−35% from sale · ${d2}`) + leg('Buy back 1/3', l3, `−50% from sale · ${d3}`) +
    leg('Anything not yet bought', act?.label?.startsWith('ENTER') ? '<span class="text-[#10b981]">NOW</span>' : `close &gt; ${fmtPrice(act?.hi20)}`, `when the checklist says ENTER (also needs BTC above its 200-day average).${recent ? ' <span class="text-[#10b981]">Breadth thrust now: optional V insurance.</span>' : ' Optional V insurance: buy on a breadth thrust.'}`);
}
// Recency-weighted quantile: a day one HEAT_HALF_LIFE ago counts half as much as today.
function weightedQuantile(pairs, q) {
  const s = [...pairs].sort((a, b) => a[0] - b[0]), tot = s.reduce((t, x) => t + x[1], 0);
  let c = 0; for (const [v, w] of s) { c += w; if (c >= q * tot) return v; }
  return s.length ? s[s.length - 1][0] : null;
}
function zoneStats(rows, pred) {
  const lastT = Date.parse(rows[rows.length - 1].date);
  const m = rows.filter((r) => pred(r) && r.fwd90 != null).map((r) => ({ r, w: Math.pow(0.5, (lastT - Date.parse(r.date)) / 86400000 / HEAT_HALF_LIFE) }));
  if (m.length < 5) return { days: m.length };
  let episodes = 0, last = -Infinity;
  for (const { r } of m) { const t = Date.parse(r.date) / 86400000; if (t - last > 30) episodes++; last = t; }
  const wSum = m.reduce((t, x) => t + x.w, 0);
  return {
    days: m.length, episodes,
    med30: weightedQuantile(m.map((x) => [x.r.fwd30, x.w]), 0.5), med90: weightedQuantile(m.map((x) => [x.r.fwd90, x.w]), 0.5),
    win90: (m.reduce((t, x) => t + (x.r.fwd90 > 0 ? x.w : 0), 0) / wSum) * 100, dip90: weightedQuantile(m.map((x) => [x.r.dip90, x.w]), 0.5)
  };
}

function getCliffSummary() {
  const raw = state.rawDataset?.marketsEth || [];
  const refMs = Date.parse((state.rawDataset?.fetchedAt || new Date().toISOString()).slice(0, 10) + 'T00:00:00Z');
  let totalLiq = 0, liq30 = 0, liq90 = 0;
  const byExp = new Map();
  const pools = raw.map(([name, proto, expiry, liq, vol, imp, und]) => {
    const daysLeft = Math.max(0, Math.round((Date.parse(expiry + 'T00:00:00Z') - refMs) / 86400000));
    totalLiq += liq;
    if (daysLeft <= 30) liq30 += liq;
    if (daysLeft <= 90) liq90 += liq;
    const g = byExp.get(expiry) || { expiry, daysLeft, liq: 0, count: 0, topPool: name, topLiq: liq };
    g.liq += liq; g.count += 1;
    if (liq > g.topLiq) { g.topPool = name; g.topLiq = liq; }
    byExp.set(expiry, g);
    return { name, proto, expiry, liq, vol, imp, und, daysLeft };
  });
  const cliffs = Array.from(byExp.values()).sort((a, b) => a.expiry.localeCompare(b.expiry));
  let run = 0;
  for (const c of cliffs) { run += c.liq; c.cumPct = totalLiq ? (run / totalLiq) * 100 : 0; c.sharePct = totalLiq ? (c.liq / totalLiq) * 100 : 0; }
  const peakCliff = cliffs.length ? [...cliffs].sort((a, b) => b.liq - a.liq)[0] : null;
  return { pools, cliffs, totalLiq, liq30, liq90, pct30: totalLiq ? (liq30 / totalLiq) * 100 : 0, peakCliff };
}

// ---------- TAB 1: OVERVIEW ----------
function renderOverview() {
  const rows = state.rowsAll, win = state.rowsWindow;
  if (!rows.length || !win.length) return;
  const latest = rows[rows.length - 1];
  const cs = getCliffSummary();

  const c1Pass = latest.tvlVs90 !== null && latest.tvlVs90 < -15;
  const c1Hot = latest.tvlVs90 !== null && latest.tvlVs90 > 20;
  const c2Pass = latest.pRet90 !== null && latest.pRet90 < -25;
  const c2Hot = latest.pRet90 !== null && latest.pRet90 > 30;
  const c3Pass = latest.pRet14 !== null && latest.pRet14 > 0;
  const c4Pass = cs.pct30 < 25;

  let pill = 'NEUTRAL · MID-CYCLE', col = '#f59e0b', bg = 'rgba(245,158,11,0.14)', msg = '';
  if (c1Hot && c2Hot) {
    pill = 'AVOID · OVERHEATED TOP'; col = '#ef4444'; bg = 'rgba(239,68,68,0.14)';
    msg = `Both TVL (${fmtPct(latest.tvlVs90)} vs 90d avg) and price (${fmtPct(latest.pRet90)} in 90d) are stretched. Historically, PENDLE dropped 90% of the time over the next 90 days from this zone.`;
  } else if (c1Pass && c2Pass && c3Pass && c4Pass) {
    pill = 'BUY ZONE · CONFIRMED TURN'; col = '#10b981'; bg = 'rgba(16,185,129,0.14)';
    msg = `TVL and price are washed out, short-term price has turned positive (${fmtPct(latest.pRet14)} 14d), and near-term maturity risk is low (${cs.pct30.toFixed(0)}%).`;
  } else if (c1Pass && c2Pass) {
    pill = 'WAIT · WASHED OUT, NOT CONFIRMED'; col = '#f59e0b'; bg = 'rgba(245,158,11,0.14)';
    const waitFor = [];
    if (!c3Pass) waitFor.push(`14d price to turn positive (currently ${fmtPct(latest.pRet14)})`);
    if (!c4Pass && cs.peakCliff) waitFor.push(`the ${fmtUsd(cs.peakCliff.liq)} maturity cliff on ${cs.peakCliff.expiry} (${cs.peakCliff.daysLeft}d) to clear`);
    msg = `TVL and price are deeply washed out — the right setup for value — but wait for ${waitFor.join(' and ')} before calling a bottom.`;
  } else {
    msg = `PENDLE is mid-cycle with no extreme washout or overheated top signal. Inspect Valuation (PVI) or Maturity Cliffs for more detail.`;
  }

  const act = pendleAction(state.heat);
  if (act) { pill = act.label; col = act.color; bg = act.bg; msg = `${act.text} (Same verdict as the checklist on the Buy / Sell Zones tab.)`; }
  const pEl = document.getElementById('ov-verdict-pill');
  pEl.textContent = pill; pEl.style.color = col; pEl.style.background = bg;
  document.getElementById('ov-date-tag').textContent = `Updated ${latest.date} UTC`;
  document.getElementById('ov-verdict-text').textContent = msg;
  document.getElementById('ov-price').textContent = fmtPrice(latest.price);
  document.getElementById('ov-tvl').textContent = fmtUsd(latest.tvl);
  document.getElementById('ov-rev').textContent = fmtUsd(latest.revAnn);

  const actn = pendleAction(state.heat), hz = state.heat;
  const hcur = hz ? hz.rows[hz.rows.length - 1] : null;
  const lights = hz && actn ? [
    { label: 'Zone today', big: `${hcur.zone === 'sell' ? hcur.nHigh : hcur.nLow} / 12`, sub: hcur.zone === 'sell' ? 'indicators hot' : 'indicators oversold', tag: ZONES[hcur.zone].label.split(' · ')[0], col: ZONES[hcur.zone].color },
    { label: 'Entry 1: Buy zone armed', big: actn.ep != null ? hz.rows[actn.ep].date : '--', sub: actn.armed ? 'buy zone started, 60-day window' : 'no buy zone in last 60 days', tag: actn.armed ? 'Yes' : 'No', col: actn.armed ? '#10b981' : '#8b9ab5' },
    { label: 'Entry 2: 20-day breakout', big: fmtPrice(actn.hi20), sub: `close needed, ${fmtPct(((actn.hi20 / hcur.price) - 1) * 100)} away`, tag: actn.brk ? 'Yes' : 'Not yet', col: actn.brk ? '#10b981' : '#f59e0b' },
    { label: 'Entry 3: BTC > 200-day avg', big: fmtPct(((hcur.btc / hz.levels.btcSma200) - 1) * 100), sub: `BTC vs ${fmtAxisPrice(hz.levels.btcSma200)}`, tag: actn.btcOk ? 'Yes' : 'Not yet', col: actn.btcOk ? '#10b981' : '#f59e0b' }
  ] : [];
  document.getElementById('ov-lights').innerHTML = lights.map((l) => `
    <div class="rounded-xl bg-[var(--card)] border border-[var(--border)] p-3.5 space-y-1.5">
      <div class="flex items-center justify-between gap-2">
        <span class="text-xs text-[var(--muted-foreground)] font-medium">${l.label}</span>
        <span class="inline-flex items-center gap-1.5 text-xs font-semibold" style="color:${l.col}">
          <span class="w-2 h-2 rounded-full" style="background:${l.col}"></span>${l.tag}
        </span>
      </div>
      <div class="text-2xl font-bold tracking-tight tabular-nums">${l.big}</div>
      <div class="text-xs text-[var(--muted-foreground)] truncate">${l.sub}</div>
    </div>
  `).join('');

  // Shading and signal come from the 12-indicator zones (Buy / Sell Zones tab), so both charts always agree.
  const zoneByDate = new Map((state.heat?.rows || []).map((r) => [r.date, r.zone]));
  const zAt = (r) => zoneByDate.get(r.date) || null;
  function setOvReadout(r) {
    const zk = zAt(r), sig = zk ? { buy: 'Buy zone', watch: 'Watch (too early)', neutral: 'Neutral', sell: 'Sell zone' }[zk] : 'No zone data';
    const sc = zk ? ZONES[zk].color : 'var(--muted-foreground)';
    const f90Col = r.fwd90 == null ? 'var(--muted-foreground)' : r.fwd90 >= 0 ? '#10b981' : '#ef4444';
    document.getElementById('ov-readout').innerHTML = `
      <div><div class="text-[var(--muted-foreground)]">Date</div><div class="font-semibold">${r.date}</div></div>
      <div><div class="text-[var(--muted-foreground)]">PENDLE Price</div><div class="font-semibold">${fmtPrice(r.price)} <span class="text-[var(--muted-foreground)] font-normal">(TVL ${fmtUsd(r.tvl)})</span></div></div>
      <div><div class="text-[var(--muted-foreground)]">Signal</div><div class="font-semibold" style="color:${sc}">${sig}</div></div>
      <div><div class="text-[var(--muted-foreground)]">Next 90D Outcome</div><div class="font-semibold" style="color:${f90Col}">${r.fwd90 != null ? fmtPct(r.fwd90) : 'Live (TBD)'}</div></div>
    `;
  }
  setOvReadout(latest);

  const el = document.getElementById('chart-ov-price');
  const W = Math.max(340, Math.floor(el.getBoundingClientRect().width || 800)), H = 325;
  const pad = { top: 22, right: state.ovShowTvl ? 58 : 20, bottom: 30, left: 54 };
  const cw = W - pad.left - pad.right, ch = H - pad.top - pad.bottom, n = win.length;
  const xPos = (i) => pad.left + (n === 1 ? cw / 2 : (i / (n - 1)) * cw);

  const pVals = win.map((r) => r.price);
  let pMin = Math.min(...pVals) * 0.9, pMax = Math.max(...pVals) * 1.1;
  let yP;
  if (state.ovLogPrice) {
    pMin = Math.max(pMin, 0.05);
    const lm = Math.log10(pMin), lx = Math.log10(pMax);
    yP = (v) => pad.top + ch - ((Math.log10(Math.max(v, pMin)) - lm) / (lx - lm)) * ch;
  } else {
    yP = (v) => pad.top + ch - ((v - pMin) / (pMax - pMin)) * ch;
  }
  const tMax = Math.max(...win.map((r) => r.tvl)) * 1.08 || 1;
  const yT = (v) => pad.top + ch - (v / tMax) * ch;

  const borderCol = cssVar('--border', '#232d42'), mutedCol = cssVar('--muted-foreground', '#8b9ab5');
  const cLine = cssVar('--chart-1', '#38bdf8'), cTvl = cssVar('--chart-4', '#f59e0b');

  let svg = `<svg viewBox="0 0 ${W} ${H}" class="chart-svg" style="height:${H}px">`;
  const bw = Math.max(1.2, cw / n + 0.5);
  for (let i = 0; i < n; i++) {
    if (zAt(win[i]) === 'buy') svg += `<rect x="${(xPos(i) - bw / 2).toFixed(1)}" y="${pad.top}" width="${bw.toFixed(1)}" height="${ch}" fill="rgba(16,185,129,0.22)" />`;
    else if (zAt(win[i]) === 'sell') svg += `<rect x="${(xPos(i) - bw / 2).toFixed(1)}" y="${pad.top}" width="${bw.toFixed(1)}" height="${ch}" fill="rgba(239,68,68,0.20)" />`;
  }
  for (let i = 0; i <= 4; i++) {
    const pv = state.ovLogPrice ? Math.pow(10, Math.log10(pMin) + (i / 4) * (Math.log10(pMax) - Math.log10(pMin))) : pMin + (i / 4) * (pMax - pMin);
    const y = yP(pv);
    svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="${borderCol}" stroke-width="1" stroke-dasharray="${i === 0 ? '' : '3 3'}" opacity="0.6" />`;
    svg += `<text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="12" fill="${cLine}" class="tabular-nums">${fmtPrice(pv)}</text>`;
    if (state.ovShowTvl) {
      const tv = (i / 4) * tMax;
      svg += `<text x="${W - pad.right + 8}" y="${(yT(tv) + 4).toFixed(1)}" text-anchor="start" font-size="12" fill="${cTvl}" opacity="0.9" class="tabular-nums">${fmtUsd(tv)}</text>`;
    }
  }
  const xTicks = Math.min(7, Math.max(3, Math.floor(cw / 105)));
  for (let i = 0; i < xTicks; i++) {
    const idx = Math.round((i / (xTicks - 1)) * (n - 1));
    svg += `<text x="${xPos(idx).toFixed(1)}" y="${H - 8}" text-anchor="middle" font-size="12" fill="${mutedCol}" class="tabular-nums">${win[idx].date.slice(2)}</text>`;
  }

  if (state.ovShowTvl) {
    svg += `<path d="M ${win.map((r, i) => `${xPos(i).toFixed(1)},${yT(r.tvl).toFixed(1)}`).join(' L ')}" fill="none" stroke="${cTvl}" stroke-width="1.6" opacity="0.72" />`;
  }

  let pk = 0, pkT = 0;
  for (let i = 1; i < n; i++) { if (win[i].price > win[pk].price) pk = i; if (win[i].tvl > win[pkT].tvl) pkT = i; }
  const pkX = xPos(pk), pkY = yP(win[pk].price);
  svg += `<circle cx="${pkX.toFixed(1)}" cy="${pkY.toFixed(1)}" r="3.5" fill="${cLine}" />`;
  svg += `<text x="${(pkX + (pkX > W - 150 ? -8 : 8)).toFixed(1)}" y="${Math.max(pad.top + 12, pkY - 4).toFixed(1)}" text-anchor="${pkX > W - 150 ? 'end' : 'start'}" font-size="12" font-weight="600" fill="${cLine}">Price Peak ${fmtPrice(win[pk].price)} (${win[pk].date.slice(0, 7)})</text>`;
  if (state.ovShowTvl && Math.abs(pkT - pk) > Math.floor(n * 0.08)) {
    const tx = xPos(pkT), ty = yT(win[pkT].tvl);
    svg += `<circle cx="${tx.toFixed(1)}" cy="${ty.toFixed(1)}" r="3.5" fill="${cTvl}" />`;
    svg += `<text x="${(tx + (tx > W - 165 ? -8 : 8)).toFixed(1)}" y="${Math.max(pad.top + 12, ty - 4).toFixed(1)}" text-anchor="${tx > W - 165 ? 'end' : 'start'}" font-size="12" font-weight="600" fill="${cTvl}">TVL Peak ${fmtUsd(win[pkT].tvl)} (${win[pkT].date.slice(0, 7)})</text>`;
  }

  svg += `<path d="M ${win.map((r, i) => `${xPos(i).toFixed(1)},${yP(r.price).toFixed(1)}`).join(' L ')}" fill="none" stroke="${cLine}" stroke-width="2.3" stroke-linejoin="round" />`;
  svg += `
    <g class="ov-hover" style="display:none; pointer-events:none;">
      <line class="ov-hl" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + ch}" stroke="${mutedCol}" stroke-width="1" stroke-dasharray="3 3" />
      <circle class="ov-dot" cx="0" cy="0" r="4.5" fill="${cLine}" stroke="var(--card)" stroke-width="2" />
    </g>
    <rect class="ov-hit" x="${pad.left}" y="${pad.top}" width="${cw}" height="${ch}" fill="transparent" style="cursor:crosshair" />
  </svg>`;
  el.innerHTML = svg;

  const hit = el.querySelector('.ov-hit'), hg = el.querySelector('.ov-hover'), hl = el.querySelector('.ov-hl'), dot = el.querySelector('.ov-dot');
  function move(cx) {
    const rect = el.querySelector('svg').getBoundingClientRect();
    const idx = Math.round(Math.max(0, Math.min(1, (((cx - rect.left) / rect.width) * W - pad.left) / cw)) * (n - 1));
    hg.style.display = ''; hl.setAttribute('x1', xPos(idx)); hl.setAttribute('x2', xPos(idx));
    dot.setAttribute('cx', xPos(idx)); dot.setAttribute('cy', yP(win[idx].price));
    setOvReadout(win[idx]);
  }
  hit.addEventListener('mousemove', (e) => move(e.clientX));
  hit.addEventListener('touchmove', (e) => { if (e.touches[0]) move(e.touches[0].clientX); }, { passive: true });
  hit.addEventListener('mouseleave', () => { hg.style.display = 'none'; setOvReadout(latest); });

  const tile = (t, big, sub, col) => `<div class="rounded-xl bg-[var(--card)] border border-[var(--border)] p-3.5"><div class="text-xs text-[var(--muted-foreground)]">${t}</div><div class="text-lg font-bold tabular-nums mt-0.5" style="color:${col}">${big} <span class="text-xs font-medium text-[var(--muted-foreground)]">${sub}</span></div></div>`;
  document.getElementById('ov-proof-strip').innerHTML =
    tile('Entry rule, 55 unseen coins', '~70% win', 'median coin 1.15–1.22× vs 0.15–0.21× holding', '#10b981') +
    tile('Exit ladder, 55 unseen coins', '68–81%', 'of exits followed by a fall over 90 days', '#ef4444') +
    tile('Buying the first buy-zone day', '−7%', 'median 90 days, 42% win: do not', '#f59e0b');
}

// ---------- Generic Dual Chart ----------
function renderDualChart(containerId, opts) {
  const el = document.getElementById(containerId);
  if (!el || !opts.data.length) return;
  const data = opts.data, n = data.length;
  const W = Math.max(340, Math.floor(el.getBoundingClientRect().width || 720)), H = opts.height || 260;
  const pad = { top: 18, right: opts.rightSeries ? 60 : 18, bottom: 28, left: 56 };
  const cw = W - pad.left - pad.right, ch = H - pad.top - pad.bottom;
  const xPos = (i) => pad.left + (n === 1 ? cw / 2 : (i / (n - 1)) * cw);

  let lVals = [];
  for (const s of opts.leftSeries) for (const r of data) { const v = s.accessor(r); if (isFinite(v) && (!opts.leftLog || v > 0)) lVals.push(v); }
  let lMin = opts.leftMin !== undefined ? opts.leftMin : Math.min(...lVals) * 0.92;
  let lMax = opts.leftMax !== undefined ? opts.leftMax : Math.max(...lVals) * 1.06;
  let yLeft;
  if (opts.leftLog) {
    lMin = Math.max(lMin, 0.1);
    const lm = Math.log10(lMin), lx = Math.log10(Math.max(lMax, lMin * 1.1));
    yLeft = (v) => pad.top + ch - ((Math.log10(Math.max(v, lMin)) - lm) / (lx - lm)) * ch;
  } else {
    if (lMax === lMin) { lMax += 1; lMin = Math.max(0, lMin - 1); }
    yLeft = (v) => pad.top + ch - ((v - lMin) / (lMax - lMin)) * ch;
  }

  let yRight = null, rMin = 0, rMax = 1;
  if (opts.rightSeries?.length) {
    let rVals = [];
    for (const s of opts.rightSeries) for (const r of data) { const v = s.accessor(r); if (isFinite(v) && (!opts.rightLog || v > 0)) rVals.push(v); }
    rMin = opts.rightMin !== undefined ? opts.rightMin : Math.min(...rVals) * 0.92;
    rMax = opts.rightMax !== undefined ? opts.rightMax : Math.max(...rVals) * 1.06;
    if (opts.rightLog) {
      rMin = Math.max(rMin, 1e-4);
      const lm = Math.log10(rMin), lx = Math.log10(Math.max(rMax, rMin * 1.1));
      yRight = (v) => pad.top + ch - ((Math.log10(Math.max(v, rMin)) - lm) / (lx - lm)) * ch;
    } else {
      if (rMax === rMin) { rMax += 1; rMin = Math.max(0, rMin - 1); }
      yRight = (v) => pad.top + ch - ((v - rMin) / (rMax - rMin)) * ch;
    }
  }

  const borderCol = cssVar('--border', '#232d42'), mutedCol = cssVar('--muted-foreground', '#8b9ab5');
  let svg = `<svg viewBox="0 0 ${W} ${H}" class="chart-svg" style="height:${H}px">`;
  if (opts.bands) for (const b of opts.bands) {
    svg += `<rect x="${pad.left}" y="${yLeft(b.to).toFixed(1)}" width="${cw}" height="${Math.max(0, yLeft(b.from) - yLeft(b.to)).toFixed(1)}" fill="${b.fill}" />`;
    if (b.label) svg += `<text x="${pad.left + 8}" y="${(b.labelAt === 'bottom' ? yLeft(b.from) - 7 : yLeft(b.to) + 15).toFixed(1)}" font-size="11" font-weight="600" fill="${b.labelColor || mutedCol}" opacity="0.9">${b.label}</text>`;
  }
  const leftAxisCol = opts.rightSeries?.length ? opts.leftSeries[0].color : mutedCol;
  const rightAxisCol = opts.rightSeries?.length ? opts.rightSeries[0].color : mutedCol;
  for (let i = 0; i <= 4; i++) {
    const val = opts.leftLog ? Math.pow(10, Math.log10(lMin) + (i / 4) * (Math.log10(lMax) - Math.log10(lMin))) : lMin + (i / 4) * (lMax - lMin);
    const y = yLeft(val);
    svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="${borderCol}" stroke-width="1" stroke-dasharray="${i === 0 ? '' : '3 3'}" opacity="0.6" />`;
    svg += `<text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="12" fill="${leftAxisCol}" class="tabular-nums">${opts.leftFmt ? opts.leftFmt(val) : val.toFixed(0)}</text>`;
  }
  if (yRight) {
    for (let i = 0; i <= 4; i++) {
      const val = opts.rightLog ? Math.pow(10, Math.log10(rMin) + (i / 4) * (Math.log10(rMax) - Math.log10(rMin))) : rMin + (i / 4) * (rMax - rMin);
      svg += `<text x="${W - pad.right + 8}" y="${(yRight(val) + 4).toFixed(1)}" text-anchor="start" font-size="12" fill="${rightAxisCol}" class="tabular-nums">${opts.rightFmt ? opts.rightFmt(val) : val.toFixed(2)}</text>`;
    }
  }
  if (opts.refLine) {
    const ry = yLeft(opts.refLine.value);
    if (ry >= pad.top && ry <= pad.top + ch) {
      svg += `<line x1="${pad.left}" y1="${ry.toFixed(1)}" x2="${W - pad.right}" y2="${ry.toFixed(1)}" stroke="${opts.refLine.color || mutedCol}" stroke-width="1.2" stroke-dasharray="5 4" />`;
      svg += `<text x="${W - pad.right - 4}" y="${(ry - 5).toFixed(1)}" text-anchor="end" font-size="12" fill="${opts.refLine.color || mutedCol}">${opts.refLine.label}</text>`;
    }
  }
  const xTicks = Math.min(6, Math.max(3, Math.floor(cw / 105)));
  for (let i = 0; i < xTicks; i++) {
    const idx = Math.round((i / (xTicks - 1)) * (n - 1));
    svg += `<text x="${xPos(idx).toFixed(1)}" y="${H - 6}" text-anchor="middle" font-size="12" fill="${mutedCol}" class="tabular-nums">${data[idx].date.slice(2)}</text>`;
  }
  if (opts.rightSeries) {
    for (const s of opts.rightSeries) {
      if (s.type !== 'bars') continue;
      const bw = Math.max(1.2, (cw / n) * 0.72), baseY = pad.top + ch;
      for (let i = 0; i < n; i++) {
        const y = yRight(s.accessor(data[i]));
        svg += `<rect x="${(xPos(i) - bw / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(1, baseY - y).toFixed(1)}" fill="${s.color}" opacity="0.35" />`;
      }
    }
  }
  // A series with colorFn is drawn as one path per run of equal colour (each joined to the next point),
  // so the line itself can show a per-day state such as the zone.
  const linePath = (s, y, defW) => {
    const pt = (i) => `${xPos(i).toFixed(1)},${y(s.accessor(data[i])).toFixed(1)}`, w = s.width || defW;
    if (!s.colorFn) {
      let d = '', pen = false;
      for (let i = 0; i < n; i++) { const v = s.accessor(data[i]); if (v == null || !isFinite(v)) { pen = false; continue; } d += `${pen ? ' L' : ' M'} ${pt(i)}`; pen = true; }
      return `<path d="${d.trim()}" fill="none" stroke="${s.color}" stroke-width="${w}"${s.dash ? ` stroke-dasharray="${s.dash}" opacity="0.8"` : ''} />`;
    }
    let out = '';
    for (let i = 0; i < n - 1;) {
      const col = s.colorFn(data[i]) || s.color; let j = i + 1;
      while (j < n - 1 && (s.colorFn(data[j]) || s.color) === col) j++;
      const seg = []; for (let k = i; k <= j; k++) seg.push(pt(k));
      out += `<path d="M ${seg.join(' L ')}" fill="none" stroke="${col}" stroke-width="${w}" stroke-linejoin="round" stroke-linecap="round" />`;
      i = j;
    }
    return out;
  };
  for (const s of opts.leftSeries) {
    const pts = data.map((r, i) => `${xPos(i).toFixed(1)},${yLeft(s.accessor(r)).toFixed(1)}`);
    if (s.area) svg += `<path d="M ${xPos(0).toFixed(1)},${(pad.top + ch).toFixed(1)} L ${pts.join(' L ')} L ${xPos(n - 1).toFixed(1)},${(pad.top + ch).toFixed(1)} Z" fill="${s.color}" opacity="0.13" />`;
    svg += linePath(s, yLeft, 2);
  }
  if (opts.rightSeries) {
    for (const s of opts.rightSeries) {
      if (s.type === 'bars') continue;
      svg += linePath(s, yRight, 1.9);
    }
  }
  if (opts.markers) for (const m of opts.markers) {
    if (m.index < 0 || m.index >= n) continue;
    const x = xPos(m.index), y = yLeft(m.value), up = m.dir === 'up', t = up ? y + 9 : y - 9, bse = up ? y + 19 : y - 19;
    svg += `<path d="M ${x.toFixed(1)},${t.toFixed(1)} L ${(x - 5.5).toFixed(1)},${bse.toFixed(1)} L ${(x + 5.5).toFixed(1)},${bse.toFixed(1)} Z" fill="${m.fill}" stroke="${m.stroke}" stroke-width="1.6" />`;
  }
  svg += `
    <g class="hover-layer" style="display:none; pointer-events:none;">
      <line class="hover-line" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + ch}" stroke="${mutedCol}" stroke-width="1" stroke-dasharray="3 3" />
      <circle class="hover-dot-l" cx="0" cy="0" r="4" fill="${opts.leftSeries[0].color}" stroke="var(--card)" stroke-width="2" />
    </g>
    <rect class="hover-hit" x="${pad.left}" y="${pad.top}" width="${cw}" height="${ch}" fill="transparent" style="cursor:crosshair" />
  </svg>`;
  el.innerHTML = svg;

  const hit = el.querySelector('.hover-hit'), layer = el.querySelector('.hover-layer'), hl = el.querySelector('.hover-line'), dl = el.querySelector('.hover-dot-l');
  function upd(cx) {
    const rect = el.querySelector('svg').getBoundingClientRect();
    const idx = Math.round(Math.max(0, Math.min(1, (((cx - rect.left) / rect.width) * W - pad.left) / cw)) * (n - 1));
    layer.style.display = ''; hl.setAttribute('x1', xPos(idx)); hl.setAttribute('x2', xPos(idx));
    dl.setAttribute('cx', xPos(idx)); dl.setAttribute('cy', yLeft(opts.leftSeries[0].accessor(data[idx])));
    if (opts.onHover) opts.onHover(data[idx]);
  }
  hit.addEventListener('mousemove', (e) => upd(e.clientX));
  hit.addEventListener('touchmove', (e) => { if (e.touches[0]) upd(e.touches[0].clientX); }, { passive: true });
  hit.addEventListener('mouseleave', () => { layer.style.display = 'none'; if (opts.onLeave) opts.onLeave(); });
}

// ---------- TAB 2: VALUATION ----------
function renderValuationTab() {
  const rows = state.rowsWindow;
  if (!rows.length) return;
  const curr = rows[rows.length - 1], prev7 = rows[Math.max(0, rows.length - 8)], prev30 = rows[Math.max(0, rows.length - 31)];
  const medPvi = quantile(rows.map((r) => r.pvi).sort((a, b) => a - b), 0.5);
  const reg = regimeInfo(curr.pvi);

  const pill = document.getElementById('regime-pill');
  pill.textContent = reg.label; pill.style.color = reg.color; pill.style.background = reg.bg;
  document.getElementById('pvi-d7').textContent = (curr.pvi - prev7.pvi >= 0 ? '+' : '') + (curr.pvi - prev7.pvi).toFixed(1);
  document.getElementById('pvi-d30').textContent = (curr.pvi - prev30.pvi >= 0 ? '+' : '') + (curr.pvi - prev30.pvi).toFixed(1);
  document.getElementById('pvi-med').textContent = medPvi.toFixed(1);

  const cx = 160, cy = 148, r = 110, sw = 18;
  const polar = (v, rad) => { const a = Math.PI - (v / 100) * Math.PI; return [cx + rad * Math.cos(a), cy - rad * Math.sin(a)]; };
  let gSvg = '';
  for (const [a, b, c] of [[0,25,'#10b981'],[25,45,'#14b8a6'],[45,65,'#f59e0b'],[65,80,'#f97316'],[80,100,'#ef4444']]) {
    const [x1, y1] = polar(a + 0.6, r), [x2, y2] = polar(b - 0.6, r);
    gSvg += `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${r} ${r} 0 0 1 ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="${c}" stroke-width="${sw}" opacity="0.88" />`;
  }
  const [nx, ny] = polar(curr.pvi, r - 18);
  gSvg += `<line x1="${cx}" y1="${cy}" x2="${nx.toFixed(1)}" y2="${ny.toFixed(1)}" stroke="var(--foreground)" stroke-width="3" stroke-linecap="round" />`;
  gSvg += `<circle cx="${cx}" cy="${cy}" r="5.5" fill="var(--foreground)" />`;
  gSvg += `<text x="${cx}" y="${cy - 34}" text-anchor="middle" font-size="32" font-weight="700" fill="${reg.color}" class="tabular-nums">${curr.pvi.toFixed(1)}</text>`;
  gSvg += `<text x="${cx}" y="${cy - 14}" text-anchor="middle" font-size="12" fill="var(--muted-foreground)">${curr.date} UTC</text>`;
  document.getElementById('pvi-gauge').innerHTML = gSvg;

  const wSum = (state.weights.ps + state.weights.mt + state.weights.ry) || 1;
  const w1 = Math.round((state.weights.ps / wSum) * 100), w2 = Math.round((state.weights.mt / wSum) * 100), w3 = 100 - w1 - w2;
  document.getElementById('weights-label').textContent = `${w1}% / ${w2}% / ${w3}%`;
  const c1 = cssVar('--chart-1', '#38bdf8'), c2 = cssVar('--chart-2', '#a78bfa'), c3 = cssVar('--chart-3', '#10b981'), c4 = cssVar('--chart-4', '#f59e0b');
  document.getElementById('pillar-bars').innerHTML = [
    { name: `P/S · 90d robust rev (${fmtMult(curr.psCore)})`, pct: curr.pctPs, col: c1 },
    { name: `MCap/TVL · 7d avg (${fmtMult(curr.mtCore, 3)})`, pct: curr.pctMt, col: c2 },
    { name: `Inv. Rev Yield · 90d (${curr.ryCore.toFixed(0)} bps)`, pct: curr.pctRyInv, col: c3 }
  ].map((p) => `<div class="space-y-1"><div class="flex justify-between text-xs tabular-nums"><span>${p.name}</span><span class="font-medium">${p.pct.toFixed(0)}/100</span></div><div class="h-1.5 w-full rounded-full bg-[var(--background)] overflow-hidden"><div class="h-full rounded-full" style="width:${Math.max(2, p.pct).toFixed(1)}%; background:${p.col}"></div></div></div>`).join('');

  const psSorted = rows.map((r) => r.ps).sort((a, b) => a - b), mtSorted = rows.map((r) => r.mcapTvl).sort((a, b) => a - b);
  const psMed = quantile(psSorted, 0.5), mtMed = quantile(mtSorted, 0.5);
  document.getElementById('kpi-grid').innerHTML = [
    { t: 'PENDLE Price', m: fmtPrice(curr.price), s1: `30D ${fmtPct(((curr.price / prev30.price) - 1) * 100)}`, s2: `MCap ${fmtUsd(curr.mcap)}` },
    { t: 'Protocol TVL', m: fmtUsd(curr.tvl), s1: `30D ${fmtPct(((curr.tvl / prev30.tvl) - 1) * 100)}`, s2: `High ${fmtUsd(Math.max(...rows.map((r) => r.tvl)))}` },
    { t: 'Annualized Rev', m: fmtUsd(curr.revAnn), s1: `30d ${fmtUsd(curr.rev30)}`, s2: `Day ${fmtUsd(curr.rev)}` },
    { t: 'P/S (Ann. Rev)', m: fmtMult(curr.ps), s1: `Med ${fmtMult(psMed)}`, s2: `Pctile ${percentileRank(psSorted, curr.ps).toFixed(0)}th` },
    { t: 'MCap / TVL', m: fmtMult(curr.mcapTvl, 3), s1: `Med ${fmtMult(mtMed, 3)}`, s2: `Pctile ${percentileRank(mtSorted, curr.mcapTvl).toFixed(0)}th` },
    { t: 'Rev Yield / TVL', m: `${curr.revYieldBps.toFixed(1)} bps`, s1: `${(curr.revYieldBps / 100).toFixed(2)}% Ann.`, s2: `Capture ${curr.takeRate.toFixed(1)}%` }
  ].map((k) => `<div class="rounded-xl bg-[var(--card)] border border-[var(--border)] p-3.5 flex flex-col justify-between gap-2"><div class="text-xs text-[var(--muted-foreground)]">${k.t}</div><div class="text-xl font-semibold tabular-nums">${k.m}</div><div class="flex justify-between text-xs text-[var(--muted-foreground)] pt-1 border-t border-[var(--border)] tabular-nums"><span>${k.s1}</span><span>${k.s2}</span></div></div>`).join('');

  const setPviReadout = (r) => {
    const rg = regimeInfo(r.pvi);
    document.getElementById('pvi-readout').innerHTML = `
      <div><div class="text-[var(--muted-foreground)]">Date</div><div class="font-semibold">${r.date}</div></div>
      <div><div class="text-[var(--muted-foreground)]">PVI</div><div class="font-semibold" style="color:${rg.color}">${r.pvi.toFixed(1)} · ${rg.label}</div></div>
      <div><div class="text-[var(--muted-foreground)]">Price</div><div class="font-semibold">${fmtPrice(r.price)}</div></div>
      <div><div class="text-[var(--muted-foreground)]">P/S</div><div class="font-semibold">${fmtMult(r.ps)}</div></div>
      <div><div class="text-[var(--muted-foreground)]">MCap/TVL</div><div class="font-semibold">${fmtMult(r.mcapTvl, 3)}</div></div>
      <div><div class="text-[var(--muted-foreground)]">TVL</div><div class="font-semibold">${fmtUsd(r.tvl)}</div></div>
      <div><div class="text-[var(--muted-foreground)]">Ann. Rev</div><div class="font-semibold">${fmtUsd(r.revAnn)}</div></div>
    `;
  };
  setPviReadout(curr);
  const mutedLine = cssVar('--muted-foreground', '#8b9ab5');
  const lo365 = Math.min(...rows.map((r) => r.price)), hi365 = Math.max(...rows.map((r) => r.price));
  document.getElementById('pvi-plain').innerHTML = `<strong class="text-[var(--foreground)]">Today: PVI ${curr.pvi.toFixed(0)} (${reg.label.toLowerCase()}), price ${fmtPrice(curr.price)}.</strong> ` +
    `The price sits ${(((curr.price - lo365) / ((hi365 - lo365) || 1)) * 100).toFixed(0)}% of the way up this window's range. ` +
    `PVI is not the price level: it compares the price with revenue and TVL. It can be low while the price is high (the business grew faster than the price) and high while the price is low (revenue and TVL fell faster). For timing, use the Buy / Sell Zones tab.`;

  renderDualChart('chart-pvi-price', {
    data: rows, height: 280, leftMin: 0, leftMax: 100, rightFmt: fmtPrice, rightLog: state.logPrice,
    bands: [{ from: 0, to: 25, fill: 'rgba(16,185,129,0.09)', label: 'PVI below 25 · cheap vs revenue & TVL', labelColor: '#10b981', labelAt: 'bottom' }, { from: 75, to: 100, fill: 'rgba(239,68,68,0.09)', label: 'PVI above 75 · expensive vs revenue & TVL', labelColor: '#ef4444' }],
    leftSeries: [{ accessor: (r) => r.pvi, color: c1, area: true, width: 1.4 }],
    rightSeries: [{ accessor: (r) => r.price, color: mutedLine, width: 2.4, colorFn: (r) => (r.pvi < 25 ? '#10b981' : r.pvi > 75 ? '#ef4444' : null) }],
    onHover: setPviReadout, onLeave: () => setPviReadout(curr)
  });

  const psEl = document.getElementById('ps-hover-val');
  psEl.textContent = `${curr.date}: ${fmtMult(curr.ps)}`;
  renderDualChart('chart-ps', {
    data: rows, height: 240, leftMin: state.logPs ? undefined : 0, leftLog: state.logPs,
    leftFmt: (v) => (v >= 100 ? v.toFixed(0) : v.toFixed(1)) + 'x',
    refLine: { value: psMed, label: `Med ${fmtMult(psMed)}`, color: c4 },
    leftSeries: [{ accessor: (r) => r.ps, color: c1, area: !state.logPs }],
    onHover: (r) => { psEl.textContent = `${r.date}: ${fmtMult(r.ps)}`; },
    onLeave: () => { psEl.textContent = `${curr.date}: ${fmtMult(curr.ps)}`; }
  });

  const mtEl = document.getElementById('mt-hover-val');
  mtEl.textContent = `${curr.date}: ${fmtMult(curr.mcapTvl, 3)} · ${curr.revYieldBps.toFixed(0)} bps`;
  renderDualChart('chart-mcap-tvl', {
    data: rows, height: 240, leftMin: 0, rightMin: 0,
    leftFmt: (v) => v.toFixed(2) + 'x', rightFmt: (v) => v.toFixed(0) + ' bps',
    leftSeries: [{ accessor: (r) => r.mcapTvl, color: c2, area: true }],
    rightSeries: [{ accessor: (r) => r.revYieldBps, color: c3 }],
    onHover: (r) => { mtEl.textContent = `${r.date}: ${fmtMult(r.mcapTvl, 3)} · ${r.revYieldBps.toFixed(0)} bps`; },
    onLeave: () => { mtEl.textContent = `${curr.date}: ${fmtMult(curr.mcapTvl, 3)} · ${curr.revYieldBps.toFixed(0)} bps`; }
  });

  document.getElementById('dist-tbody').innerHTML = [
    { l: 'PVI Composite', fn: (r) => r.pvi, f: (v) => v.toFixed(1) },
    { l: 'P/S Ratio', fn: (r) => r.ps, f: (v) => fmtMult(v) },
    { l: 'MCap / TVL', fn: (r) => r.mcapTvl, f: (v) => fmtMult(v, 3) },
    { l: 'Rev Yield (bps)', fn: (r) => r.revYieldBps, f: (v) => v.toFixed(1) },
    { l: 'Ann. Revenue', fn: (r) => r.revAnn, f: (v) => fmtUsd(v) }
  ].map((m) => {
    const s = rows.map(m.fn).sort((a, b) => a - b), cv = m.fn(curr);
    return `<tr><td class="py-2 pr-4 font-medium">${m.l}</td><td class="py-2 px-3 text-right font-semibold">${m.f(cv)}</td><td class="py-2 px-3 text-right text-[var(--muted-foreground)]">${m.f(s[0])}</td><td class="py-2 px-3 text-right text-[var(--muted-foreground)]">${m.f(quantile(s, 0.25))}</td><td class="py-2 px-3 text-right">${m.f(quantile(s, 0.5))}</td><td class="py-2 px-3 text-right text-[var(--muted-foreground)]">${m.f(quantile(s, 0.75))}</td><td class="py-2 px-3 text-right text-[var(--muted-foreground)]">${m.f(s[s.length - 1])}</td><td class="py-2 pl-3 text-right font-medium">${percentileRank(s, cv).toFixed(0)}th</td></tr>`;
  }).join('');
}

// ---------- TAB 3: MATURITY CLIFFS ----------
function renderCliffsTab() {
  const cs = getCliffSummary();
  const kpiEl = document.getElementById('cliff-kpi-grid'), chartEl = document.getElementById('chart-cliffs'), tbody = document.getElementById('cliff-tbody');
  if (!cs.pools.length) { kpiEl.innerHTML = '<div class="text-xs text-[var(--muted-foreground)]">No market data loaded.</div>'; return; }

  kpiEl.innerHTML = [
    { t: 'Active ETH Liquidity', m: fmtUsd(cs.totalLiq), s: `${cs.pools.length} pools · ${cs.cliffs.length} expiries` },
    { t: 'Largest Cliff', m: fmtUsd(cs.peakCliff.liq), s: `${cs.peakCliff.expiry} (${cs.peakCliff.daysLeft}d · ${cs.peakCliff.topPool})` },
    { t: 'Expiring ≤ 30 Days', m: fmtUsd(cs.liq30), s: `${cs.pct30.toFixed(1)}% of active ETH` },
    { t: 'Expiring ≤ 90 Days', m: fmtUsd(cs.liq90), s: `${((cs.liq90 / cs.totalLiq) * 100).toFixed(1)}% of active ETH` }
  ].map((c) => `<div class="rounded-xl bg-[var(--card)] border border-[var(--border)] p-3.5 space-y-1"><div class="text-xs text-[var(--muted-foreground)]">${c.t}</div><div class="text-xl font-bold tabular-nums">${c.m}</div><div class="text-xs text-[var(--muted-foreground)] tabular-nums truncate">${c.s}</div></div>`).join('');

  const W = Math.max(360, Math.floor(chartEl.getBoundingClientRect().width || 800)), H = 280;
  const pad = { top: 18, right: 52, bottom: 52, left: 58 }, cw = W - pad.left - pad.right, ch = H - pad.top - pad.bottom;
  const maxL = Math.max(...cs.cliffs.map((c) => c.liq)) * 1.12 || 1;
  const yB = (v) => pad.top + ch - (v / maxL) * ch, yC = (p) => pad.top + ch - (p / 100) * ch;
  const slot = cw / cs.cliffs.length, bw = Math.max(6, Math.min(34, slot * 0.66)), xC = (i) => pad.left + (i + 0.5) * slot;
  const borderCol = cssVar('--border', '#232d42'), mutedCol = cssVar('--muted-foreground', '#8b9ab5'), cCum = cssVar('--chart-2', '#a78bfa');

  let svg = `<svg viewBox="0 0 ${W} ${H}" class="chart-svg" style="height:${H}px">`;
  for (let i = 0; i <= 4; i++) {
    const v = (i / 4) * maxL, y = yB(v);
    svg += `<line x1="${pad.left}" y1="${y.toFixed(1)}" x2="${W - pad.right}" y2="${y.toFixed(1)}" stroke="${borderCol}" stroke-width="1" stroke-dasharray="${i === 0 ? '' : '3 3'}" opacity="0.6" />`;
    svg += `<text x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="12" fill="${mutedCol}" class="tabular-nums">${fmtUsd(v)}</text>`;
    svg += `<text x="${W - pad.right + 8}" y="${(y + 4).toFixed(1)}" text-anchor="start" font-size="12" fill="${mutedCol}" class="tabular-nums">${i * 25}%</text>`;
  }
  cs.cliffs.forEach((c, i) => {
    const x = xC(i), y = yB(c.liq), col = c.daysLeft <= 30 ? '#ef4444' : c.daysLeft <= 90 ? '#f59e0b' : '#38bdf8';
    const sel = state.cliffSelectedExpiry === c.expiry;
    svg += `<rect data-exp="${c.expiry}" class="cliff-bar cursor-pointer" x="${(x - bw / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(2, pad.top + ch - y).toFixed(1)}" rx="3" fill="${col}" opacity="${state.cliffSelectedExpiry && !sel ? 0.35 : 0.88}" stroke="${sel ? 'var(--foreground)' : 'none'}" stroke-width="1.5" />`;
    if (i % (cs.cliffs.length > 14 ? 2 : 1) === 0 || c.liq === cs.peakCliff.liq) {
      svg += `<text x="${x.toFixed(1)}" y="${H - 26}" text-anchor="end" transform="rotate(-32 ${x.toFixed(1)} ${H - 26})" font-size="12" fill="${sel ? 'var(--foreground)' : mutedCol}" class="tabular-nums">${c.expiry.slice(2)}</text>`;
    }
  });
  svg += `<path d="M ${cs.cliffs.map((c, i) => `${xC(i).toFixed(1)},${yC(c.cumPct).toFixed(1)}`).join(' L ')}" fill="none" stroke="${cCum}" stroke-width="2" style="pointer-events:none" /></svg>`;
  chartEl.innerHTML = svg;

  const hEl = document.getElementById('cliff-hover-val'), clr = document.getElementById('cliff-clear-filter');
  clr.classList.toggle('hidden', !state.cliffSelectedExpiry);
  const defTxt = state.cliffSelectedExpiry ? `Filtered: ${state.cliffSelectedExpiry}` : `Peak: ${cs.peakCliff.expiry} (${fmtUsd(cs.peakCliff.liq)})`;
  hEl.textContent = defTxt;
  chartEl.querySelectorAll('.cliff-bar').forEach((b) => {
    const c = cs.cliffs.find((x) => x.expiry === b.dataset.exp);
    b.addEventListener('mouseenter', () => { if (c) hEl.textContent = `${c.expiry} (${c.daysLeft}d): ${fmtUsd(c.liq)} · ${c.cumPct.toFixed(0)}% cum.`; });
    b.addEventListener('mouseleave', () => { hEl.textContent = defTxt; });
    b.addEventListener('click', () => { state.cliffSelectedExpiry = state.cliffSelectedExpiry === b.dataset.exp ? null : b.dataset.exp; renderCliffsTab(); });
  });

  const q = state.cliffSearch.trim().toLowerCase();
  const list = cs.pools.filter((p) => (!state.cliffSelectedExpiry || p.expiry === state.cliffSelectedExpiry) && (!q || p.name.toLowerCase().includes(q) || p.proto.toLowerCase().includes(q) || p.expiry.includes(q))).sort((a, b) => b.liq - a.liq);
  document.getElementById('cliff-pool-count').textContent = `Showing ${list.length} of ${cs.pools.length} active pools`;
  tbody.innerHTML = list.map((p) => {
    const uc = p.daysLeft <= 30 ? '#ef4444' : p.daysLeft <= 90 ? '#f59e0b' : 'var(--muted-foreground)';
    return `<tr class="hover:bg-[var(--background)]"><td class="py-1.5 pr-3 font-medium">${p.name}</td><td class="py-1.5 px-2.5 text-[var(--muted-foreground)]">${p.proto || '—'}</td><td class="py-1.5 px-2.5 font-mono">${p.expiry}</td><td class="py-1.5 px-2.5 text-right font-semibold" style="color:${uc}">${p.daysLeft}d</td><td class="py-1.5 px-2.5 text-right font-medium">${fmtUsd(p.liq)}</td><td class="py-1.5 px-2.5 text-right text-[var(--muted-foreground)]">${((p.liq / cs.totalLiq) * 100).toFixed(1)}%</td><td class="py-1.5 px-2.5 text-right text-[var(--muted-foreground)]">${fmtUsd(p.vol)}</td><td class="py-1.5 px-2.5 text-right text-[#10b981] font-medium">${p.imp.toFixed(1)}%</td><td class="py-1.5 pl-2.5 text-right text-[var(--muted-foreground)]">${p.und.toFixed(1)}%</td></tr>`;
  }).join('');
}

// ---------- TAB 4: BACKTEST PROOF ----------
let pviTestCache = { key: null };
function renderBacktestTab() {
  const rows = state.rowsAll;
  if (!rows.length) return;
  const cliffs = [];
  let lastI = -999;
  for (let i = 7; i < rows.length; i++) if (rows[i].tvlRet7 <= -15 && i - lastI >= 21) { lastI = i; cliffs.push(rows[i]); }
  cliffs.reverse();
  document.getElementById('bt-cliffs-tbody').innerHTML = cliffs.map((r) => {
    const fc = (v) => v == null ? 'var(--muted-foreground)' : v >= 0 ? '#10b981' : '#ef4444';
    return `<tr class="hover:bg-[var(--background)]"><td class="py-1.5 pr-3 font-mono">${r.date}</td><td class="py-1.5 px-2.5 text-right font-semibold text-[#ef4444]">${fmtPct(r.tvlRet7)}</td><td class="py-1.5 px-2.5 text-right">${fmtUsd(r.tvl)}</td><td class="py-1.5 px-2.5 text-right">${fmtPrice(r.price)}</td><td class="py-1.5 px-2.5 text-right text-[var(--muted-foreground)]">${fmtPct(r.pRet14)}</td><td class="py-1.5 px-2.5 text-right font-semibold" style="color:${fc(r.fwd30)}">${r.fwd30 != null ? fmtPct(r.fwd30) : 'Live'}</td><td class="py-1.5 px-2.5 text-right font-semibold" style="color:${fc(r.fwd60)}">${r.fwd60 != null ? fmtPct(r.fwd60) : 'Live'}</td><td class="py-1.5 pl-2.5 text-right font-semibold" style="color:${fc(r.fwdTvl30)}">${r.fwdTvl30 != null ? fmtPct(r.fwdTvl30) : 'Live'}</td></tr>`;
  }).join('');
}

// ---------- TAB: BUY / SELL ZONES ----------
let heatTestCache = { key: null };
function renderZonesTab() {
  const h = state.heat, empty = document.getElementById('zones-empty'), body = document.getElementById('zones-body');
  empty.classList.toggle('hidden', Boolean(h)); body.classList.toggle('hidden', !h);
  if (!h) return;
  const all = h.rows, rows = state.tfDays >= 9000 ? all : all.slice(-state.tfDays), cur = all[all.length - 1], z = ZONES[cur.zone], lv = h.levels;

  const pill = document.getElementById('zone-pill');
  const act = pendleAction(h);
  pill.textContent = act ? act.label : z.label; pill.style.color = act ? act.color : z.color; pill.style.background = act ? act.bg : z.bg;
  const hot = cur.zone === 'sell', count = hot ? cur.nHigh : cur.nLow;
  document.getElementById('zone-score').textContent = `${count} / 12`;
  document.getElementById('zone-score').style.color = z.color;
  document.getElementById('zone-score-label').textContent = hot ? 'indicators flashing hot' : 'indicators flashing oversold';
  document.getElementById('zone-date').textContent = `${cur.date} UTC close · PENDLE ${fmtPrice(cur.price)} · ${cur.nHigh} hot · average heat ${cur.heat.toFixed(0)}/100` + (h.staleDays > 1 ? ` · ⚠ ETH/BTC feed is ${h.staleDays} days behind, click Refresh` : '');
  let msg = act ? act.text + ' ' : '';
  if (cur.zone === 'buy') msg += cur.ret14 > 0 ? `Price has turned up (${fmtPct(cur.ret14)} in 14 days).` : `Price is still falling (${fmtPct(cur.ret14)} in 14 days).`;
  else if (cur.zone === 'watch') msg += `Not a buy zone yet: it needs ${ZONE_BUY_N} of 12 flashing oversold.`;
  else if (cur.zone === 'sell') msg += 'Three or more hot indicators were followed by a loss in every past PENDLE case.';
  document.getElementById('zone-text').textContent = msg;

  // Signal lights: one per indicator, grouped by family. Green = oversold, red = hot, grey = neither.
  const light = (c) => (c.pct < FLASH_LOW ? '#10b981' : c.pct > FLASH_HIGH ? '#ef4444' : 'var(--border)');
  document.getElementById('zone-families').innerHTML = HEAT_FAMILIES.map((f) => {
    const on = f.comps.filter((c) => cur.comps[c[1]].pct < FLASH_LOW).length, onHot = f.comps.filter((c) => cur.comps[c[1]].pct > FLASH_HIGH).length;
    return `<div class="flex items-center justify-between gap-3 text-xs"><span>${f.name}</span><span class="flex items-center gap-1.5">${f.comps.map((c) => `<span title="${c[0]}: ${cur.comps[c[1]].pct.toFixed(0)}th percentile" class="inline-block w-3 h-3 rounded-full" style="background:${light(cur.comps[c[1]])}"></span>`).join('')}<span class="tabular-nums text-[var(--muted-foreground)] w-24 text-right whitespace-nowrap">${onHot > on ? `${onHot}/${f.comps.length} hot` : `${on}/${f.comps.length} oversold`}</span></span></div>`;
  }).join('');

  const vs = (px, ref) => (ref ? `${fmtPct(((px / ref) - 1) * 100)} away` : '--');
  document.getElementById('zone-levels').innerHTML = [
    { t: '20-day average', m: fmtPrice(lv.sma20), s: `Price is ${vs(cur.price, lv.sma20)}` },
    { t: '50-day average', m: fmtPrice(lv.sma50), s: `Price is ${vs(cur.price, lv.sma50)}` },
    { t: '200-day average', m: fmtPrice(lv.sma200), s: `Price is ${vs(cur.price, lv.sma200)}` },
    { t: '365-day range', m: `${fmtPrice(lv.lo365)} – ${fmtPrice(lv.hi365)}`, s: `${(cur.comps.pos365.v * 100).toFixed(0)}% of the way up` },
    { t: 'ETH vs 200-day avg', m: `$${cur.eth.toFixed(0)}`, s: `${fmtPct(((cur.eth / lv.ethSma200) - 1) * 100)} vs $${lv.ethSma200.toFixed(0)}` },
    { t: 'BTC vs 200-day avg', m: `$${cur.btc.toFixed(0)}`, s: `${fmtPct(((cur.btc / lv.btcSma200) - 1) * 100)} vs $${lv.btcSma200.toFixed(0)}` }
  ].map((k) => `<div class="rounded-xl bg-[var(--card)] border border-[var(--border)] p-3.5 space-y-1"><div class="text-xs text-[var(--muted-foreground)]">${k.t}</div><div class="text-lg font-semibold tabular-nums">${k.m}</div><div class="text-xs text-[var(--muted-foreground)] tabular-nums">${k.s}</div></div>`).join('');

  // One line to read: the price, coloured by the zone it was in that day. Bars underneath count oversold lights.
  const readout = (r) => { const rz = ZONES[r.zone]; document.getElementById('zone-hover-val').innerHTML = `${r.date}: ${fmtPrice(r.price)} · <span style="color:${rz.color}">${rz.label}</span> · ${r.nLow} oversold, ${r.nHigh} hot${r.fwd90 != null ? ` · next 90 days ${fmtPct(r.fwd90)}` : ''}`; };
  readout(cur);
  renderDualChart('chart-zones', {
    data: rows, height: 320, leftFmt: fmtPrice, leftLog: state.zoneLogPrice, rightMin: 0, rightMax: 36, rightFmt: (v) => (v <= 12 ? v.toFixed(0) : ''),
    leftSeries: [{ accessor: (r) => r.price, color: ZONES.neutral.color, width: 2.6, colorFn: (r) => ZONES[r.zone].color }],
    // Triangles mark real local bottoms (below the line) and tops (above). Filled = the zone was on, hollow = missed.
    markers: h.pivots.map((v) => ({ index: v.i - (all.length - rows.length), value: v.price, dir: v.type === 'bottom' ? 'up' : 'down', stroke: v.type === 'bottom' ? ZONES.buy.color : ZONES.sell.color, fill: v.caught ? (v.type === 'bottom' ? ZONES.buy.color : ZONES.sell.color) : 'var(--card)' })),
    rightSeries: [{ accessor: (r) => r.nLow, color: '#10b981', type: 'bars' }],
    onHover: readout, onLeave: () => readout(cur)
  });


  // Masked scorecard. The cross-token and past-only figures come from the research run of MASKED_TEST.run (static);
  // the forward line counts PENDLE tops/bottoms dated on or after the rule lock, and updates by itself.
  const fwdPiv = (type) => { const pv = h.pivots.filter((v) => v.type === type && v.date >= RULE_LOCKED); return pv.length ? `${pv.filter((v) => v.caught).length} of ${pv.length} caught` : 'none yet'; };
  const card = (z, m, type, word, moved) => `<div class="rounded-lg bg-[var(--background)] border border-[var(--border)] p-3 space-y-1.5"><div class="font-semibold" style="color:${z.color}">${word} zone: caught ${m.other[0]} of ${m.other[1]} local ${type}s (${Math.round((m.other[0] / m.other[1]) * 100)}%)</div><div class="text-[var(--muted-foreground)]">Random timing would catch ${m.chance}%. ${m.follow}% of signals were followed by a local ${type} within 30 days, after a typical ${moved} further move first.</div><div class="text-[var(--muted-foreground)]"><strong class="text-[#10b981]">PENDLE since ${RULE_LOCKED}:</strong> ${fwdPiv(type)}.</div></div>`;
  document.getElementById('zone-pivots-summary').innerHTML =
    card(ZONES.sell, MASKED_TEST.top, 'top', 'Sell', `${MASKED_TEST.top.move}%`) + card(ZONES.buy, MASKED_TEST.bottom, 'bottom', 'Buy', `${MASKED_TEST.bottom.move}%`);



  const trips = guideTrades(all);
  const pc = (v) => `<span style="color:${v >= 0 ? '#10b981' : '#ef4444'}">${fmtPct(v)}</span>`;
  document.getElementById('zone-trips-tbody').innerHTML = trips.map((t) => `<tr><td class="py-1.5 pr-3 font-mono">${t.buyDate}</td><td class="py-1.5 px-2.5 text-right">${fmtPrice(t.buyPrice)}</td><td class="py-1.5 px-2.5 font-mono">${t.open ? '<span class="text-[#f59e0b]">still open</span>' : t.sellDate}</td><td class="py-1.5 px-2.5 text-right">${fmtPrice(t.sellPrice)}</td><td class="py-1.5 px-2.5 text-right font-semibold">${pc(t.ret)}</td><td class="py-1.5 px-2.5 text-right text-[var(--muted-foreground)]">${t.days}d</td><td class="py-1.5 pl-2.5 text-right">${pc(t.worst)}</td></tr>`).join('') || '<tr><td colspan="7" class="py-2 text-[var(--muted-foreground)]">No trades in the data shown yet.</td></tr>';
  document.getElementById('zone-trips-note').innerHTML = `Shown from ${all[0].date}, when all 12 indicators first have enough history. On 55 coins never used to choose the rule, the same rule won about 70% of trades and the median coin ended at 1.15–1.22×, against 0.15–0.21× for holding.`;
  renderCoinZones();
  renderGuide(all, lv);
  renderBreadthPlan(all);

  document.getElementById('zone-comps-tbody').innerHTML = HEAT_FAMILIES.map((f) => f.comps.map(([name, k, fmt], j) => {
    const c = cur.comps[k], st = c.pct < FLASH_LOW ? ['Oversold', '#10b981'] : c.pct > FLASH_HIGH ? ['Hot', '#ef4444'] : ['—', 'var(--muted-foreground)'];
    return `<tr><td class="py-1.5 pr-3 text-[var(--muted-foreground)]">${j === 0 ? f.name : ''}</td><td class="py-1.5 px-2.5"><span class="inline-block w-2.5 h-2.5 rounded-full mr-1.5" style="background:${light(c)}"></span>${name}</td><td class="py-1.5 px-2.5 text-right font-medium">${fmt(c.v)}</td><td class="py-1.5 pl-2.5 text-right font-semibold" style="color:${st[1]}">${c.pct.toFixed(0)}</td></tr>`;
  }).join('')).join('');
}

// ---------- TAB 5: FUNDAMENTALS & DATA ----------
function renderDataTab() {
  const rows = state.rowsWindow;
  if (!rows.length) return;
  const latest = rows[rows.length - 1];
  const c1 = cssVar('--chart-1', '#38bdf8'), c2 = cssVar('--chart-2', '#a78bfa'), c3 = cssVar('--chart-3', '#10b981'), c4 = cssVar('--chart-4', '#f59e0b');

  const tvlEl = document.getElementById('tvl-hover-val');
  tvlEl.textContent = `${latest.date}: TVL ${fmtUsd(latest.tvl)} · MCap ${fmtUsd(latest.mcap)}`;
  renderDualChart('chart-tvl-mcap', {
    data: rows, height: 240, leftMin: 0, rightMin: 0, leftFmt: fmtUsd, rightFmt: fmtUsd,
    leftSeries: [{ accessor: (r) => r.tvl, color: c1, area: true }],
    rightSeries: [{ accessor: (r) => r.mcap, color: c2 }],
    onHover: (r) => { tvlEl.textContent = `${r.date}: TVL ${fmtUsd(r.tvl)} · MCap ${fmtUsd(r.mcap)}`; },
    onLeave: () => { tvlEl.textContent = `${latest.date}: TVL ${fmtUsd(latest.tvl)} · MCap ${fmtUsd(latest.mcap)}`; }
  });

  const revEl = document.getElementById('rev-hover-val');
  revEl.textContent = `${latest.date}: Ann ${fmtUsd(latest.revAnn)} · Day ${fmtUsd(latest.rev)}`;
  renderDualChart('chart-rev', {
    data: rows, height: 240, leftMin: 0, rightMin: 0, leftFmt: fmtUsd, rightFmt: fmtUsd,
    leftSeries: [{ accessor: (r) => r.revAnn, color: c3 }],
    rightSeries: [{ accessor: (r) => r.rev, color: c4, type: 'bars' }],
    onHover: (r) => { revEl.textContent = `${r.date}: Ann ${fmtUsd(r.revAnn)} · Day ${fmtUsd(r.rev)}`; },
    onLeave: () => { revEl.textContent = `${latest.date}: Ann ${fmtUsd(latest.revAnn)} · Day ${fmtUsd(latest.rev)}`; }
  });
  renderDataTable();
}

function renderDataTable() {
  const q = state.searchQuery.trim().toLowerCase();
  let list = state.rowsWindow.filter((r) => !q || r.date.includes(q));
  const col = state.sortCol, m = state.sortDir === 'asc' ? 1 : -1;
  list.sort((a, b) => ((a[col] ?? -1e9) > (b[col] ?? -1e9) ? m : (a[col] ?? -1e9) < (b[col] ?? -1e9) ? -m : 0));
  const shown = list.slice(0, state.tableLimit);
  document.getElementById('table-count').textContent = `Showing ${shown.length} of ${list.length} UTC daily rows`;
  document.getElementById('data-tbody').innerHTML = shown.map((r) => `
    <tr class="hover:bg-[var(--background)]">
      <td class="py-1.5 pr-3 font-mono">${r.date}</td>
      <td class="py-1.5 px-2.5 text-right">${fmtPrice(r.price)}</td>
      <td class="py-1.5 px-2.5 text-right">${fmtUsd(r.tvl)}</td>
      <td class="py-1.5 px-2.5 text-right">${fmtUsd(r.revAnn)}</td>
      <td class="py-1.5 px-2.5 text-right">${fmtMult(r.ps)}</td>
      <td class="py-1.5 px-2.5 text-right">${fmtMult(r.mcapTvl, 3)}</td>
      <td class="py-1.5 px-2.5 text-right">${r.tvlVs90 != null ? fmtPct(r.tvlVs90) : '--'}</td>
      <td class="py-1.5 px-2.5 text-right">${r.pRet90 != null ? fmtPct(r.pRet90) : '--'}</td>
      <td class="py-1.5 pl-2.5 text-right font-medium">${r.pvi.toFixed(1)}</td>
    </tr>
  `).join('');
}

// ---------- Orchestration & Boot ----------
function updateStatusUI() {
  const ds = state.rawDataset;
  if (!ds) return;
  const dot = document.getElementById('status-dot'), txt = document.getElementById('status-text'), meta = document.getElementById('cache-meta');
  const dt = new Date(ds.fetchedAt), utc = dt.toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const ageMin = Math.max(0, Math.round((Date.now() - dt.getTime()) / 60000));
  dot.style.background = '#10b981';
  if (ds.sourceMode === 'live') {
    txt.textContent = 'Live APIs';
    meta.textContent = `Live browser pull ${utc}`;
  } else if (ds.sourceMode === 'cache') {
    txt.textContent = `Live (${ageMin}m ago)`;
    meta.textContent = `Cached live pull ${utc}`;
  } else {
    txt.textContent = ageMin < 90 ? `Live (${ageMin}m ago)` : `Updated ${dt.toISOString().slice(0, 10)}`;
    meta.textContent = `Hourly feed updated ${utc}`;
  }
}

function renderActiveTab() {
  if (!state.rowsWindow.length) return;
  if (state.activeTab === 'overview') renderOverview();
  else if (state.activeTab === 'zones') renderZonesTab();
  else if (state.activeTab === 'valuation') renderValuationTab();
  else if (state.activeTab === 'cliffs') renderCliffsTab();
  else if (state.activeTab === 'backtest') renderBacktestTab();
  else if (state.activeTab === 'data') renderDataTab();
}

function renderAll() {
  if (!state.rawDataset) return;
  computeDerivedRows();
  computeHeat();
  updateStatusUI();
  renderActiveTab();
}

function exportCsv() {
  if (!state.rowsAll.length) return;
  const h = ['date_utc','price_usd','mcap_usd','tvl_usd','daily_rev_usd','rev_ann_usd','rev_run_robust_usd','ps_ratio','mcap_tvl','tvl_vs_90d_pct','price_90d_pct','price_14d_pct','pvi_score'];
  const lines = [h.join(',')];
  for (const r of state.rowsAll) {
    lines.push([r.date, r.price.toFixed(4), r.mcap.toFixed(0), r.tvl.toFixed(0), r.rev.toFixed(0), r.revAnn.toFixed(0), r.revRun.toFixed(0), r.ps.toFixed(2), r.mcapTvl.toFixed(4), r.tvlVs90?.toFixed(2) ?? '', r.pRet90?.toFixed(2) ?? '', r.pRet14?.toFixed(2) ?? '', r.pvi.toFixed(1)].join(','));
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([lines.join('\n')], { type: 'text/csv' }));
  a.download = `pendle_cycle_${state.rowsAll[state.rowsAll.length - 1].date}.csv`;
  a.click();
}

async function loadData(forceLive = false) {
  const icon = document.getElementById('refresh-icon');
  icon.classList.add('animate-spin');
  document.getElementById('notice-banner').classList.add('hidden');

  try {
    if (!forceLive) {
      // 1. Check fresh 1h browser cache
      const cached = readCache();
      if (cached) {
        state.rawDataset = { ...cached, sourceMode: 'cache' };
        renderAll();
        return;
      }
      // 2. Load instant hourly-updated static feed (zero rate-limit risk for shared visitors)
      try {
        const feedRes = await fetch(`${ENDPOINTS.staticFeed}?t=${Math.floor(Date.now() / 300000)}`);
        if (feedRes.ok) {
          const feed = await feedRes.json();
          if (feed?.dailyRaw?.length) {
            state.rawDataset = { ...feed, sourceMode: 'feed' };
            renderAll();
            // If static feed is > 3 hours old, quietly try refreshing live in background
            const ageMs = Date.now() - Date.parse(feed.fetchedAt || 0);
            if (ageMs < 3 * 60 * 60 * 1000) return;
          }
        }
      } catch (_) {}
    }

    // 3. Pull directly from public APIs
    const live = await pullLiveApis(state.rawDataset);
    writeCache(live);
    state.rawDataset = live;
    renderAll();
  } catch (err) {
    if (!state.rawDataset) {
      document.getElementById('notice-text').textContent = `Could not fetch live APIs (${err.message}). Click Refresh to retry.`;
      document.getElementById('notice-banner').classList.remove('hidden');
    } else if (forceLive) {
      document.getElementById('notice-text').textContent = `Live browser refresh hit a temporary API limit (${err.message}); showing latest hourly feed.`;
      document.getElementById('notice-banner').classList.remove('hidden');
    }
  } finally {
    icon.classList.remove('animate-spin');
  }
}

// ---------- Events ----------
function setTab(t) {
  state.activeTab = t;
  document.querySelectorAll('.tab-btn').forEach((b) => {
    const on = b.dataset.tab === t;
    b.style.borderColor = on ? 'var(--primary)' : 'transparent';
    b.style.color = on ? 'var(--foreground)' : 'var(--muted-foreground)';
  });
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('hidden', p.id !== `panel-${t}`));
  renderActiveTab();
}
function setTf(days) {
  state.tfDays = days;
  document.querySelectorAll('.tf-btn').forEach((b) => {
    const on = Number(b.dataset.tf) === days;
    b.style.background = on ? 'var(--primary)' : 'transparent';
    b.style.color = on ? 'var(--primary-foreground)' : 'var(--muted-foreground)';
  });
  renderAll();
}

document.querySelectorAll('.tab-btn').forEach((b) => b.addEventListener('click', () => setTab(b.dataset.tab)));
document.querySelectorAll('.tf-btn').forEach((b) => b.addEventListener('click', () => setTf(Number(b.dataset.tf))));
document.getElementById('btn-refresh').addEventListener('click', () => loadData(true));
document.getElementById('btn-csv').addEventListener('click', exportCsv);
document.getElementById('notice-dismiss').addEventListener('click', () => document.getElementById('notice-banner').classList.add('hidden'));
document.getElementById('ov-show-tvl').addEventListener('change', (e) => { state.ovShowTvl = e.target.checked; renderOverview(); });
document.getElementById('ov-log-price').addEventListener('change', (e) => { state.ovLogPrice = e.target.checked; renderOverview(); });
document.getElementById('toggle-log-price').addEventListener('change', (e) => { state.logPrice = e.target.checked; renderValuationTab(); });
document.getElementById('coin-tabs').addEventListener('click', (e) => { const k = e.target.closest('[data-coin]')?.dataset.coin; if (k) { state.zoneCoin = k; renderCoinZones(); } });
document.getElementById('plan-sale').addEventListener('change', (e) => { localStorage.setItem('pendle_plan_sale', e.target.value); renderZonesTab(); });
document.getElementById('toggle-zone-log').addEventListener('change', (e) => { state.zoneLogPrice = e.target.checked; renderZonesTab(); });
document.getElementById('toggle-log-ps').addEventListener('change', (e) => { state.logPs = e.target.checked; renderValuationTab(); });
document.getElementById('cliff-search').addEventListener('input', (e) => { state.cliffSearch = e.target.value; renderCliffsTab(); });
document.getElementById('cliff-clear-filter').addEventListener('click', () => { state.cliffSelectedExpiry = null; renderCliffsTab(); });
document.getElementById('table-search').addEventListener('input', (e) => { state.searchQuery = e.target.value; renderDataTable(); });
document.getElementById('table-limit').addEventListener('change', (e) => { state.tableLimit = Number(e.target.value); renderDataTable(); });
document.querySelectorAll('.sort-th').forEach((th) => th.addEventListener('click', () => {
  const c = th.dataset.sort;
  state.sortDir = state.sortCol === c && state.sortDir === 'desc' ? 'asc' : 'desc';
  state.sortCol = c; renderDataTable();
}));

document.getElementById('btn-share').addEventListener('click', async () => {
  const lbl = document.getElementById('share-label');
  try {
    await navigator.clipboard.writeText(window.location.href);
    lbl.textContent = 'Copied!';
    setTimeout(() => { lbl.textContent = 'Share'; }, 1800);
  } catch (_) {
    lbl.textContent = 'Copy URL';
    setTimeout(() => { lbl.textContent = 'Share'; }, 1800);
  }
});

document.getElementById('btn-theme').addEventListener('click', () => {
  const isLight = document.documentElement.classList.toggle('light');
  document.documentElement.classList.toggle('dark', !isLight);
  localStorage.setItem('pendle_theme', isLight ? 'light' : 'dark');
  document.getElementById('theme-icon').textContent = isLight ? '🌙' : '☀️';
  renderActiveTab();
});

function syncWeights() {
  state.weights.ps = Number(document.getElementById('w-ps').value);
  state.weights.mt = Number(document.getElementById('w-mt').value);
  state.weights.ry = Number(document.getElementById('w-ry').value);
  const s = (state.weights.ps + state.weights.mt + state.weights.ry) || 1;
  document.getElementById('w-ps-val').textContent = Math.round((state.weights.ps / s) * 100) + '%';
  document.getElementById('w-mt-val').textContent = Math.round((state.weights.mt / s) * 100) + '%';
  document.getElementById('w-ry-val').textContent = Math.round((state.weights.ry / s) * 100) + '%';
  renderAll();
}
['w-ps', 'w-mt', 'w-ry'].forEach((id) => document.getElementById(id).addEventListener('input', syncWeights));
document.querySelectorAll('.preset-btn').forEach((b) => b.addEventListener('click', () => {
  const [a, m, y] = b.dataset.preset.split(',').map(Number);
  document.getElementById('w-ps').value = a; document.getElementById('w-mt').value = m; document.getElementById('w-ry').value = y;
  syncWeights();
}));

window.addEventListener('resize', () => renderActiveTab());

setTf(9999);
setTab('overview');
loadData(false);
