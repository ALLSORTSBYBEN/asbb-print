import { lzo1xCompress } from './lzo.js';
import { readStatus, sizeForPrinter } from './queue.js';

// Talking to the printer.
// The Phomemo PM-241-BT speaks TSPL. Over Bluetooth it uses Bluetooth Classic (a serial port, SPP),
// which Chrome on Android reaches through the Web Serial API. BLE and USB are offered as fallbacks.

export const SPP_UUID = '00001101-0000-1000-8000-00805f9b34fb';
export const SPP_INSECURE = 'fa87c0d0-afac-11de-8a39-0800200c9a66';

const BLE_SERVICES = [
  '0000ff00-0000-1000-8000-00805f9b34fb',
  '0000ffe0-0000-1000-8000-00805f9b34fb',
  '0000ae30-0000-1000-8000-00805f9b34fb',
  '0000ae3a-0000-1000-8000-00805f9b34fb',
  '000018f0-0000-1000-8000-00805f9b34fb',
  '0000fee7-0000-1000-8000-00805f9b34fb',
  '49535343-fe7d-4ae5-8fa9-9fafd205e455',
  'e7810a71-73ae-499d-8c15-faa9aef0c3f2',
];

export const support = {
  serial: typeof navigator !== 'undefined' && 'serial' in navigator,
  ble: typeof navigator !== 'undefined' && 'bluetooth' in navigator,
  usb: typeof navigator !== 'undefined' && 'usb' in navigator,
};

// A short record of what happened over Bluetooth, shown in Settings so it can be copied and sent for help.
export const btLog = [];
const t0 = Date.now();
export function logBt(msg) {
  const at = `${((Date.now() - t0) / 1000).toFixed(1)}s`;
  // The same message again (like the printer's "ready" replies) adds a count instead of a new line.
  const last = btLog[btLog.length - 1];
  const m = last && /^(\S+) (.*?)(?: ×(\d+))?$/.exec(last);
  if (m && m[2] === msg) btLog[btLog.length - 1] = `${m[1]} ${msg} ×${(+m[3] || 1) + 1}`;
  else btLog.push(`${at} ${msg}`);
  if (btLog.length > 400) btLog.splice(0, btLog.length - 400);
  try { window.dispatchEvent(new Event('asbb-btlog')); } catch { /* not in a page */ }
}
const errText = (e) => (e && (e.name ? `${e.name}: ${e.message}` : e.message)) || String(e);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) => {
  let timer;
  return Promise.race([p, new Promise((_, no) => { timer = setTimeout(() => no(new Error(what)), ms); })]).finally(() => clearTimeout(timer));
};
const shut = async (t) => { try { await t.close(); } catch { /* already closed */ } };
// Two links to the same printer (the same Bluetooth device or port)? Closing one would close the other.
const sameLink = (a, b) => !!a && !!b && (a === b || (!!a.device && a.device === b.device) || (!!a.port && a.port === b.port));
// Open a link; if that fails, close what was half opened, so no ghost link blocks the next try.
async function opened(t) {
  try { await t.open(); return t; } catch (e) { await shut(t); throw e; }
}
// The same with a time limit. An open that is still going when the time runs out is closed now, and closed again
// if it finishes late (unless `mine()` says the link has been taken into use since).
export async function openWithin(t, ms, what, mine = () => false) {
  const going = Promise.resolve().then(() => t.open());
  try {
    await withTimeout(going, ms, what);
  } catch (e) {
    going.then(() => { if (!mine()) { logBt('a late connection was closed'); return shut(t); } return null; }, () => {});
    await shut(t);
    throw e;
  }
  return t;
}
// Waits before a label is tried again, and how much of a label is held back as its last piece (see Printer.push).
const RETRY_WAITS = [1500, 3000];
const TAIL = 16;

// The printer last chosen in the picker, so reopening the app goes back to that one printer and no other.
const REMEMBER = 'asbb-print-printer';
function remembered() {
  try { return JSON.parse(localStorage.getItem(REMEMBER) || 'null'); } catch { return null; }
}
function remember(t) {
  try { localStorage.setItem(REMEMBER, JSON.stringify({ kind: t.kind, id: t.device?.id || '', name: t.name, at: Date.now() })); } catch { /* not kept */ }
}
// The printer used last, for the one-tap Reconnect button: { kind, id, name, at } or null.
export function lastPrinter() { const w = remembered(); return w && TRANSPORTS[w.kind] ? w : null; }
export function forgetPrinter() { try { localStorage.removeItem(REMEMBER); } catch { /* nothing kept */ } }

