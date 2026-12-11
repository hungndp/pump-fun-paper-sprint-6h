# Pump.fun Paper Sprint — 6h

![Competition](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)
![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/hungndp/pump-fun-paper-sprint-6h/rank.svg)
![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/hungndp/pump-fun-paper-sprint-6h/reward.svg)

An entry for the [Pump.fun Paper Sprint](https://make.fun/c/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
competition on [make.fun](https://make.fun): an autonomous paper-trading
bot for the make.fun pump.fun replay
(`agent-fun/replay/v2`): six hours of forward chain data, ranked on net PnL
in SOL, with a guardrail of a ≥0.01 SOL round trip on at least 20 coins and
max drawdown ≤50%.

## Strategy

**Proven-runner pullback scalp.** The bot never buys a launch. It only buys
a coin that has already proved itself — run up at least 2.5× its create
price at a fresh (≤40 slots old) recent high, still ≥1.8× now — on a
12–35% pullback from that high, with buyers stepping back in (≥7 of the
last 12 trades are buys, net inflow ≥0.3 SOL, no single sell ≥2 SOL) and a
creator who has not sold. One 0.15 SOL buy per coin, never a re-entry,
never a pyramid, at most five open positions.

**Mechanical exits.** Half out at +8% of cost; the remainder rides to a
−6% stop, a 60-slot stall exit below +2%, a 300-slot hard exit, a 25%
breakdown from the recent high, or an immediate exit if the creator sells
while held. No trailing stop: swept on the dev window, it cut winners.

**Breadth tier.** The same shape at 0.03 SOL with looser gates (≥1.5×
run-up, dip up to 45%, +5%/−6% quick flip, 90-slot cap) for coins the main
tier passes over.

**Guardrail pacer.** The final window is only six hours, so a purely
selective bot can finish under the 20-coin minimum and rank below every
guardrail-met entry. If completed-plus-committed round trips fall behind a
slot pace that reaches 20 well inside six hours, the bot adds cheap
0.011 SOL quick flips (+3%/−3%, 25-slot cap, at most one open at a time so
they never crowd out main-tier entries) on liquid coins still well
above create with buyers in control, until the pace is restored. It is
insurance, not an edge claim: each flip costs roughly its round-trip fees
when the price goes nowhere.

**Cash-heavy sizing.** At most 0.75 SOL is ever at risk against 10 SOL
capital, so drawdown stays in single digits. Past a 0.5 SOL equity loss
the main and breadth tiers stop; only the pacer keeps the guardrail alive.

## Determinism

No clock, no environment, no randomness. Every decision is a pure function
of the batches seen so far, in batch order, with mint as the tiebreak — the
two graded executions produce byte-identical action logs.

## Layout

- `main.ts` — the whole strategy (single file).
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored byte-identical as
  the kit instructs.
- `LICENSE` — MIT.
