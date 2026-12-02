# Design notes

## A. Requirement review — contradictions in the Scenario 1 source PDF

The assessment's page-2 mock profile governs this exercise; the numbers below
are quoted from `Kairos_Auto_Trading_Scenario_1_Feature_Request.pdf` and are
internally inconsistent. Where they conflict, the assessment profile was used
($500 → 1% = **$5** max debit, 1¢/contract mock fee, 6-contract T2 sizing).

### 1. Development fee / milestone arithmetic (p1 vs p11 vs §7)

- p1: *"Development fee: $500 total. Maximum two milestones: M1 $450, M2 $170."*
  → $450 + $170 = **$620 ≠ $500**.
- p11: *"Total development payment is $620 across two milestones"* — matches the
  milestone split but contradicts the $500 total.
- §7 (p11): readiness gate requires confirming scope *"within $500 total and two
  $250 milestones"* — a third set of numbers ($250 × 2 = $500), matching neither
  $450/$170 nor $620.

**Corrected arithmetic:** the document must pick one. Either total = $620 with
milestones $450/$170, or total = $500 (e.g. $250/$250 or $300/$200). As written,
a candidate cannot tell which figure is contractual.

### 2. The 1%-of-D sizing example is wrong by 2× (§3, p5)

> *"Each newly submitted buy may debit at most 0.01 × D … With D = $500, each
> newly submitted buy may debit at most **$10** including entry fees."*

1% of $500 = **$5**, not $10 ($10 is 2%). This error propagates into the
midnight test below and is precisely the "inconsistent dollar example" the
assessment warns about.

### 3. Midnight spending test silently assumes $1,000, not $500 (p9)

The test approves an IOC buy for **$10**, has a **$4** fee-inclusive prior-day
fill leaving **C = $996** and a **$6** remaining reservation, then freezes
**D = $990** and new-buy max **$9.90**.

- C=$996 after a $4 debit ⟹ opening cash was **$1,000**, not $500.
- D=$990 = $996 − $6 reservation ✓, and 1% of $990 = $9.90 ✓ — internally
  consistent **only** under a $1,000 opening balance.
- But a $10-max order cannot exist under the stated $500 capital with a true
  1% rule (max would be $5; a $4 fill + $6 remainder is impossible).

**Corrected:** either opening allocated cash is $1,000 (and "initial capital
$500" refers to something else), or the order max should be $5 with a $1
remainder after a $4 fill, C=$996→$495-style rescaling throughout. Ambiguity
affects every downstream dollar figure in §3.

### 4. Risk arithmetic test fails its own formula (p9)

Doc formula: `loss = max(0, E0 + F − C − L)` with E0 = $500, F = 0.

- Claims C=$800, L=$151 → "$49 loss, no breach". Actual: 500 − 800 − 151 =
  **−451 → loss $0** (equity $951 is a $451 *gain*).
- Claims L=$150 → "$50, must latch". Actual: loss $0.
- Deposit branch claims C=$900, L=$150 → "$50 adjusted loss". Actual:
  500 + 100(F) − 900 − 150 = **−450 → $0**.

**Corrected arithmetic that makes the example work:** C=$300 (not $800):
L=$151 → E=$451 → loss $49 ✓ no breach; L=$150 → loss $50 → equality latches ✓.
After a $100 deposit: C=$400, F=$100 → 500 + 100 − 400 − 150 = **$50** ✓.
So "C=$800/C=$900" appears to be a typo for $300/$400 — or the author conflated
allocated cash with a larger total account balance. **Question for the owner:**
does C include unrelated/manual funds? The spec says exclude them, so the
examples only reconcile if C is allocated-only $300/$400.

### 5. Minor ambiguity — `entry_liquidity_floor` rounding direction (p3)

`max(min_price, best_yes_bid − 0.02)` is *"rounded upward to a valid grid
value."* Rounding the floor **up** shrinks the qualifying bid range (excludes
bids between the floor and bid−2¢). On the mock's 1¢ grid this is moot; on a
finer production grid it matters for both the entry depth guard and the sell
limit. **Question for the owner:** is upward rounding intentional (conservative
coverage) or should the floor round down to never exceed the 2¢ concession?

### What I would ask the owner before a real implementation

1. Which payment figure is contractual — $500 or $620, and the milestone split?
2. Is the per-order cap 1% of D ($5 at D=$500) — and was the "$10" example a
   typo for 2%, or is the real cap 2%?