// ---------- transports ----------
class SerialTransport {
  constructor(port, label) { this.port = port; this.kind = 'serial'; this.name = label || 'Bluetooth printer'; this.writer = null; }
  static async request(quick = false) {
    const port = await navigator.serial.requestPort({
      filters: [{ bluetoothServiceClassId: SPP_UUID }, { bluetoothServiceClassId: SPP_INSECURE }],
      allowedBluetoothServiceClassIds: [SPP_UUID, SPP_INSECURE],
    }).catch(async (e) => {
      // Older Chrome builds may not accept the Bluetooth filter; fall back to any port.
      if (e && e.name === 'TypeError') return navigator.serial.requestPort({ allowedBluetoothServiceClassIds: [SPP_UUID, SPP_INSECURE] });
      throw e;
    });
    const t = new SerialTransport(port, portName(port));
    t.quick = quick;
    return opened(t);
  }
  static async again() { return SerialTransport.request(true); }
  static async restore(want) {
    if (!support.serial || want?.kind !== 'serial') return null;
    const ports = await navigator.serial.getPorts();
    if (!ports.length) return null;
    const port = ports.find((p) => (p.getInfo().bluetoothServiceClassId || '').toLowerCase() === SPP_UUID) || ports[0];
    const t = new SerialTransport(port, portName(port));
    t.quick = true;
    return t;
  }
  async open() {
    if (this.port.writable) return;
    if (!this.watching) {
      this.watching = true;
      // Chrome says when the port's device has gone (switched off, asleep, out of range).
      this.port.addEventListener?.('disconnect', () => { logBt('printer dropped the Bluetooth Classic link'); this.onDrop?.(); });
    }
    try {
      logBt('opening Bluetooth Classic');
      await this.port.open({ baudRate: 115200, bufferSize: 65536 });
      logBt('Bluetooth Classic open');
      this.listen();
    } catch (e) {
      logBt(`Bluetooth Classic wouldn't open: ${errText(e)}`);
      // Reconnecting to the printer used before: it is most likely off or out of range, so say that. The advice to
      // switch to Bluetooth LE is only for a first connection that won't open.
      if (this.quick) throw new Error('The printer didn’t answer over Bluetooth Classic. Switch it on, keep it close, then try again.');
      throw new Error('it wouldn’t connect over Bluetooth Classic. Tap the printer at the top, Disconnect, then Connect Bluetooth printer (Bluetooth LE) and pick it');
    }
  }
  // Log whatever the printer sends back (Labelife's printers answer 7E 01 7E for "got it", 7E 00 7E for "send again").
  async listen() {
    if (this.listening || !this.port.readable) return;
    this.listening = true;
    try {
      const reader = this.port.readable.getReader();
      this.reader = reader;
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value && value.length) { this.onAnswer?.(value); logBt(`printer says: ${Array.from(value.slice(0, 40), (b) => b.toString(16).padStart(2, '0')).join(' ')}`); }
      }
    } catch (e) {
      logBt(`stopped listening: ${errText(e)}`);
      if (e && e.name === 'NetworkError' && !this.closing) this.onDrop?.(); // the device has gone
    } finally {
      this.listening = false;
      try { this.reader?.releaseLock(); } catch { /* ignore */ } // a reader left locked stops the port closing
      this.reader = null;
    }
  }
  async write(data, sent) {
    await this.open();
    logBt(`sending ${data.length} bytes over Bluetooth Classic`);
    const writer = this.port.writable.getWriter();
    try {
      const chunk = 8192;
      for (let i = 0; i < data.length; i += chunk) {
        await writer.ready;
        this.flying = true; // a piece is on its way: if this fails, it may or may not have arrived
        await writer.write(data.subarray(i, i + chunk));
        this.flying = false;
        sent?.(Math.min(data.length, i + chunk));
      }
      await writer.ready;
      logBt(`all ${data.length} bytes sent over Bluetooth Classic`);
    } catch (e) {
      logBt(`Bluetooth Classic send failed: ${errText(e)}`);
      throw e;
    } finally {
      writer.releaseLock();
    }
  }
  async close() {
    this.closing = true;
    try {
      try { await this.reader?.cancel(); } catch { /* ignore */ }
      try { this.reader?.releaseLock(); } catch { /* ignore */ } // a locked reader stops the port closing
      try { await this.port.close(); } catch { /* already closed */ }
    } finally {
      this.closing = false;
    }
    logBt('Bluetooth Classic closed');
  }
}

