# Pendle Cycle & Valuation Tracker

Live, zero-auth web dashboard tracking Pendle's full 2023–present valuation cycle, forward-looking cyclical entry/exit signals, walk-forward backtests, and upcoming Ethereum PT maturity cliffs.

## Live Data Sources (No API Keys)
- **DefiLlama TVL:** `https://api.llama.fi/protocol/pendle`
- **DefiLlama Daily Revenue & Fees:** `https://api.llama.fi/summary/fees/pendle?dataType=dailyRevenue|dailyFees`
- **Binance Vision (2023+ Daily Price):** `https://data-api.binance.vision/api/v3/klines?symbol=PENDLEUSDT&interval=1d`
- **CoinGecko (Trailing 365d Exact MCap):** `https://api.coingecko.com/api/v3/coins/pendle/market_chart?vs_currency=usd&days=365&interval=daily`
- **Pendle v2 Markets (Active ETH Mainnet Maturity Cliffs):** `https://api-v2.pendle.finance/core/v1/1/markets?limit=100&is_active=true`

## Auto-Updating Architecture
- A GitHub Actions cron workflow (`.github/workflows/update-data.yml`) runs every hour to pull fresh live data into `data/pendle.json`, so visitors get instant loads with zero upstream rate-limit errors.
- Visitors can also click **Refresh** in the UI to re-fetch live data directly from the public APIs in their browser (cached for 60 minutes in `localStorage`).

## Local Preview
```bash
node scripts/fetch-data.mjs
npx serve .   # or: python3 -m http.server 8080
```

## PVI (Pendle Valuation Index) Method
- **Pillars:** P/S, MCap/TVL and inverse revenue yield on TVL, each turned into a percentile and weighted (default 50/30/20).
- **De-noised inputs:** daily revenue is very lumpy (single days up to ~250× the median), so the PVI uses a 90-day run-rate in which each day is capped at 5× its trailing 90-day median. MCap and TVL are 7-day geometric means. The displayed "30d × 12" annualized revenue is unchanged.
- **Causal ranks:** each day is ranked only against days up to itself (trailing 6M/1Y/2Y window, or expanding for ALL). The historical PVI line therefore carries no lookahead; the first 90 days are warm-up and are excluded from tests.
- **Test:** the Backtest tab reports forward returns by PVI bucket and a Spearman IC vs. forward 30d/90d returns, with a circular-shift permutation p-value (daily rows overlap, so ~1,000 rows are only ~10 independent 90-day windows).

## Buy / Sell Zones
- **Indicators:** 12 in three families (price overbought/oversold, ETH/BTC regime, TVL and revenue trend). Each is ranked against its own history up to that day. One "flashes" oversold in its bottom 20% and hot in its top 20%.
- **Zones need several flashing at once:** buy zone = 9+ of 12 oversold, watch = 5–8 oversold (historically too early), sell zone = 3+ of 12 hot. The counts come from what followed each case in 2024–2026; the tab shows those outcomes live, with recent days weighted more (365-day half-life).
- **Chart:** the price line is coloured by the zone it was in that day, with bars counting oversold indicators.
- **Why these families:** a scan of 27 indicators found 90-day mean reversion in price, the ETH/BTC regime and TVL trend carried the signal. P/S-style valuation and trend-following did not.
- **Data:** PENDLE, ETH and BTC daily closes from Binance (`majors` in `data/pendle.json`), so all three line up to the day.
- **Limits:** about 3 years of history and only 3–5 separate episodes per zone. A buy zone has meant "bounce likely, often after a further dip", not "the bottom".
- **Rule locked 2026-12-17:** the 12 indicators, the 20/80 flash levels and the 9 / 5 / 3 counts are frozen (`RULE_LOCKED` in `app.js`). Do not re-tune them. The tab's track record tags every buy signal after that date as a forward test; earlier ones come from the history the rule was designed on.

### Masked top / bottom test

The "Can the Zones Predict the Next Top and Bottom?" card shows only results from data the rule never saw (research run 2026-12-17): eight other tokens the rule was never fitted to, and PENDLE with the rule re-chosen monthly from past data only. PENDLE tops and bottoms before the rule lock are listed as "Before lock" and are not evidence; the chart shades that history. Tops and bottoms dated after the lock are counted automatically as the forward test.

### Entry / exit guide

A research-backed bottom-entry and top-exit guide (64 coins, macro, liquidity, sentiment and funding data, tested on coins and dates not used to pick the rules) is in [docs/entry-exit-guide.md](docs/entry-exit-guide.md). The Buy / Sell Zones tab shows a live PENDLE checklist for it.
