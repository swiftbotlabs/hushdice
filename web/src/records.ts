// Records: per-player stats built only from the HushDice contract's public events (no wallet, no decryption).
// Pure functions: main.ts reads the logs (getLogsAny, 45,000-block windows from the deploy block) and renders the result.

export type Ev = { name: string; args: any; tx: string; block: number; index: number };
export type Rec = { addr: string; played: number; won: number; calls: number; callsRight: number; caught: number; timeouts: number };
export type Pulse = { tables: number; finished: number; rounds: number; calls: number; settled: number; right: number };

const ZERO = "0x0000000000000000000000000000000000000000";

/** Logs must be in chain order (block, then log index). */
export function computeRecords(logs: Ev[]): { rows: Rec[]; pulse: Pulse } {
  const recs = new Map<string, Rec>();
  const rec = (a: string) => {
    const k = a.toLowerCase();
    let r = recs.get(k);
    if (!r) { r = { addr: a, played: 0, won: 0, calls: 0, callsRight: 0, caught: 0, timeouts: 0 }; recs.set(k, r); }
    return r;
  };
  const seatOf = new Map<string, string>();     // "table:seat" -> address (from Joined)
  const lastBidder = new Map<string, number>(); // "table:round" -> seat of the standing bid
  const caller = new Map<string, number>();     // "table:round" -> seat that called liar
  const pulse: Pulse = { tables: 0, finished: 0, rounds: 0, calls: 0, settled: 0, right: 0 };
  const who = (id: string, s: unknown) => seatOf.get(`${id}:${Number(s)}`);

  for (const l of logs) {
    const a = l.args;
    const id = String(a.id);
    switch (l.name) {
      case "GameCreated": pulse.tables++; break;
      case "Joined": {
        const p = String(a.player);
        if (p === ZERO) break;
        seatOf.set(`${id}:${Number(a.seat)}`, p);
        rec(p).played++;
        break;
      }
      case "Rolled": pulse.rounds++; break;
      case "Bid": lastBidder.set(`${id}:${Number(a.round)}`, Number(a.player)); break;
      case "Called": {
        pulse.calls++;
        caller.set(`${id}:${Number(a.round)}`, Number(a.caller));
        const p = who(id, a.caller);
        if (p) rec(p).calls++;
        break;
      }
      case "Settled": {
        pulse.settled++;
        if (a.bidWasRight) break;
        pulse.right++;
        const k = `${id}:${Number(a.round)}`;
        const c = caller.has(k) ? who(id, caller.get(k)) : undefined;
        if (c) rec(c).callsRight++;
        const b = lastBidder.has(k) ? who(id, lastBidder.get(k)) : undefined;
        if (b) rec(b).caught++;
        break;
      }
      case "TimedOut": { const p = who(id, a.loser); if (p) rec(p).timeouts++; break; }
      case "GameOver": {
        pulse.finished++;
        const p = String(a.winnerAddress);
        if (p !== ZERO) rec(p).won++;
        break;
      }
    }
  }
  const rows = [...recs.values()].sort((x, y) => y.won - x.won || y.callsRight - x.callsRight || y.played - x.played || x.addr.localeCompare(y.addr));
  return { rows, pulse };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const pct = (n: number, d: number) => (d ? `${Math.round((100 * n) / d)}%` : "none yet");

/** HTML for the pulse line and the table. `name` gives the display name of an address (House A, You, 0x12ab…cdef). */
export function recordsHtml(r: { rows: Rec[]; pulse: Pulse }, name: (a: string) => string, etherscan: string, max = 12) {
  const p = r.pulse;
  const pulse = `${p.tables} ${p.tables === 1 ? "table" : "tables"} · ${p.rounds} rounds dealt · ${p.calls} liar ${p.calls === 1 ? "call" : "calls"} · ` +
    `${p.settled ? `${pct(p.right, p.settled)} of settled calls caught a bluff` : "no call settled yet"}`;
  if (!r.rows.length) return { pulse, table: '<div class="mut small">No games played yet.</div>' };
  const shown = r.rows.slice(0, max);
  const body = shown.map((x) => {
    const n = name(x.addr);
    const house = n.startsWith("House");
    return `<tr><th scope="row"><a href="${etherscan}/address/${esc(x.addr)}" target="_blank" rel="noopener" title="${esc(x.addr)}">${esc(n)}</a>${house ? '<span class="tag">bot</span>' : ""}</th>` +
      `<td><b>${x.won}</b><span class="of"> of ${x.played}</span></td>` +
      `<td><b>${x.callsRight}</b><span class="of"> of ${x.calls}</span></td>` +
      `<td>${x.caught}</td><td>${x.timeouts}</td></tr>`;
  }).join("");
  const more = r.rows.length > max ? `<div class="mut small">and ${r.rows.length - max} more players</div>` : "";
  const table = `<div class="rectable"><table class="records"><thead><tr><th scope="col">Player</th><th scope="col">Games won</th>` +
    `<th scope="col">Calls right</th><th scope="col">Caught bluffing</th><th scope="col">Timed out</th></tr></thead><tbody>${body}</tbody></table></div>${more}`;
  return { pulse, table };
}