3. What was the intended opening cash in the midnight test — $500 or $1,000?
4. In the risk test, is C=$300/$400 the intended allocated cash (i.e., were
   $800/$900 typos or account-total conflations)?
5. Should `entry_liquidity_floor`/`attempt_floor` round up or down on non-1¢
   grids?
6. What is the production fee schedule per market, and does the 1¢/contract
   mock fee have any relation to it?

## B. Rollover and production readiness — expected-ledger trace

Synthetic timestamps (UTC), IOC order originally approved for a **$5**
fee-inclusive maximum (the *corrected* 1%-of-$500 figure — the source PDF's
"$10" is the §3 contradiction above). Opening allocated cash **$500** before
the fill. Fill fee-inclusive debit uses the mock 1¢/contract convention; here we
use dollar round numbers for readability, noting fees are inside each debit.

**Setup (Day 1, before midnight):**

- t = 23:59:59.900Z — IOC buy submitted: max debit **$5.00**, one entry slot
  reserved, cash reservation $5.00 encumbers C (C still $500; reservations do
  not debit).
- t = 23:59:59.950Z — verified first fill executes **before** UTC midnight:
  **$2.00** fee-inclusive. Dated to Day 1 by *execution* timestamp.
  - Cash C: $500 − $2 = **$498**; remaining reservation $3.00.
  - Day-1 gross debits: **$2.00**; Day-1 filled-buy count: **1** (this order,
    counted once on its earliest actual fill).
- t = 00:00:00.000Z+ε — **midnight rollover**: local day flips to Day 2.
  Reconciled snapshot freezes **D₂ = C − active reservations = $498 − $3 =
  $495**; **E0₂** = opening allocated liquidation equity (cash + bot positions
  at the snapshot). New per-order max debit = 1% × $495 = **$4.95**.
  The surviving $3 reservation **carries across midnight** until its filled/
  unused portions reconcile — it does not reserve a Day-2 entry slot (the
  order's first fill is verified Day-1) and does not count toward Day-2 spend
  except through the turnover guard.

**Branch A — $3 remainder fills after midnight (executed t = 00:00:00.100Z,
received t = 00:00:00.400Z):**

- The fill is dated **Day 2** by execution timestamp (late receipt corrects the
  dated ledger, never re-dates it).
- Cash C: $498 − $3 = **$495**; reservation → $0, released.
- Day-2 gross debits: **$3.00**; Day-2 filled-buy count: **0** — later fills of
  the same order consume Day-2 *spending allowance* without adding a count
  (count stays on the earliest-fill date, Day 1).
- Day-1 totals remain: debits $2.00, count 1. Turnover guard for Day 2:
  $3.00 debits + $0 reservations ≤ D₂ $495 ✓. Budget load is $3, **not $5** —
  the $2 prior-day debit is not double-charged to today.
- Order retains its original $5 maximum; midnight neither resizes it nor
  authorizes a retry/top-up.

**Branch B — remainder terminally cancelled, no further fills:**

- Terminal zero-fill/cancel outcome for the remainder releases the unused $3
  reservation exactly once.
- Cash C stays **$498**; Day-2 gross debits **$0**; Day-2 count **0**.
- D₂ stays **$495**; new-buy max stays **$4.95**. Confirmed owned exposure and
  position slots persist; only the pending allowance is released.

**Unknown first-fill attribution:** if the order's *first* fill date is unknown
at rollover, the spec holds **one provisional current-day entry slot** until
reconciliation: a verified prior-day first fill removes it (counts only on the
prior date); a current-day first fill converts it to today's count;
whole-order terminal zero-fill releases it without a count. Cash/exposure
reservations carry regardless — only the *slot* attribution is provisional.

**Why a missing midnight baseline blocks new entries:** D and E0 are frozen
from a *reconciled* opening snapshot. Without it there is no trustworthy
sizing basis (1% of what?), no loss threshold (5% of what?), and no way to
prove the $3 carry-over reservation is the only encumbrance. Inventing a
later baseline would silently re-size every subsequent buy and could hide a
breach — so entries block (`NO_VALID_BASELINE`) while verified protective
exits of existing positions continue.

**What the mock does not prove** (also in `limitations.md`): production
orderbook precision/fee schedules, API budgets/backoff, authentication,
ownership/manual-interference reconciliation, full depth-based loss valuation,
fenced worker takeover, and observability. These would be verified in the
Kairos backend worker against the exchange-demo environment — never from the
browser UI — before any owner-authorized LIVE enablement.
