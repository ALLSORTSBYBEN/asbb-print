// The sums behind a print run: which labels go in which send, where to carry on from, and what the printer's answers mean.
// No page or printer needed here, so it can be tested on its own (tests/queue.test.mjs).

// Copies go as "print this N times", which can't be called back once sent. Sending at most this many at a time is what
// lets Stop work on a long run.
export const GROUP = 10;

const copiesOf = (it) => Math.max(1, Math.round(it.copies || 1));
export const totalLabels = (items) => items.reduce((n, it) => n + copiesOf(it), 0);

// items: [{ mono, size?, copies? }] in printing order. Returns one entry per send, numbered by the labels that come out
// (first..last, from 1). `from` skips the labels already printed.
export function planChunks(items, from = 1, group = GROUP) {
  const out = [];
  let n = 1;
  for (const it of items) {
    const end = n + copiesOf(it); // the number after this item's last label
    for (let at = Math.max(n, from); at < end;) {
      const copies = Math.min(group, end - at);
      out.push({ mono: it.mono, size: it.size, copies, first: at, last: at + copies - 1 });
      at += copies;
    }
    n = end;
  }
  return out;
}

// A TSPL printer's one-byte answer to "how are you?" (ESC ! ?).
export function readStatus(byte) {
  if (byte & 0x04) return { ok: false, text: byte & 0x01 ? 'it’s out of labels and the lid is open' : 'it’s out of labels' };
  if (byte & 0x01) return { ok: false, text: 'the lid is open' };
  if (byte & 0x02) return { ok: false, text: 'a label is jammed' };
  if (byte & 0x08) return { ok: false, text: 'it’s out of ribbon' };
  if (byte & 0x10) return { ok: false, text: 'it’s paused' };
  if (byte & 0x80) return { ok: false, text: 'it has a fault' };
  return { ok: true, text: byte & 0x20 ? 'printing' : 'ready' };
}

// The size to tell the printer. Small labels need the exact figure: 25.4 mm sent as 25 creeps by half a millimetre a
// label. Big ones keep the whole millimetres the PM-241 already prints well with.
export function sizeForPrinter(size, exactSmall = true) {
  const exact = exactSmall && size.h < 100;
  const f = (v) => (exact && !Number.isInteger(v) ? v.toFixed(2) : String(Math.max(1, Math.round(v))));
  return { w: f(size.w), h: f(size.h) };
}

// Recent prints hold buyers' addresses, so they don't stay: 7 days, and never more than 20.
export const RECENT_DAYS = 7;
export const RECENT_MAX = 20;
export function staleRecent(list, now = Date.now()) {
  const sorted = [...list].sort((a, b) => b.at - a.at);
  return sorted.filter((r, i) => i >= RECENT_MAX || now - r.at > RECENT_DAYS * 864e5).map((r) => r.id);
}

// What restoring a backup would do to what's on the phone now.
export function backupClash(existing, incoming) {
  const have = new Map(existing.map((p) => [p.id, p]));
  return incoming.filter((p) => have.has(p.id) && (have.get(p.id).updated || 0) > (p.updated || 0));
}