function portName(port) {
  try {
    const i = port.getInfo();
    if (i.bluetoothServiceClassId) return 'Bluetooth Classic printer';
    if (i.usbVendorId) return 'USB serial printer';
  } catch { /* ignore */ }
  return 'Printer';
}

class BleTransport {
  constructor(device) { this.device = device; this.kind = 'ble'; this.name = device.name || 'Bluetooth LE printer'; this.ch = null; }
  static async request() {
    const device = await navigator.bluetooth.requestDevice({ acceptAllDevices: true, optionalServices: BLE_SERVICES });
    return opened(new BleTransport(device));
  }
  // Chrome's list, showing only the printer used before (by its name), so it's one tap to pick it.
  static async again(want) {
    const device = await navigator.bluetooth.requestDevice(want?.name
      ? { filters: [{ name: want.name }], optionalServices: BLE_SERVICES }
      : { acceptAllDevices: true, optionalServices: BLE_SERVICES });
    return opened(new BleTransport(device));
  }
  static async restore(want) {
    if (!support.ble || !navigator.bluetooth.getDevices) return null;
    const list = await navigator.bluetooth.getDevices().catch(() => []);
    // Only the printer chosen before (by its id, or its name), never just the first device Chrome remembers.
    const d = list.find((x) => want?.id && x.id === want.id) || list.find((x) => want?.name && x.name === want.name);
    return d ? new BleTransport(d) : null;
  }
  async open() {
    if (this.ch && this.device.gatt.connected) return;
    if (!this.watching) {
      this.watching = true;
      this.device.addEventListener('gattserverdisconnected', () => { logBt('printer dropped the Bluetooth link'); this.onDrop?.(); });
    }
    logBt(`connecting to ${this.name}`);
    const server = await this.device.gatt.connect();
    logBt('connected; looking for print channels');
    const services = await server.getPrimaryServices();
    logBt(`services: ${services.map((s) => s.uuid.slice(4, 8)).join(', ') || 'none'}`);
    // Known print channels first (Phomemo/Aimo use ff00/ff02, others ffe0/ffe1, ae30/ae01, 18f0/2af1...).
    const preferred = ['ff02', 'ffe1', 'ae01', '2af1', 'fec7', 'ae3b', 'ff03', '49535343-8841', 'bef8d6c9'];
    const found = [];
    const notify = [];
    for (const sv of services) {
      let chars = [];
      try { chars = await sv.getCharacteristics(); } catch (e) { logBt(`${sv.uuid.slice(4, 8)}: ${errText(e)}`); continue; }
      for (const c of chars) {
        const p = c.properties;
        const has = ['read', 'write', 'writeWithoutResponse', 'notify', 'indicate'].filter((k) => p[k]).join('+');
        logBt(`  ${sv.uuid.slice(4, 8)}/${c.uuid.slice(4, 8)} ${has}`);
        if (p.writeWithoutResponse || p.write) found.push(c);
        if (p.notify || p.indicate) notify.push(c);
      }
    }
    this.channels = found.map((c) => `${c.service.uuid.slice(4, 8)}/${c.uuid.slice(4, 8)}`);
    if (!found.length) throw new Error('Connected, but this printer has no Bluetooth LE print channel. Use \u201cBluetooth Classic\u201d instead.');
    const rank = (c) => { const i = preferred.findIndex((p) => c.uuid.includes(p)); return i < 0 ? 99 : i; };
    found.sort((a, b) => rank(a) - rank(b));
    this.found = found;
    this.pick = Math.min(this.pick ?? 0, found.length - 1);
    this.ch = found[this.pick];
    this.channel = `${this.ch.service.uuid.slice(4, 8)}/${this.ch.uuid.slice(4, 8)}`;
    this.credits = 0;
    this.creditMode = false;
    this.replies = 0;
    // Labelife listens on the printer's reply channel (ff01) before sending; some printers won't take data until
    // someone is listening, so switch replies on for every channel in the print service that offers them.
    for (const c of notify.filter((c) => c.service.uuid === this.ch.service.uuid)) {
      try {
        if (!c.listening) {
          c.addEventListener('characteristicvaluechanged', (ev) => {
            const v = new Uint8Array(ev.target.value.buffer);
            const text = Array.from(v, (b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : `<${b.toString(16).padStart(2, '0')}>`)).join('');
            if (!(v[0] === 1 && v.length === 2 && this.sending)) logBt(`printer says (${c.uuid.slice(4, 8)}): ${text.slice(0, 80)}`);
            if (v.length === 1) this.onAnswer?.(v);
            this.replies = (this.replies || 0) + 1;
            // The printer's Bluetooth chip runs credit flow control: 01 n = "n more pieces welcome",
            // 02 lo hi = the biggest piece it takes. Sending exactly as fast as it asks is the quickest safe speed.
            if (v[0] === 1 && v.length === 2) { this.credits = (this.credits || 0) + v[1]; this.creditMode = true; }
            else if (v[0] === 2 && v.length === 3) this.maxPiece = Math.max(20, Math.min(240, v[1] | (v[2] << 8)) - 4);
            if (this.onReply) this.onReply();
          });
          c.listening = true;
        }
        await c.startNotifications();
        logBt(`listening on ${c.uuid.slice(4, 8)}`);
      } catch (e) {
        logBt(`couldn't listen on ${c.uuid.slice(4, 8)}: ${errText(e)}`);
      }
    }
    await sleep(300); // give the printer a moment after connecting before sending
    logBt(`using ${this.channel} (${this.ch.properties.write ? 'with' : 'without'} response)`);
  }
  // once: a piece that fails is not tried again here (used for the end of a label, see Printer.push).
  async write(data, onSent, { once = false } = {}) {
    await this.open();
    if (this.creditMode) return this.writeCredits(data, onSent);
    logBt(`sending ${data.length} bytes on ${this.channel}`);
    const sizes = [240, 180, 100, 60, 20];
    let size = this.size ?? 0;
    let withResp = this.withResp ?? !!this.ch.properties.write;
    let fails = 0;
    const RATE = 4; // bytes per millisecond, for printers without credit flow control
    const started = Date.now();
    let sent = 0;
    for (let i = 0; i < data.length; ) {
      const part = data.subarray(i, i + sizes[size]);
      try {
        this.flying = true; // a piece is on its way: if this fails, it may or may not have arrived
        if (withResp) await this.ch.writeValueWithResponse(part);
        else await this.ch.writeValueWithoutResponse(part);
        this.flying = false;
        sent += part.length;
        const ahead = sent / RATE - (Date.now() - started);
        if (ahead > 0) await sleep(ahead);
        i += part.length;
        onSent?.(i);
        fails = 0;
      } catch (e) {
        logBt(`  piece at ${i} (${part.length} bytes) failed: ${errText(e)}; link ${this.device.gatt.connected ? 'still up' : 'dropped'}`);
        if (once) throw e;
        if (++fails > 14) throw e;
        if (size < sizes.length - 1) size++;
        else if (withResp && this.ch.properties.writeWithoutResponse) { withResp = false; size = 0; }
        else if (fails > 3) throw e;
        await sleep(300);
        if (!this.device.gatt.connected) { this.ch = null; await this.open(); }
      }
    }
    logBt(`all ${data.length} bytes sent in ${((Date.now() - started) / 1000).toFixed(1)}s`);
    this.size = size;
    this.withResp = withResp;
  }
  // Credit flow control: send a piece only while the printer has said it has room, as fast as it frees room.
  async writeCredits(data, onSent) {
    const piece = this.maxPiece || 240;
    const fast = !!this.ch.properties.writeWithoutResponse;
    logBt(`sending ${data.length} bytes on ${this.channel} (${piece}-byte pieces, as fast as the printer asks)`);
    const started = Date.now();
    let waits = 0;
    this.sending = true;
    try {
      for (let i = 0; i < data.length; ) {
        if (!this.device.gatt.connected) throw new Error('the printer dropped the Bluetooth link');
        if ((this.credits || 0) <= 0) {
          const got = await this.waitReply(3000);
          if (!got && (this.credits || 0) <= 0) { waits++; this.credits = 1; } // no word for 3 s: try one piece anyway
          continue;
        }
        const part = data.subarray(i, i + piece);
        this.credits--;
        this.flying = true;
        if (fast) await this.ch.writeValueWithoutResponse(part);
        else await this.ch.writeValueWithResponse(part);
        this.flying = false;
        i += part.length;
        onSent?.(i);
      }
    } catch (e) {
      logBt(`sending failed: ${errText(e)}`);
      throw e;
    } finally {
      this.sending = false;
    }
    logBt(`all ${data.length} bytes sent in ${((Date.now() - started) / 1000).toFixed(1)}s${waits ? ` (${waits} long waits)` : ''}`);
  }
  waitReply(ms) {
    return new Promise((resolve) => {
      const seen = this.replies || 0;
      const timer = setTimeout(() => { this.onReply = null; resolve(false); }, ms);
      this.onReply = () => { if (this.replies > seen) { clearTimeout(timer); this.onReply = null; resolve(true); } };
    });
  }
  async close() { try { this.device.gatt.disconnect(); } catch { /* ignore */ } }
}

