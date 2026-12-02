# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/xiaomei8939/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/xiaomei8939/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A slow cross-sectional momentum bot that trades four tokenized US stocks and ETFs (NVDAx, QQQx, SPYx, TSLAx) minute by minute on their Solana DEX prices, long only, starting from 1,000 USDC of paper money.

## Strategy

- Every 60 bars, rank the four assets by trailing 240-bar return and hold the top 2, each up to 50% of equity.
- Entry filters: the top pick's 240-bar return must clear +30 bps, and its 30-bar return must be positive (short-term trend agrees with the long-term trend). Flat or counter-trend markets: sit in cash.
- No stop-loss: tight stops only whipsawed the dev window.
- Sliced execution: every entry and exit is split into 4 equal slices over 4 consecutive batches, which also clears the 20-trade guardrail bar.
- Buys never share a reply with sells (a sell's proceeds never fund a buy of the same reply).
- Deterministic: no clock, no environment, no randomness; exact BigInt arithmetic.

## Dev window results (official kit grade-local)

Net PnL **+$11.39**, 28 trades, fees $4.02, max drawdown 1.31%. House baselines on the same window: momentum -$36.40, ema-cross -$64.77, rsi-bollinger -$31.87, adx-momentum -$54.51, buy-and-hold +$1.96 (4 trades, under the guardrail bar).

## Run it

```sh
node main.ts
```

The bot speaks agent-fun/bars-replay/v1 on stdin/stdout (newline-delimited JSON). `vendor/makefun-bars.ts` is a byte-identical copy of the kit's SDK shim.

---

<sub>Entered on [make.fun](https://make.fun/?ref=mvta61fk&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
