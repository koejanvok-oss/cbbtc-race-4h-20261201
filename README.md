# cbbtc-race-4h-20261201

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/koejanvok-oss/cbbtc-race-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/koejanvok-oss/cbbtc-race-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A long-only cbBTC scalp bot for the make.fun BTC scalp race. It invests in two sleeves inside its single position: a core sleeve that buys half its cash at the first bar and the rest on the first dip of 100 bps or more below the window's open (or very late as a fallback), then holds to the end of the window; and a paced clip sleeve that trades $120 clips in the 10:15–14:15 UTC block, entering on a small dip or a short momentum burst that has just paused and exiting at +30 / −20 bps or after 30 bars, so it clears the 20-trade bar with margin. A full-size round trip costs about 40 bps at this pool's depth, so the clips stay small and the core rides the trend. Every decision is a pure function of the bars seen so far: no wall clock, no network, no environment reads, no randomness.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>