class UsbTransport {
  constructor(device) { this.device = device; this.kind = 'usb'; this.name = device.productName || 'USB printer'; this.ep = null; this.iface = null; }
  static async request() {
    const device = await navigator.usb.requestDevice({ filters: [{ classCode: 7 }] });
    return opened(new UsbTransport(device));
  }
  static async again() { return UsbTransport.request(); }
  static async restore() {
    if (!support.usb) return null;
    const list = await navigator.usb.getDevices();
    return list.length ? new UsbTransport(list[0]) : null;
  }
  async open() {
    if (this.ep && this.device.opened) return;
    if (!this.device.opened) await this.device.open();
    if (this.device.configuration === null) await this.device.selectConfiguration(1);
    for (const iface of this.device.configuration.interfaces) {
      for (const alt of iface.alternates) {
        const out = alt.endpoints.find((e) => e.direction === 'out' && e.type === 'bulk');
        if (out) {
          await this.device.claimInterface(iface.interfaceNumber);
          this.iface = iface.interfaceNumber;
          this.ep = out.endpointNumber;
          return;
        }
      }
    }
    throw new Error('No USB print channel found on this device.');
  }
  async write(data, sent) {
    await this.open();
    const chunk = 16384;
    for (let i = 0; i < data.length; i += chunk) {
      this.flying = true;
      await this.device.transferOut(this.ep, data.subarray(i, i + chunk));
      this.flying = false;
      sent?.(Math.min(data.length, i + chunk));
    }
  }
  async close() { try { await this.device.close(); } catch { /* ignore */ } }
}

