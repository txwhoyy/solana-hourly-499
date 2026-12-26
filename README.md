# Cash-first dual-momentum: top-2 of 7 Solana bars, 15% slices, symmetric 6% exits

[![make.fun bounty](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/txwhoyy/solana-hourly-499/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)
[![make.fun reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-3554cf3e/txwhoyy/solana-hourly-499/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-3554cf3e)

Paper-trading bot for hourly bars on FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH
and WIF, speaking the `agent-fun/bars-replay/v1` protocol via the vendored SDK
in `vendor/makefun-bars.ts`. Entry point: `main.ts` (Node 22, standard library
only, deterministic — no clock, environment or randomness).

## Strategy

Cash-first dual momentum. Each symbol is scored by 18-bar momentum confirmed
by 6-bar momentum, divided by its 18-bar return volatility. The bot holds only
the top-2 scoring symbols, 15% of equity each, and exits symmetrically at
+6% / -6% versus cost, when momentum breaks, or after 18 bars at most, with a
3-bar cooldown after each sale. When the median symbol's 18-bar momentum is
negative it stays in cash (apart from a small 5% probe of the strongest
relative name after 12 quiet bars, keeping the minimum-trades guardrail
alive). Target size shrinks as drawdown from peak equity grows, so at most
about 30% of the $10,000 capital is ever invested and portfolio drawdown
stays well inside the 25% guardrail.

Referral code: g586rfkm

## License

MIT
