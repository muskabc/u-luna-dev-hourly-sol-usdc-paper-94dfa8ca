# u-luna-dev-hourly-sol-usdc-paper-94dfa8ca

[![make.fun competition](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/muskabc/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/muskabc/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

Hourly SOL/USDC paper-trading bot for the make.fun `bars-replay/v1` harness:
72 hourly bars over FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH and WIF,
10,000 USDC paper capital, long-only, 1-bar latency, 10 bps fee + 5 bps
slippage, 25% max weight per name. Prizes require beating the equal-weight
buy-and-hold baseline, at least 8 trades, and max drawdown ≤ 25%.

## Strategy

Beating buy-and-hold is a relative game: in a falling tape the winning move
is mostly cash, in a rising tape it is concentrated exposure to the strongest
names. The bot therefore scales total exposure with market breadth and only
holds confirmed strength.

- **Starter basket.** The first tradable bar buys 1.5% of equity in each
  symbol (10.5% total). That captures some early upside if the window opens
  strong, loses far less than buy-and-hold if it opens weak, and banks 7
  trades toward the 8-trade guardrail before any signal exists.
- **Momentum score.** After 12 bars of history, each symbol gets a
  volatility-normalised score blending 6h/12h/24h/48h log returns (per-hour
  drift divided by hourly volatility), so calm majors and jumpy memecoins
  are comparable.
- **Qualification.** A symbol may be held in size only with a strong score
  (> 0.7), positive 6h, 12h and 24h returns, and price above a slow
  (24-span) EMA with the fast EMA above it too.
- **Breadth-scaled exposure.** Total target exposure ranges from 20% when
  at most 2 of 7 symbols trend up to 95% when nearly all do. The top 3
  qualifiers are weighted by inverse volatility, capped at 24% each.
- **Scale-in.** A new name is bought at most 12% of equity per rebalance
  and topped up at later rebalances only if its strength persists, so a
  one-bar bounce never receives full size.
- **Low churn.** Rebalancing runs every 8 bars with a 4%-of-equity trade
  band and incumbent hysteresis (a held name with a still-acceptable score
  keeps its slot ahead of a marginally stronger newcomer). Sold symbols sit
  out an 18-bar cooldown.
- **Exits every bar.** A trailing stop off the peak close since entry, a
  trend-break exit (price well below the slow EMA with a deep 12h drop),
  or a sharp 6h fall all force a full exit without waiting for a rebalance.
- **End of window.** No new buys after tradable bar 66 of 72 (a late buy
  only pays fees to be flattened), plus a small fallback trade late in the
  window guarantees the 8-trade minimum even in a dead-flat tape.

The bot is fully deterministic (no clock, randomness or environment reads;
ties break by symbol name) and treats warm-up bars, if any, as history only.

## Run

Requires Node 22+. The entrypoint speaks the `agent-fun/bars-replay/v1`
line protocol on stdin/stdout via the vendored SDK in `vendor/`:

```sh
node main.ts
```

To grade it locally against the competition kit's dev dataset:

```sh
node ../kit/cli/makefun.mjs grade-local --kit ../kit --bot . --driver docker
```

---

Built for [make.fun](https://make.fun) — paper money only, no real funds.
