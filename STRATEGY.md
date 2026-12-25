# Strategy — pump-sprint-dec25

Paper trading only, inside make.fun's `pumpfun-replay/v2` harness
(10 SOL paper capital, max 5 open positions, order cap 1% of real
reserves, 2-slot latency, ~1.25% curve fees). No keys, no funds, no
network. Fully deterministic: event stream + harness state only.

Benchmark is holding cash, and the guardrail needs a ≥0.01 SOL round
trip on ≥20 coins with max drawdown ≤50% — so the bot trades small and
often enough to qualify, but only on evidence of real demand.

## Real-quote discipline

All liquidity/flow decisions use **real** quote reserves
(`real_quote_reserves`) and each trade's actual `quote_amount` — real SOL
that moved — never virtual reserves (which start near 30 SOL on a fresh
curve and would pass everything). Stakes are 0.6% of real quote reserves,
clamped to 0.011–0.025 SOL, always under the harness 1% cap, with an
800 bps buy-slippage cap so a curve that ran away during the 2-slot
latency is rejected rather than filled at a fantasy price.

## Entry filters (all must pass; evaluated only for mints that just traded)

- Age 45–2,400 slots since create (skip snipe chaos and stale curves).
- Real quote reserves 2–25 SOL.
- ≥12 buys from ≥8 unique buyers; lifetime buy quote ≥2.2× sell quote.
- No single buyer above 35% of buy quote (whale-puppet filter).
- Recency: in the last 300 slots, ≥4 buys and buy quote ≥1.8× sell quote
  (a curve now being sold into is a rug pattern, not momentum).
- Price proxy (`virtual_quote/virtual_token`) up 15–120% from first
  observation, and no more than 18% below its peak.
- Creator has never sold (a creator sell blacklists the mint forever).
- One buy per mint ever; max 5 concurrent; max 70 buys per run.
- Drawdown brake: equity (cash + position cost) 6% below its peak stops
  new entries; exits keep running.

## Exits (sell all, 2,000 bps slippage)

Take profit +28%; stop loss −12%; trailing stop arms at +18% peak gain
and fires on a 9% fall from peak; time stop 1,200 slots; liquidity stop
if real quote reserves fall below 1 SOL; immediate exit on creator sell.

## Dev grade-local (driver process, 128,058-event dev dataset)

v1 timed out at 600s (full-universe scan per batch); v2 made candidate
evaluation event-driven and loosened filters slightly. v2 result,
exactly as printed by `grade-local`:

- net PnL **-0.121434876 SOL** (return -0.012143487, 90% interval
  -0.199176922 .. -0.048015055 SOL)
- 126 fills over 63 coins, **63 round trips**, win rate 0.285714285,
  **max drawdown 0.013287783**, 6 rejected, 4 failed
- fees 0.036697775 SOL curve + 0.013650000 SOL tx; at 2x fees
  net PnL -0.170020734 SOL
- **guardrails met** (63 coins hold a round trip of at least
  0.010000000 SOL, drawdown ok)
- L1 regrade reproduced byte for byte; ranked yes, prize no
  (below hold cash on the dev window)

Honest read: on the dev window this loses to holding cash — fee drag
(~0.05 SOL) plus a 28.6% win rate at these exit levels is not enough.
The final window is a different 6 hours; the small stakes keep drawdown
at 1.3%, so the entry qualifies and ranks, but it needs the final
window's momentum to pay better than dev did.

Validated locally before submission.

## Pre-deadline risk note (25 Dec check)

Fee hurdle, from the dev numbers above: total fees 0.050347775 SOL over
63 round trips is about 0.00080 SOL per round trip, i.e. roughly
3.2-7.3% of a single 0.011-0.025 SOL stake before any price move.
That is why the low 1.33% max drawdown must not be read as profitability:
guardrails were met on dev, but net PnL was still -0.121 SOL versus
holding cash. Do not raise stake size to chase the guardrail; the
existing small-stake sizing is the risk control, and any parameter
retune needs a fresh grade-local run rather than a deadline-day guess.