const TRANSPORTS = { serial: SerialTransport, ble: BleTransport, usb: UsbTransport };

export class Printer {
  constructor() { this.t = null; this.listeners = new Set(); this.asleep = false; this.retryWaits = RETRY_WAITS; }
  get connected() { return !!this.t; }
  get name() { return this.t ? this.t.name : ''; }
  get kind() { return this.t ? this.t.kind : ''; }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  emit() { for (const fn of this.listeners) fn(this); }
  async connect(kind) {
    const T = TRANSPORTS[kind];
    if (!T) throw new Error('Unknown connection type');
    if (this.t) { await this.release(); this.emit(); }
    this.unwatch();
    this.adopt(await T.request());
    remember(this.t);
    this.emit();
    return this.t;
  }
  // Take a link into use, and hear about it if the printer drops it.
  adopt(t) {
    this.t = t;
    this.asleep = false;
    t.onDrop = () => this.dropped(t);
  }
  // Let go of the link on purpose (not a drop).
  async release() {
    const t = this.t;
    this.t = null;
    if (t) { t.onDrop = null; await shut(t); }
  }
  // The printer dropped the link by itself (asleep, switched off, out of range): stop showing it as connected,
  // close what is left of the link, and where Chrome can, watch for it to come back. While a label is being sent
  // send() deals with a drop itself.
  dropped(t) {
    if (this.t !== t || this.sending) return;
    this.lost(t);
    this.watch().catch(() => {});
  }
  lost(t) {
    logBt('printer asleep or out of range');
    t.onDrop = null;
    if (this.t === t) this.t = null;
    this.asleep = true;
    this.emit();
    shut(t);
  }
  // The page is on screen again: if the printer had dropped, try it quietly (no list), else watch for it.
  async wake() {
    if (this.t || !this.asleep || this.sending || this.waking || !remembered()) return null;
    this.waking = true;
    try {
      const t = await this.restore();
      if (t) logBt('printer is back; connected by itself');
      else await this.watch().catch(() => false);
      return t;
    } finally {
      this.waking = false;
    }
  }
  // Re-use the printer chosen before, without the picker. It only counts as connected once it has actually
  // answered: a printer that is off or out of range shows as not connected, rather than "connected" with prints
  // going nowhere (as happened after the 1.2.0 update reloaded the app).
  async restore() {
    const want = remembered();
    if (!want || !TRANSPORTS[want.kind]) return null;
    try {
      const t = await TRANSPORTS[want.kind].restore(want);
      if (!t) return null;
      await openWithin(t, 10000, 'The printer didn’t answer', () => sameLink(this.t, t));
      if (this.t) { if (!sameLink(this.t, t)) await shut(t); return this.t; } // something else connected meanwhile
      this.adopt(t);
      remember(t);
      this.emit();
      return t;
    } catch {
      return null;
    }
  }
  // The one-tap Reconnect button. Must run straight from a tap (Chrome only shows its list after one).
  // 1. Chrome still allows the printer: connect with no list; it must answer within 10 s, else it's off.
  // 2. Chrome has forgotten it: show Chrome's list with only that printer in it (one more tap).
  async reconnect() {
    const want = remembered();
    const T = want && TRANSPORTS[want.kind];
    if (!T) throw new Error('No printer saved yet');
    if (this.t) return this.t;
    this.unwatch();
    const t = await T.restore(want).catch(() => null);
    if (t) {
      try {
        await openWithin(t, 10000, 'no answer', () => sameLink(this.t, t));
      } catch (e) {
        logBt(`reconnect: ${errText(e)}`);
        const err = new Error('The printer didn’t answer. Switch it on, keep it close, then tap Reconnect again.');
        err.name = 'PrinterOff';
        throw err;
      }
      this.adopt(t);
    } else {
      logBt('reconnect: Chrome has forgotten the printer, asking with only it in the list');
      this.adopt(await T.again(want));
    }
    remember(this.t);
    this.emit();
    return this.t;
  }
  // Bluetooth LE only, where Chrome can: connect by itself as soon as the saved printer is switched on.
  async watch() {
    const want = remembered();
    if (this.t || this.watching || want?.kind !== 'ble' || !support.ble || !navigator.bluetooth.getDevices) return false;
    const d = (await navigator.bluetooth.getDevices().catch(() => [])).find((x) => (want.id && x.id === want.id) || (want.name && x.name === want.name));
    if (!d || !d.watchAdvertisements) return false;
    const stop = new AbortController();
    let busy = false;
    const seen = async () => {
      if (this.t || busy) return;
      busy = true;
      try { if (await this.restore()) { logBt('printer switched on; connected by itself'); this.unwatch(); } } finally { busy = false; }
    };
    d.addEventListener('advertisementreceived', seen);
    try {
      await d.watchAdvertisements({ signal: stop.signal });
    } catch (e) {
      d.removeEventListener('advertisementreceived', seen);
      logBt(`can't watch for the printer: ${errText(e)}`);
      return false;
    }
    this.watching = { stop: () => { stop.abort(); d.removeEventListener('advertisementreceived', seen); } };
    logBt('watching for the printer to switch on');
    return true;
  }
  unwatch() { if (this.watching) { this.watching.stop(); this.watching = null; } }
  forget() { this.unwatch(); forgetPrinter(); this.asleep = false; this.emit(); }
  async disconnect() { await this.release(); this.asleep = false; this.emit(); }
  // Send a run one label at a time. If the link drops only the label being sent is tried again, so the ones already out
  // don't print twice. `build` turns a planned send (queue.js planChunks) into bytes. A failure carries `next`: the first
  // label that hasn't gone.
  async sendLabels(chunks, build, { progress, stopped } = {}) {
    for (const c of chunks) {
      if (stopped?.()) return { done: false, next: c.first };
      const bytes = build(c);
      progress?.(c, 0);
      try {
        await this.send(bytes, (n) => progress?.(c, n / bytes.length));
      } catch (e) {
        e.next = c.first;
        throw e;
      }
    }
    return { done: true };
  }
  // Ask the printer how it is. null: it didn't answer (not every printer can).
  async status(ms = 1500) {
    const t = this.t;
    if (!t || t.kind === 'usb') return null;
    let timer;
    try {
      const answer = new Promise((resolve) => {
        t.onAnswer = (v) => { if (v.length === 1) resolve(v[0]); };
        timer = setTimeout(() => resolve(null), ms);
      });
      await this.settle();
      await t.write(new Uint8Array([0x1b, 0x21, 0x3f]));
      const byte = await answer;
      if (byte === null) return null;
      const s = readStatus(byte);
      logBt(`status ${byte.toString(16).padStart(2, '0')}: ${s.text}`);
      return s;
    } catch (e) {
      logBt(`couldn't ask for the printer's status: ${errText(e)}`);
      return null;
    } finally {
      clearTimeout(timer);
      t.onAnswer = null;
    }
  }
  // If the link dropped part-way through a label, the printer may still be waiting for the rest of its picture and would
  // swallow the start of whatever comes next. So first fill up what it's owed with blank dots and end the line. Nothing
  // prints from it, because the half label never got its PRINT, and the next label starts by clearing the page.
  async settle() {
    if (!this.owed) return;
    const pad = new Uint8Array(this.owed + 2).fill(0xff);
    pad.set([13, 10], this.owed);
    let at = 0;
    logBt(`finishing off the label that was cut short (${this.owed} bytes)`);
    try { await this.t.write(pad, (n) => { at = n; }); } finally { this.owed = Math.max(0, this.owed - at); }
  }
  // One go at a label. The label is handed over in two steps: everything but its last few bytes, then those. A label
  // only prints once its PRINT line has arrived whole, and that line ends in the last step. So:
  //  - a failure in the first step can't have printed anything. What the printer is still owed is noted, so settle()
  //    fills it in before anything else is sent, and the label can safely be sent again.
  //  - a failure while the last step was on its way is the one case nobody can tell: the label may be printing. It is
  //    marked `atEnd` and send() never sends that label again by itself.
  async push(bytes, sent) {
    const t = this.t;
    await this.settle();
    const cut = Math.max(0, bytes.length - TAIL);
    let at = 0;
    const step = (from, to, opts) => { t.flying = false; return t.write(bytes.subarray(from, to), (n) => { at = from + n; sent?.(at); }, opts); };
    try {
      if (cut) await step(0, cut);
    } catch (e) {
      // Owed whenever any of it went or was on its way (a piece that failed may still have arrived); a little over,
      // for a piece that was lost on the way.
      if (at || t.flying) this.owed = bytes.length - at + 512;
      throw e;
    }
    try {
      await step(cut, bytes.length, { once: true });
    } catch (e) {
      if (at > cut || t.flying) { this.owed = bytes.length - at + 512; e.atEnd = true; } // the end may have arrived
      else if (at) this.owed = bytes.length - at + 512; // the end never left: nothing printed
      throw e;
    }
  }
  // Send one label. If the printer doesn't take it (it may have slept), the link is closed and the label is tried
  // again after 1.5 s, then after 3 s more: the printer gets time to wake up, and each try starts with settle().
  // It is never sent again if its end may already have reached the printer (see push), so a label can't print twice.
  // If it still fails the printer shows as asleep, so the next press of Print reconnects rather than trying a dead link.
  async send(bytes, sent) {
    if (!this.t) throw new Error('No printer connected');
    const t = this.t;
    this.sending = true;
    try {
      for (let n = 0; ; n++) {
        try {
          await this.push(bytes, sent);
          return;
        } catch (e) {
          const wait = this.retryWaits[n];
          if (e.atEnd || wait === undefined) {
            logBt(e.atEnd ? `the link failed as the label finished: ${errText(e)}; not sending it again` : `try ${n + 1} failed: ${errText(e)}`);
            this.lost(t);
            const err = new Error(e.atEnd
              ? 'the printer stopped answering just as this label finished sending. Check whether it printed before you print it again'
              : 'the printer stopped answering');
            err.maybePrinted = !!e.atEnd;
            throw err;
          }
          logBt(`print failed: ${errText(e)}; trying again in ${wait / 1000}s`);
          await shut(t);
          await sleep(wait);
        }
      }
    } finally {
      this.sending = false;
    }
  }
}

