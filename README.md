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
