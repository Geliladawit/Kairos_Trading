# Limitations — what this mock does not prove

This submission demonstrates the *rules engine and ledger* under the assessment's
synthetic contract. It intentionally does not implement or prove:

- **Production orderbook precision** — real Kalshi books have finer price
  granularity per market, queue position, and implied-price edge cases the 1¢
  grid mock ignores.
- **Real fees** — the 1¢/contract/side fee is a deterministic test rule, not the
  exchange schedule; production sizing must use conservative per-market fee
  allowance.
- **API budgets/backoff** — the scenario's 2/4/8/16/30s backoff, rate limits and
  `client_order_id` dedup semantics are unimplemented (no network exists).
- **Authentication / account connection** — none, by design.
- **Ownership / manual interference** — no reconciliation of bot vs. manual
  fills, quarantine, or owner review flow.
- **Full depth-based loss valuation** — L is fixture-supplied; production must
  value entire remaining quantity from fresh executable bid depth less exit
  fees, with DATA_HALT on missing/stale books.
- **Fenced worker takeover** — the in-process promise-chain lock serializes one
  engine instance only; it is not a durable lease/fencing token.
- **Observability** — audit trail exists in state/snapshot but no metrics,
  alerting, or email channel.
- **Automatic midnight re-baseline / rollover** — dated attribution exists;
  automatic D/E0 re-freeze and provisional slot handling are write-up only
  (see design-notes §B).

Verification path before LIVE (per scenario doc): exchange-demo adapter
operations, separately authorized production read-only checks, capability
evidence checklist — all outside this mock.
