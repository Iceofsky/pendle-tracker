# Bottom Entry and Top Exit Guide

Research run 2026-12-17. Daily data 2019 to 2026-12-16 for 64 Binance-listed coins, plus macro (FRED), stablecoin
supply and DeFi TVL (DefiLlama), Fear & Greed, and BTC/ETH futures funding.

## How it was tested

- **Rules were picked on one set and judged on another.** Design set: the 9 coins used to build the zones
  (PENDLE, ETH, BTC, LINK, AAVE, UNI, CRV, SOL, LDO), before June 2024. Judged on: 55 other coins never used
  before, and all coins from June 2024 on.
- **No lookahead.** Every indicator is ranked only against its own past. Macro series are shifted by their
  publication delay (M2 by 40 days, Fed balance sheet by 2 days, daily series by 1 day).
- **Local bottom / top:** the lowest / highest close within 30 days either side. Chance baselines come from
  shifting the signal series in time, which keeps its clustering.

## 1. The zones time turns, but do not make money on their own

On the 55 unseen coins, the zones caught **37% of local bottoms** (chance 21%) and **59% of local tops** (chance 37%).

The first buy-zone day was a poor entry: median 90-day return **−7%**, 42% winners. A random day gave −10%:
most altcoins trended down over the period.

The zones beat holding mostly because holding lost: buy-and-hold turned 1 into 0.21× on the median unseen coin.

## 2. Bottom entry

| Entry after a buy zone (55 unseen coins) | Trades | 90d median | Win % |
|---|---|---|---|
| First buy-zone day | 444 | −7% | 42% |
| First close above 20-day average | 443 | −6% | 45% |
| First 20-day breakout (close above prior 20-day high) | 358 | −1% | 49% |
| Market breadth thrust (share of coins above 200d jumps 15 pts) | 190 | +15% | 61% |

Full round trips (enter, then hold until the exit rule below), median coin:

| Strategy | Unseen coins | All coins since Jun 2024 | Design coins before Jun 2024 |
|---|---|---|---|
| Buy and hold | 0.21× | 0.15× | 1.43× |
| First buy-zone day, exit on 20d break | 0.53× | 0.91× | 0.75× |
| 20-day breakout, exit on 20d break | 0.96× | 1.11× | 0.56× |
| **20-day breakout only while BTC > 200d avg** | **1.15× (68% win)** | **1.22× (78% win)** | 0.87× (11 trades) |

**Rule:** after a buy zone, wait up to 60 days for a close above the prior 20-day high, and only take it while
BTC is above its 200-day average.

**Caveats.**
- The BTC filter mainly works by skipping 2022 and 2026, when bear markets kept making lower lows.
- It also skips early-recovery buys such as 2020.
- It rests on about 20 separate entry months, and it was weak on the design coins. Treat it as the best-supported
  rule, not a proven one.

**Stops hurt.** Every stop tested (−20%, −25%) lowered results. Altcoins whipsaw through stops near bottoms.

## 3. Top exit

| Exit after a sell zone (55 unseen coins) | Exit vs zone start | Fell over next 90d |
|---|---|---|
| Sell on the first sell-zone day | 0% | 58% |
| First close below 20-day average | −3% | 68% |
| 15% trailing stop from the high | −4% | 67% |
| Ladder: 1/3 at each of the above | −1% | 65% |

Since June 2024 the same exits were followed by falls in 79–81% of cases.

On the design data alone, selling on the first flash was best. The ladder is never the worst choice in any period,
so it is the recommended rule:

1. Sell zone flashes: sell 1/3.
2. First close below the 20-day average: sell 1/3.
3. Close 15% below the highest close since the flash: sell the rest.

## 4. BTC and ETH are different

For BTC and ETH, which trended up over the period, zone round trips lost to holding (BTC 0.54× vs 6.9×). The
sell zone fires early in bull markets: it is on 38% of BTC days.

Holding only while price is above the 200-day average did best: BTC 10.9×, ETH 16.5×. Use the zones for
altcoins and the 200-day trend for BTC and ETH.

## 5. Macro, liquidity, sentiment, funding

No single series predicted 90-day returns in both periods.

What held up was **extremes as turn markers** for the altcoin index (base rate: 19% of days are within 10 days of
a local bottom, 19% of a top):

- **Bottom side:** very low breadth (33% near a bottom), very high VIX (37%), very wide credit spreads (39%) and
  altcoins badly lagging BTC (36%) clustered near bottoms.
- **Top side:** extreme fear never coincided with a top (0%), and high ETH funding never with a bottom (0%).

Combined into a count of 8 stress flags (Fear & Greed, breadth, VIX, credit spread, altcoins vs BTC, BTC vs 200d,
S&P vs 200d, BTC funding):

- **3+ stress flags:** near a bottom 24% of days (2019 to May 2024) and 48% (since June 2024), but the median
  90 days after was still −7% to −8%.
- **4+ stress flags (8 closed episodes):** the altcoin index typically fell another 33% before turning.
- **3+ euphoria flags since June 2024:** 62% of days were near a top, and every one was followed by a 90-day loss
  (median −40%).

## 6. Where things stood on 2026-12-16

- **Macro:** 5 of 8 stress flags (Fear & Greed, breadth, credit spread, BTC vs 200d, S&P vs 200d); breadth was
  at 5% of coins above their 200-day average.
- **PENDLE:** buy zone armed since 2026-12-04. The entry trigger was a close above $1.21 (+48%), and BTC was
  36% below its 200-day average. **Verdict: wait.**
- **ETH and TAO:** buy zone armed, same BTC block. **UNI:** watch zone only.

The live checklist on the Buy / Sell Zones tab updates these steps every day.

## 7. Selling part now and buying back (added 2026-12-17)

Cases like PENDLE in December 2026: an altcoin in a buy zone, below 0.65× its 200-day average, with breadth under
10%. 229 cases from 21 separate months; one-year value vs holding.

**Overall picture:**
- Typical further low within 180 days: −34%, reached a median of 90 days later.
- Back to the starting price within a year: 61% of cases.
- Coins already 88%+ below their all-time high fared better. In the closest match to PENDLE (30 cases, 11 months),
  the further low was −17% and selling beat holding only half the time.

| Plan | vs holding (median) | Beat holding | V-rebound cost (median / worst) |
|---|---|---|---|
| Sell all, stay in cash a year | +100% | 79% | very large |
| Sell all; buy back 1/3 at −20/−35/−50%, rest on checklist ENTER | +16% | 56% | — |
| **Sell 1/2, same buy-back** | **+8%** | **56%** | **−14% / −37%** |
| Sell 1/3, same buy-back | +5% | 56% | −9% / −25% |
| Sell 1/2, also buy back on a breadth thrust | −4% | 42% | −11% / −24% |

**What it means:**
- Dip levels alone lost to waiting.
- The buy-back trigger that added value was the checklist's (a 20-day breakout while BTC is above its 200-day
  average).
- A breadth thrust (share of 64 coins above their 200-day average up 15+ points from its 20-day low) is insurance
  against a V: it cuts the worst case but costs on average.

The Buy / Sell Zones tab shows breadth, thrusts and these buy-back levels from any sale price you enter.
