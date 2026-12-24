// node --test tests/printer.test.mjs
// The printer link's pure logic, with stand-ins for the printer and for Chrome's Bluetooth. Nothing real is called.
import test from 'node:test';
import assert from 'node:assert/strict';

// Stand-ins that must exist before printer.js is loaded.
const store = new Map();
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k) } });
const bt = { list: [], getDevices: async () => bt.list };
Object.defineProperty(globalThis.navigator, 'bluetooth', { configurable: true, value: bt });
const { Printer, buildTspl, openWithin, btLog } = await import('../js/printer.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const enc = (s) => new TextEncoder().encode(s);

// A label as the app builds it: 40 x 30 dots, plain format.
const mono = { w: 40, h: 30, wb: 5, bits: new Uint8Array(150).fill(0xaa) };
const LABEL = buildTspl([{ mono, copies: 1 }], { format: 'plain', wMm: 40, hMm: 30, gapMm: 2, density: 8 });

// A stand-in printer that reads TSPL the way the real one does: text lines, and after "BITMAP x,y,wb,h,0," exactly
// wb*h bytes of picture, whatever they are. It counts labels printed.
class PaperPrinter {
  constructor() { this.buf = []; this.need = 0; this.prints = 0; this.pictures = 0; }
  feed(bytes) {
    for (const b of bytes) {
      if (this.need > 0) { if (--this.need === 0) this.pictures++; continue; }
      this.buf.push(b);
      const text = String.fromCharCode(...this.buf.slice(-64));
      const m = /BITMAP \d+,\d+,(\d+),(\d+),0,$/.exec(text);
      if (m) { this.need = +m[1] * +m[2]; this.buf = []; continue; }
      if (b === 10) {
        const line = String.fromCharCode(...this.buf).trim();
        if (/^PRINT 1,\d+$/.test(line)) this.prints++;
        this.buf = [];
      }
    }
  }
}

// A stand-in link. `fail(n, piece)` decides what happens to the n-th piece handed over (counted from 1 over the
// link's whole life): undefined = it goes; 'lost' = the write fails and nothing arrives; 'late' = the write fails
// but the piece arrives anyway (the dangerous one).
class Link {
  constructor(paper, { fail = () => undefined, size = 100, failOpen = 0 } = {}) {
    Object.assign(this, { paper, fail, size, failOpen, kind: 'fake', name: 'Fake', n: 0, closes: 0, opens: 0, writes: [], onceSeen: [] });
  }
  async open() { this.opens++; if (this.failOpen > 0) { this.failOpen--; throw new Error('no answer'); } }
  async write(data, sent, opts = {}) {
    await this.open();
    this.writes.push(data.length); this.onceSeen.push(!!opts.once);
    for (let i = 0; i < data.length; i += this.size) {
      const piece = data.subarray(i, i + this.size);
      this.flying = true;
      const what = this.fail(++this.n, piece);
      if (what === 'late') this.paper.feed(piece);
      if (what) throw new Error(`link dropped (${what})`);
      this.paper.feed(piece);
      this.flying = false;
      sent?.(Math.min(data.length, i + this.size));
    }
  }
  async close() { this.closes++; }
}
const rig = (opts) => { const paper = new PaperPrinter(); const link = new Link(paper, opts); const p = new Printer(); p.retryWaits = [5, 10]; p.adopt(link); return { p, link, paper }; };

test('the waits before trying a label again are 1.5 s, then 3 s', () => {
  assert.deepEqual(new Printer().retryWaits, [1500, 3000]);
});

test('a label that goes first time: handed over in two steps, the end last and marked "once", printed once', async () => {
  const { p, link, paper } = rig();
  const seen = [];
  await p.send(LABEL, (n) => seen.push(n));
  assert.deepEqual(link.writes, [LABEL.length - 16, 16]);
  assert.deepEqual(link.onceSeen, [false, true]);
  assert.equal(seen.at(-1), LABEL.length);
  assert.equal(paper.prints, 1);
  assert.equal(p.owed || 0, 0);
  assert.equal(p.connected, true);
});

test('a printer that is asleep (the link will not open) is tried again after each wait, then prints once', async () => {
  const { p, link, paper } = rig({ failOpen: 2 });
  p.retryWaits = [40, 80];
  const t0 = Date.now();
  await p.send(LABEL);
  assert.ok(Date.now() - t0 >= 110, 'both waits were kept');
  assert.equal(link.closes, 2);
  assert.equal(paper.prints, 1);
  assert.equal(p.owed || 0, 0, 'nothing went, so nothing is owed');
});

test('after three failed tries it gives up: shows as asleep, link closed, nothing printed', async () => {
  const { p, link, paper } = rig({ failOpen: 99 });
  let told = 0; p.on(() => told++);
  await assert.rejects(p.send(LABEL), /the printer stopped answering$/);
  assert.equal(link.opens, 3);
  assert.equal(p.connected, false);
  assert.equal(p.asleep, true);
  assert.ok(told >= 1);
  assert.equal(paper.prints, 0);
});

test('a drop part-way through the picture: the printer is first given what it is owed, then the label, and prints once', async () => {
  for (const what of ['lost', 'late']) {
    const { p, link, paper } = rig({ fail: (n) => (n === 2 ? what : undefined) });
    await p.send(LABEL);
    assert.equal(paper.prints, 1, what);
    // second try = the filler first (what was owed + 512 + line end), then the label in its two steps
    const owed = LABEL.length - 100 + 512;
    assert.deepEqual(link.writes.slice(1), [owed + 2, LABEL.length - 16, 16], what);
  }
});

test('a first piece that failed but may have arrived is settled too, never just sent again', async () => {
  for (const what of ['lost', 'late']) {
    const { p, link, paper } = rig({ fail: (n) => (n === 1 ? what : undefined) });
    await p.send(LABEL);
    assert.equal(paper.prints, 1, what);
    assert.equal(link.writes[1], LABEL.length + 512 + 2, what);
  }
});

test('a failure while the end of the label is on its way is never sent again by itself', async () => {
  const pieces = Math.ceil((LABEL.length - 16) / 100) + 1; // the end is the last piece handed over
  for (const what of ['lost', 'late']) {
    const { p, link, paper } = rig({ fail: (n) => (n === pieces ? what : undefined) });
    const err = await p.send(LABEL).then(() => null, (e) => e);
    assert.match(err.message, /Check whether it printed/);
    assert.equal(err.maybePrinted, true);
    assert.deepEqual(link.writes, [LABEL.length - 16, 16], 'no second go');
    assert.equal(paper.prints, what === 'late' ? 1 : 0);
    assert.equal(p.connected, false);
    assert.equal(p.asleep, true);
    assert.ok(p.owed > 0, 'the next label starts by settling');
  }
});

test('if the link will not open for the end of the label, nothing has printed, so it is tried again and prints once', async () => {
  const { p, link, paper } = rig();
  const open = link.open.bind(link);
  let calls = 0;
  link.open = async () => { if (++calls === 2) throw new Error('gone'); return open(); }; // the open before the last step
  await p.send(LABEL);
  assert.equal(paper.prints, 1);
});

test('wherever the link fails, and whether or not the failed piece arrived, a label never prints twice', async () => {
  const total = Math.ceil((LABEL.length - 16) / 100) + 1;
  for (const what of ['lost', 'late']) {
    for (let k = 1; k <= total; k++) {
      for (const second of [0, 3]) { // also a second failure, on the try after
        const hit = new Set([k, second ? total + second + 6 : -1]);
        const { p, paper } = rig({ fail: (n) => (hit.has(n) ? what : undefined) });
        const err = await p.send(LABEL).then(() => null, (e) => e);
        assert.ok(paper.prints <= 1, `${what} at piece ${k}: printed ${paper.prints}`);
        if (!err) assert.equal(paper.prints, 1, `${what} at piece ${k}: sent but printed ${paper.prints}`);
        else assert.equal(err.maybePrinted, true, `${what} at piece ${k}: ${err.message}`);
      }
    }
  }
});

test('sendLabels: the label after a doubtful one is not sent, and the failure names the doubtful label', async () => {
  const pieces = Math.ceil((LABEL.length - 16) / 100) + 1;
  const { p, paper } = rig({ fail: (n) => (n === pieces ? 'late' : undefined) });
  const chunks = [{ first: 1, last: 1 }, { first: 2, last: 2 }];
  const err = await p.sendLabels(chunks, () => LABEL).then(() => null, (e) => e);
  assert.equal(err.next, 1);
  assert.equal(paper.prints, 1);
});

test('a printer that drops the link by itself stops showing as connected', async () => {
  const { p, link } = rig();
  let told = 0; p.on(() => told++);
  link.onDrop();
  assert.equal(p.connected, false);
  assert.equal(p.asleep, true);
  assert.equal(told, 1);
  await sleep(0);
  assert.equal(link.closes, 1, 'what was left of the link is closed');
  link.onDrop?.(); // a second notice from the same link changes nothing
  assert.equal(told, 1);
});

test('a drop notice in the middle of sending is left to the send itself', async () => {
  const { p, link, paper } = rig({ fail: (n) => { if (n === 2) { link.onDrop(); return 'lost'; } return undefined; } });
  await p.send(LABEL);
  assert.equal(p.connected, true);
  assert.equal(p.asleep, false);
  assert.equal(paper.prints, 1);
});

test('Disconnect and Forget are not "asleep"', async () => {
  const { p, link } = rig();
  await p.disconnect();
  assert.equal(p.connected, false);
  assert.equal(p.asleep, false);
  assert.equal(link.closes, 1);
  assert.equal(link.onDrop, null);
  const b = rig(); b.link.onDrop(); assert.equal(b.p.asleep, true); b.p.forget(); assert.equal(b.p.asleep, false);
});

test('an open that times out is closed, and closed again if it succeeds late', async () => {
  let finish; const t = { closes: 0, open: () => new Promise((r) => { finish = r; }), close: async () => { t.closes++; } };
  await assert.rejects(openWithin(t, 20, 'no answer'), /no answer/);
  assert.equal(t.closes, 1);
  finish(); await sleep(5);
  assert.equal(t.closes, 2, 'the late link was closed, so no ghost link is left');
  // ...but not if that same link has been taken into use since
  let finish2; const u = { closes: 0, open: () => new Promise((r) => { finish2 = r; }), close: async () => { u.closes++; } };
  await assert.rejects(openWithin(u, 20, 'no answer', () => true), /no answer/);
  finish2(); await sleep(5);
  assert.equal(u.closes, 1);
});

test('an open that fails outright is closed too', async () => {
  const t = { closes: 0, open: async () => { throw new Error('refused'); }, close: async () => { t.closes++; } };
  await assert.rejects(openWithin(t, 50, 'no answer'), /refused/);
  assert.equal(t.closes, 1);
});

// ---- with a stand-in for Chrome's Bluetooth LE
function fakeDevice({ name = 'PM2410BT-TEST', id = 'dev1', off = false } = {}) {
  const listeners = {};
  const ch = { uuid: '0000ff02-0000-1000-8000-00805f9b34fb', properties: { writeWithoutResponse: true }, writeValueWithoutResponse: async () => {} };
  const sv = { uuid: '0000ff00-0000-1000-8000-00805f9b34fb', getCharacteristics: async () => [ch] };
  ch.service = sv;
  const d = {
    name, id, off, connects: 0, disconnects: 0,
    addEventListener: (k, fn) => { (listeners[k] ||= []).push(fn); },
    removeEventListener: () => {},
    fire: (k) => (listeners[k] || []).forEach((fn) => fn({ target: d })),
    gatt: {
      connected: false,
      connect: async () => { d.connects++; if (d.off) return new Promise(() => {}); d.gatt.connected = true; return { getPrimaryServices: async () => [sv] }; },
      disconnect: () => { d.disconnects++; const was = d.gatt.connected; d.gatt.connected = false; if (was) d.fire('gattserverdisconnected'); },
    },
  };
  return d;
}

test('Bluetooth LE: the printer drops, shows asleep, and comes back by itself when the app is on screen again', async () => {
  const d = fakeDevice(); bt.list = [d];
  localStorage.setItem('asbb-print-printer', JSON.stringify({ kind: 'ble', id: 'dev1', name: d.name, at: 1 }));
  const p = new Printer();
  assert.ok(await p.restore());
  assert.equal(p.connected, true);
  assert.equal(await p.wake(), null, 'nothing to do while connected');
  d.gatt.connected = false; d.fire('gattserverdisconnected'); // the printer went to sleep
  assert.equal(p.connected, false);
  assert.equal(p.asleep, true);
  assert.ok(await p.wake(), 'back on screen: reconnected with no list');
  assert.equal(p.connected, true);
  assert.equal(p.asleep, false);
  await p.disconnect();
  assert.equal(await p.wake(), null, 'a printer disconnected on purpose is left alone');
  assert.equal(p.connected, false);
});

test('Bluetooth LE: where Chrome can watch for the printer, the watch starts again after a drop', async () => {
  const d = fakeDevice(); let watches = 0; d.watchAdvertisements = async () => { watches++; };
  bt.list = [d];
  localStorage.setItem('asbb-print-printer', JSON.stringify({ kind: 'ble', id: 'dev1', name: d.name, at: 1 }));
  const p = new Printer();
  assert.ok(await p.restore());
  d.gatt.connected = false; d.fire('gattserverdisconnected');
  await sleep(10);
  assert.equal(watches, 1);
  assert.ok(btLog.some((l) => l.includes('printer asleep or out of range')));
  d.fire('advertisementreceived'); // switched back on
  await sleep(400);
  assert.equal(p.connected, true);
  assert.equal(p.asleep, false);
});