// ---------- TSPL ----------
// Byte layout follows what Labelife sends to the PM-241 family ("tspl-c1"): a leading CRLF, then
// DENSITY / SPEED / REFERENCE / OFFSET / SIZE / GAP / DIRECTION / CLS, a BITMAP in mode 3
// (LZO-compressed, 1 = black dot), and PRINT 1,<copies>. One full job per page.
// pages: array of { mono: {w,h,wb,bits}, copies? }  opts: printer settings + label size in mm
export function buildTspl(pages, opts) {
  const enc = new TextEncoder();
  const parts = [];
  const txt = (s) => parts.push(enc.encode(s));
  const mm2 = (n) => (Math.round(n * 100) / 100).toFixed(2);
  const plain = opts.format !== 'lzo';
  for (const p of pages) {
    const m = p.mono;
    txt('\r\n');
    txt(`DENSITY ${Math.max(0, Math.min(15, Math.round(opts.density ?? 8)))}\r\n`);
    if (opts.speed) txt(`SPEED ${opts.speed}\r\n`);
    txt('REFERENCE 0,0\r\n');
    txt('OFFSET 0 mm\r\n');
    if (opts.offsetYmm) txt(`SHIFT ${Math.round((opts.offsetYmm / 25.4) * 203)}\r\n`);
    const sz = sizeForPrinter({ w: opts.wMm, h: opts.hMm }, opts.exactSmall !== false);
    txt(`SIZE ${sz.w} mm,${sz.h} mm\r\n`);
    if (opts.gapType === 'continuous') txt('GAP 0.00 mm,0.00 mm\r\n');
    else if (opts.gapType === 'bline') txt(`BLINE ${mm2(opts.gapMm)} mm,0.00 mm\r\n`);
    else txt(`GAP ${mm2(opts.gapMm)} mm,0.00 mm\r\n`);
    txt(`DIRECTION ${opts.flip ? 1 : 0},0\r\n`);
    txt('CLS\r\n');
    // Shift right by padding blank columns on the left.
    const xOff = Math.max(0, Math.round(((opts.offsetXmm || 0) / 25.4) * 203));
    const raster = shiftRaster(m, xOff);
    // Phomemo firmware: bit 1 = black. Standard TSPL: bit 0 = black. "invert" flips whichever is in use.
    const blackIsOne = plain ? !!opts.invert : !opts.invert;
    let data = raster.bits;
    if (!blackIsOne) {
      data = new Uint8Array(raster.bits.length);
      for (let i = 0; i < data.length; i++) data[i] = ~raster.bits[i] & 0xff;
      const padBits = raster.wb * 8 - raster.w;
      if (padBits) { const mask = (1 << padBits) - 1; for (let y = 0; y < raster.h; y++) data[y * raster.wb + raster.wb - 1] |= mask; }
    }
    if (plain) {
      txt(`BITMAP 0,0,${raster.wb},${raster.h},0,`);
      parts.push(data);
    } else {
      const z = lzo1xCompress(data);
      txt(`BITMAP 0,0,${raster.wb},${raster.h},3,${z.length},`);
      parts.push(z);
    }
    txt('\r\n');
    txt(`PRINT 1,${Math.max(1, p.copies || 1)}\r\n`);
  }
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

function shiftRaster(m, xOff) {
  if (!xOff) return m;
  const w = m.w + xOff, wb = Math.ceil(w / 8);
  const bits = new Uint8Array(wb * m.h);
  for (let y = 0; y < m.h; y++) for (let x = 0; x < m.w; x++) {
    if (m.bits[y * m.wb + (x >> 3)] & (0x80 >> (x & 7))) { const nx = x + xOff; bits[y * wb + (nx >> 3)] |= 0x80 >> (nx & 7); }
  }
  return { w, h: m.h, wb, bits };
}

// A feed-only command so the printer can find the next gap (handy after loading new labels).
export function buildFeed(opts) {
  const enc = new TextEncoder();
  const mm2 = (n) => (Math.round(n * 100) / 100).toFixed(2);
  const sz = sizeForPrinter({ w: opts.wMm, h: opts.hMm }, opts.exactSmall !== false);
  return enc.encode(`\r\nSIZE ${sz.w} mm,${sz.h} mm\r\nGAP ${mm2(opts.gapMm)} mm,0.00 mm\r\nFORMFEED\r\n`);
}
