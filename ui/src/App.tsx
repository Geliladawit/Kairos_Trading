import { useEffect, useState } from "react";
import snapshotUrl from "../../out/snapshot.json?url";
import type { EngineSnapshot } from "../../src/shared/snapshot";

const fmt = (c: number | null) => (c == null ? "—" : `$${(c / 100).toFixed(2)}`);

function Row({ label, value, warn }: { label: string; value: React.ReactNode; warn?: boolean }) {
  return (
    <div style={{ display: "flex", justifyContent: "space-between", padding: "2px 0" }}>
      <span style={{ opacity: 0.7 }}>{label}</span>
      <span style={warn ? { color: "#e5534b", fontWeight: 600 } : { fontWeight: 500 }}>{value}</span>
    </div>
  );
}

export default function App() {
  const [snap, setSnap] = useState<EngineSnapshot | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    fetch(snapshotUrl)
      .then((r) => {
        if (!r.ok) throw new Error(`snapshot fetch failed: ${r.status}`);
        return r.json();
      })
      .then(setSnap)
      .catch((e) => setErr(String(e)));
  }, []);

  if (err) return <div style={{ fontFamily: "monospace", padding: 24 }}>Error: {err}<br/>Run <code>npm run replay</code> first to generate out/snapshot.json</div>;
  if (!snap) return <div style={{ fontFamily: "monospace", padding: 24 }}>Loading snapshot…</div>;

  const modeColor: Record<string, string> = {
    LIVE: "#3fb950", EXIT_ONLY: "#d29922", OFF: "#8b949e", DEMO: "#a371f7", STOPPING: "#f85149",
  };

  return (
    <div style={{ fontFamily: "ui-monospace, monospace", maxWidth: 720, margin: "32px auto", padding: "0 16px", color: "#e6edf3", background: "#0d1117", minHeight: "100vh" }}>
      <h1 style={{ fontSize: 18 }}>Kairos — Scenario 1 Simulation</h1>
      <div style={{ display: "inline-block", padding: "4px 12px", borderRadius: 6, background: modeColor[snap.mode] ?? "#8b949e", color: "#000", fontWeight: 700, marginBottom: 16 }}>
        {snap.mode}
        {snap.recoveryPending ? " · RECOVERY" : ""}
      </div>
      {snap.riskHalted && (
        <div style={{ background: "#3d1214", border: "1px solid #f85149", padding: 8, borderRadius: 6, marginBottom: 12 }}>
          RISK_HALTED — {snap.riskHaltReason}
        </div>
      )}
      {snap.entryBlockReasons.length > 0 && (
        <div style={{ marginBottom: 12 }}>
          {snap.entryBlockReasons.map((r) => (
            <span key={r} style={{ display: "inline-block", marginRight: 6, padding: "2px 8px", borderRadius: 4, background: "#3d2e00", color: "#d29922", fontSize: 12 }}>{r}</span>
          ))}
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 24 }}>
        <section>
          <h2 style={{ fontSize: 14, opacity: 0.8 }}>Ledger</h2>
          <Row label="Cash (C)" value={fmt(snap.cashCents)} />
          <Row label="Reserved" value={fmt(snap.reservedCashCents)} />
          <Row label="Free cash" value={fmt(snap.freeCashCents)} />
          <Row label="Liquidation (L)" value={fmt(snap.liquidationValueCents)} />
          <Row label="Daily loss / limit" value={`${fmt(snap.dailyLossCents)} / ${fmt(snap.lossHaltThresholdCents)}`} warn={(snap.dailyLossCents ?? 0) >= (snap.lossHaltThresholdCents ?? Infinity)} />
          <Row label="D (frozen)" value={fmt(snap.D_cents)} />
          <Row label="E0 (frozen)" value={fmt(snap.E0_cents)} />
          <Row label="Max buy debit (1% D)" value={fmt(snap.maxBuyDebitCents)} />
          <Row label="Gross buy debits today" value={fmt(snap.grossBuyDebitsTodayCents)} />
        </section>
        <section>
          <h2 style={{ fontSize: 14, opacity: 0.8 }}>Limits &amp; exposure</h2>
          <Row label="Filled buys today" value={`${snap.filledBuysToday} / ${snap.filledBuysLimit}`} />
          <Row label="Pending entry slots" value={snap.pendingEntrySlots} />
          <Row label="Contract slots" value={`${snap.activeContractSlots} / ${snap.contractSlotLimit}`} />
          <Row label="Total exposure" value={`${fmt(snap.totalExposureCents)} / ${fmt(snap.totalExposureCapCents)}`} />
        </section>
      </div>

      <section style={{ marginTop: 24 }}>
        <h2 style={{ fontSize: 14, opacity: 0.8 }}>Contracts</h2>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
          <thead>
            <tr style={{ textAlign: "left", opacity: 0.6 }}>
              <th>Ticker</th><th>Game</th><th>Signal</th><th>Last</th><th>Qty</th><th>Exit</th><th>Stop ref</th><th>Block reason</th>
            </tr>
          </thead>
          <tbody>
            {snap.contracts.map((c) => (
              <tr key={c.ticker} style={{ borderTop: "1px solid #21262d" }}>
                <td>{c.ticker}</td>
                <td>{c.gameId ?? "—"}</td>
                <td>{c.phase}{c.armedLowPriceCents != null ? ` @${c.armedLowPriceCents}c` : ""}</td>
                <td>{c.lastTradePriceCents ?? "—"}</td>
                <td>{c.qty}</td>
                <td>{c.exit}</td>
                <td>{c.stopReferenceCents != null ? `${c.stopReferenceCents.toFixed(2)}c` : "—"}</td>
                <td style={{ color: "#d29922" }}>{c.skipReason ?? ""}</td>
              </tr>
            ))}
            {snap.contracts.length === 0 && (
              <tr><td colSpan={8} style={{ opacity: 0.5 }}>No contracts seen yet.</td></tr>
            )}
          </tbody>
        </table>
      </section>

      <section style={{ marginTop: 24 }}>
        <h2 style={{ fontSize: 14, opacity: 0.8 }}>Audit tail</h2>
        <pre style={{ fontSize: 11, opacity: 0.75, whiteSpace: "pre-wrap" }}>
          {snap.auditTail.map((a) => `${a.atMs} ${a.kind} ${JSON.stringify(a.detail)}`).join("\n")}
        </pre>
      </section>
    </div>
  );
}
