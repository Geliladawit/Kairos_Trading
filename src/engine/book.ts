import { BookEvent, BookLevel, PROFILE } from "./types.js";

export interface NormalizedBook {
  yesBids: BookLevel[]; // sorted desc by price
  noBids: BookLevel[]; // sorted desc by price
}

export function normalizeBook(ev: BookEvent): NormalizedBook {
  const clean = (levels: BookLevel[]) =>
    levels
      .filter((l) => l.qty > 0 && l.priceCents >= PROFILE.minPriceCents)
      .sort((a, b) => b.priceCents - a.priceCents);
  return { yesBids: clean(ev.yesBids), noBids: clean(ev.noBids) };
}

export function bestYesBid(book: NormalizedBook): number | null {
  return book.yesBids.length ? book.yesBids[0]!.priceCents : null;
}

/** Lowest YES ask implied by NO bids: ask = 100 - noBidPrice.
 *  Returns null when no NO liquidity exists. */
export function bestYesAsk(book: NormalizedBook): number | null {
  if (book.noBids.length === 0) return null;
  return PROFILE.contractCount - book.noBids[0]!.priceCents;
}

/** Total YES quantity buyable at asks <= limitCents (from NO bid depth). */
export function buyDepthAtOrBelow(book: NormalizedBook, limitCents: number): number {
  let depth = 0;
  for (const lvl of book.noBids) {
    const ask = PROFILE.contractCount - lvl.priceCents;
    if (ask <= limitCents) depth += lvl.qty;
  }
  return depth;
}

/** Total YES quantity sellable into bids >= floorCents. */
export function sellDepthAtOrAbove(book: NormalizedBook, floorCents: number): number {
  let depth = 0;
  for (const lvl of book.yesBids) {
    if (lvl.priceCents >= floorCents) depth += lvl.qty;
  }
  return depth;
}

/** Gross liquidation proceeds (cents) for selling qty contracts into YES bids.
 *  Conservative convention: quantity beyond available bid depth contributes 0. */
export function grossSellProceeds(book: NormalizedBook, qty: number): number {
  let remaining = qty;
  let proceeds = 0;
  for (const lvl of book.yesBids) {
    if (remaining <= 0) break;
    const take = Math.min(lvl.qty, remaining);
    proceeds += take * lvl.priceCents;
    remaining -= take;
  }
  return proceeds;
}

/** Per-contract selling reference B(q) = gross proceeds / q, in cents (may be fractional). */
export function perContractProceeds(book: NormalizedBook, qty: number): number {
  if (qty <= 0) return 0;
  return grossSellProceeds(book, qty) / qty;
}

/** Bounded IOC sell/entry-depth floor: max(1c, bestBid - 2c) on the 1c grid. */
export function attemptFloorCents(bestBidCents: number): number {
  return Math.max(PROFILE.minPriceCents, bestBidCents - PROFILE.depthFloorOffsetCents);
}

export type TimingVerdict = "OK" | "STALE" | "FUTURE_EXEC" | "FUTURE_RECEIPT";

/** Freshness and ordering checks shared by trades and books. */
export function checkTiming(
  executedAtMs: number,
  receivedAtMs: number,
  nowMs: number,
  maxAgeMs: number,
): TimingVerdict {
  if (executedAtMs > receivedAtMs) return "FUTURE_EXEC";
  if (receivedAtMs > nowMs) return "FUTURE_RECEIPT";
  if (nowMs - executedAtMs > maxAgeMs || nowMs - receivedAtMs > maxAgeMs) return "STALE";
  return "OK";
}
