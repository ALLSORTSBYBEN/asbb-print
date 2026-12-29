// ASBB Print: app shell, views and glue.
import { projects, drafts, recent, keepStorage, uid, loadSettings, saveSettings, exportBackup, readBackup, restoreProjects } from './store.js';
import {
  SIZES, sizeById, labelDots, mmToDots, openSource, findCropAreas, composeLabel, toMono, monoToCanvas,
  thumbFromMono, makeCanvas, packBits,
} from './image.js';
import { Printer, buildTspl, buildFeed, support, btLog, lastPrinter } from './printer.js';
import { Editor, renderDesign, newElement, packingSlipDesign, googleReviewDesign, parseCsv, FONTS, elId, resizeDesign, fitDesign, needsCode, setSlipCode, withoutPlaceholder, countedQrs } from './designer.js';
import { planChunks, totalLabels, staleRecent, backupClash } from './queue.js';

const VERSION = '1.4.2';
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let settings = loadSettings();
const printer = new Printer();
let job = null; // current print job
let editor = null; // designer
let editing = null; // project being designed { id?, name, design }
let installEvt = null;

// ---------- helpers ----------
let toastTimer;
function toast(msg, err = false, ms = 2600) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.toggle('err', err);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
const allSizes = () => [...SIZES, ...settings.customSizes];
function fillSizeSelect(sel, value) {
  sel.innerHTML = allSizes().map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('');
  sel.value = value && allSizes().some((s) => s.id === value) ? value : settings.sizeId;
}
function setSeg(segEl, value) {
  for (const b of segEl.querySelectorAll('button')) b.classList.toggle('on', b.dataset.v === String(value));
}
function onSeg(segEl, fn) {
  segEl.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    setSeg(segEl, b.dataset.v);
    fn(b.dataset.v);
  });
}
function persist() { saveSettings(settings); }
function openModal(id) { $(id).hidden = false; }
function closeModal(id) { $(id).hidden = true; }
for (const m of $$('.modal')) {
  m.addEventListener('click', (e) => { if ((e.target === m && !m.hasAttribute('data-keep')) || e.target.closest('[data-close]')) { m.hidden = true; m.dispatchEvent(new Event('closed')); } });
}

// ---------- navigation ----------
function show(view) {
  for (const v of ['home', 'job', 'design']) $(`#view-${v}`).hidden = v !== view;
  window.scrollTo(0, 0);
  if (view === 'home') { renderProjects(); renderDrafts(); renderRecent(); reloadIfIdle(); }
}
let viewStack = ['home'];
function go(view) { viewStack.push(view); history.pushState({ view }, ''); show(view); }
function back() { if (viewStack.length > 1) history.back(); else show('home'); }
window.addEventListener('popstate', () => {
  saveDraft();
  viewStack.pop();
  if (!viewStack.length) viewStack = ['home'];
  show(viewStack[viewStack.length - 1]);
});
for (const b of $$('[data-back]')) b.addEventListener('click', back);
$('#homeBtn').addEventListener('click', () => { saveDraft(); while (viewStack.length > 1) { viewStack.pop(); } history.replaceState({ view: 'home' }, ''); show('home'); });

// ---------- printer status ----------
const KIND = { serial: 'Bluetooth Classic', ble: 'Bluetooth LE', usb: 'USB' };
function ago(at) {
  if (!at) return '';
  const m = Math.round((Date.now() - at) / 60000);
  if (m < 2) return 'just now';
  if (m < 60) return `${m} minutes ago`;
  const h = Math.round(m / 60);
  if (h < 24) return h === 1 ? '1 hour ago' : `${h} hours ago`;
  const d = Math.round(h / 24);
  return d === 1 ? 'yesterday' : `${d} days ago`;
}
const ASLEEP = 'Printer asleep or out of range';
function updatePrinterUi() {
  const chip = $('#printerChip');
  const last = lastPrinter();
  chip.classList.toggle('on', printer.connected);
  // A printer that dropped the link by itself (asleep, off, out of range) says so; a tap still reconnects it.
  const asleep = !printer.connected && printer.asleep && !!last;
  chip.querySelector('.chip-text').textContent = printer.connected ? printer.name : asleep ? ASLEEP : last ? `Reconnect ${last.name}` : 'Connect printer';
  $('#lastBox').hidden = printer.connected || !last;
  if (last) {
    $('#lastName').textContent = `Reconnect ${last.name}`;
    $('#lastWhen').textContent = [KIND[last.kind], last.at ? `last used ${ago(last.at)}` : ''].filter(Boolean).join(' · ');
  }
  const st = $('#printerStatus');
  st.textContent = printer.connected ? `Connected: ${printer.name} (${{ serial: 'Bluetooth Classic', ble: 'Bluetooth LE', usb: 'USB' }[printer.kind]})` : asleep ? ASLEEP : 'Not connected';
  st.classList.toggle('ok', printer.connected);
}
printer.on(updatePrinterUi);

async function connect(kind) {
  // Bluetooth Classic (Web Serial) isn't in every Chrome build yet; fall back to Bluetooth LE automatically.
  if (kind === 'serial' && !support.serial) {
    if (support.ble) { toast('Trying Bluetooth LE…'); kind = 'ble'; }
  }
  try {
    if (kind === 'serial' && !support.serial) throw new Error('This browser can’t reach Bluetooth printers. Open ASBB Print in Chrome on Android, or on a computer in Chrome or Edge.');
    if (kind === 'ble' && !support.ble) throw new Error('Bluetooth LE isn’t available in this browser.');
    if (kind === 'usb' && !support.usb) throw new Error('USB printing isn’t available in this browser.');
    await printer.connect(kind);
    settings.transport = kind;
    persist();
    if (printer.t && printer.t.channels) { lastError = ''; showDiag(` \u00b7 LE channel ${printer.t.channel} of ${printer.t.channels.join(', ')}`); }
    toast('Printer connected');
  } catch (e) {
    console.warn('connect failed', kind, e);
    lastError = `${kind}: ${e && e.name ? e.name + ' – ' : ''}${e && e.message ? e.message : e}`;
    showDiag();
    if (e && e.name === 'NotFoundError') {
      toast(kind === 'serial'
        ? 'Printer not listed? Check it’s paired in your phone’s Bluetooth settings, or try “Bluetooth LE”.'
        : 'No printer chosen. Is it switched on and close by?', true, 6000);
      return;
    }
    if (e && (e.name === 'SecurityError' || e.name === 'NotAllowedError')) {
      toast('Chrome needs Bluetooth permission: phone Settings → Apps → Chrome → Permissions → Nearby devices → Allow.', true, 8000);
      return;
    }
    toast(e.message || String(e), true, 6000);
  }
}
let lastError = '';
let diagExtra = '';
let autoFacts = '';
function showDiag(extra = '') {
  diagExtra = extra;
  drawDiag();
  autoConnectFacts().then((t) => { if (t !== autoFacts) { autoFacts = t; drawDiag(); } });
}
function drawDiag() {
  const m = navigator.userAgent.match(/Chrome\/(\d+)/);
  const yes = (b) => (b ? 'yes' : 'no');
  $('#diag').textContent = `Chrome ${m ? m[1] : '?'} · Bluetooth: ${yes(support.serial)} · Bluetooth LE: ${yes(support.ble)} · USB: ${yes(support.usb)}${lastError ? ` · Last error: ${lastError}` : ''}${diagExtra}${autoFacts}`;
}
// Whether this phone's Chrome can ever reconnect by itself. Only asks Chrome what it already remembers: nothing is
// connected, and no list is shown.
async function autoConnectFacts() {
  const out = [];
  let devices = null;
  try {
    const bt = navigator.bluetooth;
    if (bt && typeof bt.getDevices === 'function') { devices = await bt.getDevices(); out.push(`LE getDevices: yes, ${devices.length} remembered`); }
    else out.push('LE getDevices: no');
  } catch { out.push('LE getDevices: failed'); }
  try {
    const proto = typeof BluetoothDevice !== 'undefined' && BluetoothDevice.prototype;
    out.push(`watchAdvertisements: ${(proto && 'watchAdvertisements' in proto) || (devices || []).some((d) => typeof d.watchAdvertisements === 'function') ? 'yes' : 'no'}`);
  } catch { out.push('watchAdvertisements: failed'); }
  try {
    const sp = navigator.serial;
    if (sp && typeof sp.getPorts === 'function') out.push(`Classic ports remembered: ${(await sp.getPorts()).length}`);
    else out.push('Classic getPorts: no');
  } catch { out.push('Classic getPorts: failed'); }
  return ` · ${out.join(' · ')}`;
}
$('#connSerial').addEventListener('click', () => connect('serial'));
$('#connBle').addEventListener('click', () => connect('ble'));
$('#connUsb').addEventListener('click', () => connect('usb'));
$('#connOff').addEventListener('click', () => printer.disconnect());
// One tap: the printer used last, with no list if Chrome allows it, else a list with only that printer in it.
let reconnecting = false;
async function quickConnect({ quiet = false } = {}) {
  if (printer.connected) return true;
  if (!lastPrinter() || reconnecting) return false;
  reconnecting = true;
  const chip = $('#printerChip');
  chip.classList.add('busy');
  try {
    await printer.reconnect();
    if (!quiet) toast('Printer connected');
    return true;
  } catch (e) {
    console.warn('reconnect failed', e);
    lastError = `reconnect: ${e && e.name ? e.name + ' – ' : ''}${e && e.message ? e.message : e}`;
    if (e && e.name === 'NotFoundError') toast('No printer chosen. Is it switched on and close by?', true, 6000);
    else if (e && (e.name === 'SecurityError' || e.name === 'NotAllowedError')) toast('Tap Reconnect to connect the printer.', true, 6000);
    else toast(e.message || String(e), true, 7000);
    return false;
  } finally {
    reconnecting = false;
    chip.classList.remove('busy');
    updatePrinterUi();
  }
}
$('#connLast').addEventListener('click', () => quickConnect());
$('#connForget').addEventListener('click', () => { printer.forget(); toast('Printer forgotten'); });
$('#printerChip').addEventListener('click', async () => {
  if (printer.connected || !lastPrinter()) return openSettings();
  if (!(await quickConnect())) openSettings();
});

async function ensurePrinter() {
  if (printer.connected) return true;
  if (lastPrinter() && (await quickConnect({ quiet: true }))) return true;
  openSettings();
  if (!lastPrinter()) toast('Connect your printer first', true);
  return false;
}

function printOpts(size) {
  return {
    wMm: size.w, hMm: size.h, gapType: settings.gapType, gapMm: settings.gapMm, density: settings.density, speed: settings.speed,
    offsetXmm: settings.offsetXmm, offsetYmm: settings.offsetYmm, flip: settings.flip, invert: settings.invert, format: settings.format, exactSmall: settings.exactSmall,
  };
}

// ---------- printing ----------
let printing = false;
let run = null; // the print run on screen: { items, size, total, title, keep, from, stop, recentId }

// items: [{ mono, copies, size? }] in printing order. Resolves true once every label has gone to the printer.
async function sendPages(items, size, { title = 'Label', keep = true } = {}) {
  if (printing) { toast('Still printing the last one', true); return false; }
  if (!items.length) { toast('Nothing to print', true); return false; }
  if (!(await ensurePrinter())) return false;
  run = { items, size, total: totalLabels(items), title, keep, from: 1, stop: false, recentId: '' };
  return doRun();
}

async function doRun() {
  if (printing || !run) return false;
  const r = run;
  printing = true;
  if (!(await ensurePrinter())) { printing = false; return false; }
  r.stop = false;
  const chip = $('#printerChip');
  chip.classList.add('busy');
  sheetSending(r, { first: r.from, last: r.from }, 0);
  // Keep the screen on: Android can drop the Bluetooth link when it goes off.
  const awake = await navigator.wakeLock?.request('screen').catch(() => null);
  let sent = r.from - 1;
  try {
    if (settings.statusWorks) {
      const s = await printer.status();
      if (s && !s.ok) throw Object.assign(new Error(s.text), { next: r.from, printerSays: true });
    }
    const res = await printer.sendLabels(planChunks(r.items, r.from), (c) => buildTspl([c], printOpts(c.size || r.size)), {
      stopped: () => r.stop,
      progress: (c, part) => { if (part >= 1) sent = c.last; sheetSending(r, c, part); },
    });
    if (!res.done) { r.from = res.next; sheetPaused(r, ''); return false; }
    closeModal('#printSheet');
    run = null;
    toast(`Sent to printer ✓ ${r.total} label${r.total === 1 ? '' : 's'}`);
    if (settings.statusWorks) setTimeout(askAfter, 2500);
    return true;
  } catch (e) {
    r.from = e.next || r.from;
    sheetPaused(r, e.printerSays ? `The printer says ${e.message}.` : `It stopped: ${e.message || e}.`);
    return false;
  } finally {
    printing = false;
    awake?.release().catch(() => {});
    chip.classList.remove('busy');
    if (sent > 0 && r.keep) await keepRecent(r);
    setTimeout(reloadIfIdle, 4000);
  }
}

// Once the last label has had time to start, see whether the printer has a problem to report.
async function askAfter() {
  if (printing || !printer.connected) return;
  const s = await printer.status();
  if (s && !s.ok) toast(`The printer says ${s.text}. Check the last labels came out.`, true, 8000);
}

function sheetSending(r, c, part) {
  $('#psTitle').textContent = r.total === 1 ? 'Sending your label' : c.last > c.first ? `Labels ${c.first} to ${c.last} of ${r.total}` : `Label ${c.first} of ${r.total}`;
  $('#psText').textContent = r.stop ? `Stopping after ${c.last > c.first ? 'these' : 'this one'}…` : r.title;
  const done = (c.first - 1 + (c.last - c.first + 1) * part) / r.total;
  $('#psBar').style.width = `${Math.round(done * 100)}%`;
  $('#psPaused').hidden = true;
  $('#psSending').hidden = r.total === 1;
  $('#psStop').disabled = r.stop;
  openModal('#printSheet');
}
function sheetPaused(r, why) {
  const out = r.from - 1;
  $('#psTitle').textContent = why ? 'Printing stopped' : 'Stopped';
  const what = out
    ? `${out} of ${r.total} labels went to the printer. Check what came out, then carry on from the next one you need.`
    : `${r.total === 1 ? 'Your label didn’t go.' : 'No labels went.'} Check the printer is on and close by, then try again.`;
  $('#psText').textContent = why ? `${why} ${what}` : what;
  $('#psBar').style.width = `${Math.round((out / r.total) * 100)}%`;
  $('#psFrom').value = r.from; $('#psFrom').max = r.total;
  $('#psFromField').hidden = r.total === 1;
  $('#psGo').textContent = out ? 'Carry on' : 'Try again';
  $('#psSending').hidden = true;
  $('#psPaused').hidden = false;
  openModal('#printSheet');
}
const setFrom = (n) => { if (run) { run.from = Math.max(1, Math.min(run.total, Math.round(Number(n) || 1))); $('#psFrom').value = run.from; } };
$('#psStop').addEventListener('click', () => { if (run) { run.stop = true; $('#psStop').disabled = true; $('#psText').textContent = 'Stopping after the label being sent…'; } });
$('#psMinus').addEventListener('click', () => setFrom(run.from - 1));
$('#psPlus').addEventListener('click', () => setFrom(run.from + 1));
$('#psFrom').addEventListener('change', (e) => setFrom(e.target.value));
$('#psGo').addEventListener('click', () => { setFrom($('#psFrom').value); doRun(); });
$('#psEnd').addEventListener('click', () => { run = null; closeModal('#printSheet'); reloadIfIdle(); });

// Ask the printer how it is (Settings). If it can answer, every print checks first from then on.
$('#askPrinter').addEventListener('click', async () => {
  if (printing || !(await ensurePrinter())) return;
  const out = $('#askOut');
  out.textContent = 'Asking…';
  const s = await printer.status(2500);
  settings.statusWorks = !!s; persist();
  out.textContent = s ? `It answered: ${s.text}. ASBB Print will now check before each print and warn you.` : 'It didn’t answer, so ASBB Print can’t warn you about empty rolls or an open lid. Printing still works as normal.';
});

// ---------- recent prints ----------
async function keepRecent(r) {
  if (r.recentId || r.items.length > 100) return; // already kept, or too big to be worth the space
  try {
    const size = { id: r.size.id, name: r.size.name, w: r.size.w, h: r.size.h };
    const rec = { id: uid(), at: Date.now(), title: r.title, size, total: r.total, items: r.items.map((i) => ({ mono: i.mono, copies: i.copies || 1, ...(i.size ? { size: i.size } : {}) })), thumb: await thumbFromMono(r.items[0].mono) };
    r.recentId = rec.id;
    await recent.put(rec);
    await renderRecent();
  } catch (e) { console.warn('recent print not kept', e); }
}
async function tidyRecent() {
  const list = await recent.all();
  const old = new Set(staleRecent(list));
  for (const id of old) await recent.remove(id);
  return list.filter((r) => !old.has(r.id));
}
let recentAll = false;
let recentUrls = [];
function whenText(at) {
  const d = new Date(at), today = new Date();
  const days = Math.round((new Date(today.toDateString()) - new Date(d.toDateString())) / 864e5);
  const t = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  return `${days === 0 ? 'Today' : days === 1 ? 'Yesterday' : d.toLocaleDateString('en-GB', { weekday: 'long' })} ${t}`;
}
async function renderRecent() {
  const list = await tidyRecent().catch(() => []);
  $('#recentSection').hidden = !list.length;
  for (const u of recentUrls) URL.revokeObjectURL(u);
  recentUrls = [];
  $('#recentList').innerHTML = (recentAll ? list : list.slice(0, 3)).map((r) => {
    const src = r.thumb instanceof Blob ? URL.createObjectURL(r.thumb) : '';
    if (src) recentUrls.push(src);
    return `<div class="rec" data-id="${esc(r.id)}">
      <button class="rec-open" data-look aria-label="Look at ${esc(r.title)}">${src ? `<img src="${src}" alt="">` : ''}<span class="rec-text"><b>${esc(r.title)}</b><small>${r.total} label${r.total === 1 ? '' : 's'} · ${whenText(r.at)}</small></span></button>
      <button class="btn primary small" data-again>Print again</button>
      <button class="icon-btn rec-x" data-x aria-label="Remove ${esc(r.title)}">✕</button></div>`;
  }).join('');
  $('#recentMore').hidden = list.length <= 3;
  $('#recentMore').textContent = recentAll ? 'Show fewer' : `Show all ${list.length}`;
}
$('#recentMore').addEventListener('click', () => { recentAll = !recentAll; renderRecent(); });
$('#recentClear').addEventListener('click', async () => {
  if (await choose('Clear recent prints?', 'This removes them from this phone and can’t be undone. Your saved projects stay.', [['yes', 'Clear them'], ['', 'Keep them']])) { await recent.clear(); renderRecent(); }
});
$('#recentList').addEventListener('click', async (e) => {
  const id = e.target.closest('.rec')?.dataset.id;
  const r = id && await recent.get(id).catch(() => null);
  if (!r) return;
  if (e.target.closest('[data-x]')) { await recent.remove(id); renderRecent(); }
  else if (e.target.closest('[data-again]')) sendPages(r.items, r.size, { title: r.title, keep: false });
  else if (e.target.closest('[data-look]')) openJobFromRecent(r);
});

// ---------- a question with big buttons ----------
// options: [[value, label]...]. Resolves the value pressed, or '' if it's closed.
function choose(title, text, options) {
  return new Promise((resolve) => {
    $('#askTitle').textContent = title;
    $('#askText').textContent = text;
    $('#askBtns').innerHTML = options.map(([v, t], i) => `<button class="btn ${i === 0 ? 'primary' : 'ghost'}" data-v="${esc(v)}">${esc(t)}</button>`).join('');
    const shut = () => end('');
    const end = (v) => { closeModal('#askModal'); $('#askModal').removeEventListener('closed', shut); resolve(v); };
    $('#askModal').addEventListener('closed', shut);
    $('#askBtns').onclick = (e) => { const b = e.target.closest('[data-v]'); if (b) end(b.dataset.v); };
    openModal('#askModal');
  });
}

// ---------- test print ----------
function testPattern(size) {
  const d = labelDots(size);
  const c = makeCanvas(d.w, d.h);
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, d.w, d.h);
  x.fillStyle = '#000';
  const m = mmToDots(2);
  x.lineWidth = 6; x.strokeRect(m, m, d.w - 2 * m, d.h - 2 * m);
  const big = Math.min(d.w, d.h);
  x.textAlign = 'center'; x.textBaseline = 'middle';
  x.font = `700 ${Math.round(big * 0.1)}px Poppins, Arial, sans-serif`;
  x.fillText('ASBB Print', d.w / 2, d.h * 0.22);
  x.font = `400 ${Math.round(big * 0.05)}px Poppins, Arial, sans-serif`;
  x.fillText('Test print — it works!', d.w / 2, d.h * 0.32);
  x.fillText(`${size.name}`, d.w / 2, d.h * 0.39);
  // arrow showing top
  x.font = `700 ${Math.round(big * 0.07)}px Arial, sans-serif`;
  x.fillText('↑ TOP', d.w / 2, m + big * 0.07);
  // solid bar and checkerboard so a negative print is obvious
  x.fillRect(d.w * 0.15, d.h * 0.48, d.w * 0.7, d.h * 0.06);
  const cell = Math.round(big * 0.04);
  for (let r = 0; r < 4; r++) for (let k = 0; k < Math.floor((d.w * 0.7) / cell); k++) if ((r + k) % 2 === 0) x.fillRect(d.w * 0.15 + k * cell, d.h * 0.6 + r * cell, cell, cell);
  x.font = `400 ${Math.round(big * 0.04)}px Poppins, Arial, sans-serif`;
  x.fillText('The bar above should be solid black.', d.w / 2, d.h * 0.82);
  x.fillText('If it’s white, tick “negative” in Settings.', d.w / 2, d.h * 0.87);
  return toMono(c, 'sharp');
}
async function testPrint() {
  const size = sizeById(settings.sizeId, settings.customSizes);
  await sendPages([{ mono: testPattern(size), copies: 1 }], size, { title: 'Test print', keep: false });
}
$('#actTest').addEventListener('click', testPrint);
$('#testPrint').addEventListener('click', testPrint);
$('#feedBtn').addEventListener('click', async () => {
  if (!(await ensurePrinter())) return;
  try { await printer.send(buildFeed(printOpts(sizeById(settings.sizeId, settings.customSizes)))); toast('Fed one label'); } catch (e) { toast(e.message, true); }
});

// ---------- settings modal ----------
function openSettings() {
  fillSizeSelect($('#sSize'), settings.sizeId);
  $('#sGapType').value = settings.gapType;
  $('#sGap').value = settings.gapMm; $('#gapOut').textContent = `${settings.gapMm} mm`;
  $('#sDensity').value = settings.density; $('#densOut').textContent = settings.density;
  $('#sSpeed').value = settings.speed;
  $('#sOffX').value = settings.offsetXmm; $('#sOffY').value = settings.offsetYmm;
  $('#sFlip').checked = settings.flip; $('#sInvert').checked = settings.invert;
  $('#sFormat').value = settings.format || 'plain';
  $('#sExact').checked = settings.exactSmall;
  showStorage();
  $('#installBtn2').hidden = !installEvt;
  renderCustomSizes();
  updatePrinterUi();
  showDiag();
  openModal('#settingsModal');
}
$('#settingsBtn').addEventListener('click', openSettings);
$('#sSize').addEventListener('change', (e) => { settings.sizeId = e.target.value; persist(); });
$('#sGapType').addEventListener('change', (e) => { settings.gapType = e.target.value; persist(); });
$('#sGap').addEventListener('input', (e) => { settings.gapMm = Number(e.target.value); $('#gapOut').textContent = `${settings.gapMm} mm`; persist(); });
$('#sDensity').addEventListener('input', (e) => { settings.density = Number(e.target.value); $('#densOut').textContent = settings.density; persist(); });
$('#sSpeed').addEventListener('change', (e) => { settings.speed = e.target.value; persist(); });
$('#sOffX').addEventListener('change', (e) => { settings.offsetXmm = Number(e.target.value) || 0; persist(); });
$('#sOffY').addEventListener('change', (e) => { settings.offsetYmm = Number(e.target.value) || 0; persist(); });
$('#sFlip').addEventListener('change', (e) => { settings.flip = e.target.checked; persist(); });
$('#sInvert').addEventListener('change', (e) => { settings.invert = e.target.checked; persist(); });
$('#sExact').addEventListener('change', (e) => { settings.exactSmall = e.target.checked; persist(); });
$('#sFormat').addEventListener('change', (e) => { settings.format = e.target.value; persist(); });
function renderCustomSizes() {
  $('#customList').innerHTML = settings.customSizes.map((s) => `<span>${esc(s.name)} <button data-del="${esc(s.id)}" aria-label="Remove ${esc(s.name)}">✕</button></span>`).join('');
}
$('#customList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-del]');
  if (!b) return;
  settings.customSizes = settings.customSizes.filter((s) => s.id !== b.dataset.del);
  if (settings.sizeId === b.dataset.del) settings.sizeId = '4x6';
  persist(); renderCustomSizes(); fillSizeSelect($('#sSize'), settings.sizeId);
});
$('#addSize').addEventListener('click', () => {
  const w = Number($('#cW').value), h = Number($('#cH').value);
  if (!(w >= 10 && w <= 120 && h >= 10 && h <= 400)) { toast('Width 10–120 mm, height 10–400 mm', true); return; }
  const s = { id: `c${w}x${h}`, name: `${w} × ${h} mm (custom)`, w, h };
  if (!settings.customSizes.some((c) => c.id === s.id)) settings.customSizes.push(s);
  persist(); renderCustomSizes(); fillSizeSelect($('#sSize'), settings.sizeId);
  $('#cW').value = ''; $('#cH').value = '';
  toast('Size added');
});

// backup
async function doBackup() {
  try {
    const blob = await exportBackup();
    const name = `asbb-print-backup-${new Date().toISOString().slice(0, 10)}.json`;
    const file = new File([blob], name, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: 'ASBB Print backup' }).catch(() => downloadBlob(blob, name));
    } else downloadBlob(blob, name);
    settings.lastBackup = Date.now(); settings.savesSinceBackup = 0; persist();
    $('#backupBanner').hidden = true;
  } catch (e) { toast(`Backup failed: ${e.message}`, true); }
}
function downloadBlob(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
$('#exportBtn').addEventListener('click', doBackup);
$('#backupNowBtn').addEventListener('click', doBackup);
$('#importBtn').addEventListener('click', () => $('#importInput').click());
$('#importInput').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    let list = await readBackup(f);
    const newer = backupClash(await projects.all(), list);
    if (newer.length) {
      const names = newer.slice(0, 5).map((p) => `“${p.name}”`).join(', ') + (newer.length > 5 ? ` and ${newer.length - 5} more` : '');
      const answer = await choose('Newer on this phone', `You’ve changed ${newer.length === 1 ? 'this label' : 'these labels'} since the backup was made: ${names}.`, [
        ['keep', 'Keep the newer ones, restore the rest'], ['all', 'Replace them with the backup'], ['', 'Cancel'],
      ]);
      if (!answer) return;
      if (answer === 'keep') { const skip = new Set(newer.map((p) => p.id)); list = list.filter((p) => !skip.has(p.id)); }
    }
    const n = await restoreProjects(list);
    toast(`Restored ${n} project${n === 1 ? '' : 's'}`);
    renderProjects();
  } catch (err) { toast(err.message, true, 5000); }
});

// install
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvt = e;
  $('#installBanner').hidden = false;
  $('#installBtn2').hidden = false;
});
async function install() {
  if (!installEvt) return;
  installEvt.prompt();
  await installEvt.userChoice.catch(() => {});
  installEvt = null;
  $('#installBanner').hidden = true; $('#installBtn2').hidden = true;
}
$('#installBtn').addEventListener('click', install);
$('#installBtn2').addEventListener('click', install);
window.addEventListener('appinstalled', () => { $('#installBanner').hidden = true; });

// ---------- projects ----------
const thumbUrls = new Map();
async function renderProjects() {
  const q = $('#projectSearch').value.trim().toLowerCase();
  let list = await projects.all();
  if (q) list = list.filter((p) => p.name.toLowerCase().includes(q));
  const grid = $('#projectGrid');
  for (const u of thumbUrls.values()) URL.revokeObjectURL(u);
  thumbUrls.clear();
  grid.innerHTML = list.map((p) => {
    let src = '';
    if (p.thumb instanceof Blob) { src = URL.createObjectURL(p.thumb); thumbUrls.set(p.id, src); }
    const size = sizeById(p.sizeId, settings.customSizes);
    const pages = p.type === 'crop' ? (p.pages?.length || 1) : (p.design?.data?.rows?.length || 1);
    return `<article class="tile" data-id="${esc(p.id)}">
      ${p.pinned ? '<span class="pin">PINNED</span>' : ''}
      <button class="tile-thumb" data-open aria-label="Open ${esc(p.name)}">${src ? `<img src="${src}" alt="">` : ''}</button>
      <div class="tile-body">
        <div class="tile-name">${esc(p.name)}</div>
        <div class="tile-meta">${esc(size.name.replace(/ \(.*\)/, ''))}${pages > 1 ? ` · ${pages} labels` : ''}</div>
        <div class="tile-row"><button class="btn primary small" data-print>Print</button><button class="btn ghost small" data-menu aria-label="More options">⋯</button></div>
      </div></article>`;
  }).join('');
  $('#projectsEmpty').hidden = list.length > 0 || !!q;
}
$('#projectSearch').addEventListener('input', renderProjects);
$('#projectGrid').addEventListener('click', async (e) => {
  const tile = e.target.closest('.tile');
  if (!tile) return;
  const p = await projects.get(tile.dataset.id);
  if (!p) return;
  if (e.target.closest('[data-print]')) quickPrint(p);
  else if (e.target.closest('[data-menu]')) projectMenu(p);
  else if (e.target.closest('[data-open]')) openProject(p);
});

// `on`: the label loaded in the printer, for a slip that follows a label. On cut labels everything has to be that size or
// the next label starts in the wrong place, so a slip made for another size is fitted to it. A continuous roll has no
// cuts, so there a slip keeps its own length.
async function projectPages(p, copies, on = null) {
  const own = sizeById(p.sizeId, settings.customSizes);
  if (on && p.type === 'design' && settings.gapType !== 'continuous' && (on.w !== own.w || on.h !== own.h)) {
    return { size: on, pages: await designPages(fitDesign(p.design, labelDots(on), on.id), copies ?? 1) };
  }
  const size = sizeById(p.sizeId, settings.customSizes);
  if (p.type === 'crop') return { size, pages: (p.pages || []).map((mono) => ({ mono, copies: copies ?? p.opts?.copies ?? 1 })) };
  return { size, pages: await designPages(p.design, copies ?? p.copies ?? 1) };
}

// The pages with the chosen slip after each label. null: the slip needs its code and the question was closed.
async function withSlips(pages, slipId, size) {
  const slip = slipId ? await projects.get(slipId) : null;
  if (!slip) return pages;
  if (!(await codeReady(slip))) return null;
  const s = await projectPages(slip, 1, size);
  return pages.flatMap((pg) => [pg, ...s.pages.map((x) => ({ ...x, size: s.size }))]);
}

// The packing slip asks for its discount code once. False if the question was closed without an answer.
async function codeReady(p) {
  if (p.type !== 'design' || !needsCode(p.design)) return true;
  return askCode(p);
}
function askCode(p) {
  return new Promise((resolve) => {
    const now = p.design.elements.find((el) => el.role === 'code')?.text.replace(/^code:\s*/i, '') || '';
    $('#codeInput').value = now;
    const shut = () => { end(); resolve(false); };
    const end = () => { $('#codeModal').removeEventListener('closed', shut); closeModal('#codeModal'); };
    const done = async (code) => {
      end();
      p.design = setSlipCode(p.design, code, $('#codeOffer').value.trim() || '10% off your next order');
      p.thumb = await thumbFromMono((await designPages(p.design, 1, 0, 1))[0].mono);
      await projects.put(p);
      renderProjects();
      resolve(true);
    };
    $('#codeModal').addEventListener('closed', shut);
    $('#codeUse').onclick = () => { const c = $('#codeInput').value.trim().toUpperCase(); if (c) done(c); else toast('Type your code, or tap “Leave it off”', true); };
    $('#codeNone').onclick = () => done('');
    openModal('#codeModal');
    $('#codeInput').focus();
  });
}

async function quickPrint(p) {
  try {
    if (!(await codeReady(p))) return;
    const { size, pages } = await projectPages(p);
    const out = await withSlips(pages, p.slipId, size);
    if (out) await sendPages(out, size, { title: p.name });
  } catch (e) { toast(e.message || String(e), true); }
}

function openProject(p) {
  if (p.type === 'design') openDesigner(p);
  else openJobFromProject(p);
}

function projectMenu(p) {
  $('#menuTitle').textContent = p.name;
  const items = [
    ['open', p.type === 'design' ? 'Edit design' : 'Open & adjust'],
    ['preview', 'Preview & print'],
    ...(p.id === settings.slipProjectId ? [['code', 'Change discount code']] : []),
    ['rename', 'Rename'],
    ['dup', 'Duplicate'],
    ['pin', p.pinned ? 'Unpin' : 'Pin to top'],
    ['del', 'Delete'],
  ];
  $('#menuItems').innerHTML = items.map(([k, t]) => `<button class="btn ${k === 'del' ? 'ghost' : ''}" data-k="${k}">${t}</button>`).join('');
  $('#menuItems').onclick = async (e) => {
    const k = e.target.closest('[data-k]')?.dataset.k;
    if (!k) return;
    closeModal('#menuModal');
    if (k === 'open') openProject(p);
    if (k === 'preview') { if (p.type === 'design') openJobFromDesign(p.design, p.name, p); else openJobFromProject(p); }
    if (k === 'code') await askCode(p);
    if (k === 'rename') { const n = prompt('Project name', p.name); if (n && n.trim()) { p.name = n.trim(); await projects.put(p); renderProjects(); } }
    if (k === 'dup') { const c = { ...p, id: uid(), name: `${p.name} copy`, pinned: false }; if (c.design) c.design = structuredClone(c.design); await projects.put(c); renderProjects(); }
    if (k === 'pin') { p.pinned = !p.pinned; await projects.put(p); renderProjects(); }
    if (k === 'del') { if (confirm(`Delete “${p.name}”? This can’t be undone.`)) { await projects.remove(p.id); await drafts.remove(p.id).catch(() => {}); renderDrafts(); if (settings.slipProjectId === p.id) { settings.slipProjectId = ''; persist(); } renderProjects(); } }
  };
  openModal('#menuModal');
}

async function noteSaved() {
  keepStorage();
  settings.savesSinceBackup = (settings.savesSinceBackup || 0) + 1;
  persist();
  if (settings.savesSinceBackup >= 5) $('#backupBanner').hidden = false;
}

// ---------- print job (preview) ----------
function defaultJobOpts() {
  return { sizeId: settings.sizeId, crop: 'auto', manual: null, areaIndex: 0, rotate: 'auto', fit: 'fit', marginMm: 2, look: 'sharp', level: 160, copies: 1, pages: 'all', slipId: '' };
}

// The files in the job, in order. Each keeps its own crop and turn, because an eBay page and a Vinted page need
// different ones; size, margin and look are shared, because only one sort of label is loaded.
const OWN = ['crop', 'manual', 'areaIndex', 'rotate'];
const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));
let opening = false;

async function makeEntry(file) {
  const src = await openSource(file);
  const own = pick(defaultJobOpts(), OWN);
  // A PDF already made at label size (like the 4 x 6 labels and packing slips from allsortsbyben.co.uk) prints each
  // page whole, with nothing cut away; only big pages (A4 and the like) are cropped to the label.
  const ps = src.pageSize;
  if (ps && Math.max(ps.w, ps.h) <= 7 * 72 && Math.min(ps.w, ps.h) <= 5 * 72) own.crop = 'none';
  return { id: uid(), name: (file.name || 'Label').replace(/\.[a-z0-9]+$/i, ''), file, src, own, preset: '' };
}
async function openEntries(files) {
  const out = [], bad = [];
  for (const f of files) {
    if (files.length > 1) $('#jobBusy').textContent = `Opening ${out.length + bad.length + 1} of ${files.length}…`;
    try { const e = await makeEntry(f); if (files.length > 1) e.src.free(); out.push(e); } catch (err) { bad.push([f.name || 'a file', err.message]); }
  }
  $('#jobBusy').textContent = 'Working…';
  if (bad.length) toast(out.length ? `Couldn’t open ${bad.map((b) => b[0]).join(', ')}. The other ${out.length} ${out.length === 1 ? 'is' : 'are'} ready.` : `Couldn’t open that file: ${bad[0][1]}`, true, 6000);
  return out;
}

async function openJobFromFiles(list) {
  const files = [...list].filter(Boolean);
  if (!files.length) return;
  const busy = $('#jobBusy');
  opening = true;
  try {
    go('job');
    busy.hidden = false;
    const entries = await openEntries(files);
    if (!entries.length) { back(); return; }
    job = { kind: 'crop', title: '', entries, page: 0, opts: defaultJobOpts(), cache: new Map(), areas: new Map(), project: null };
    nameJob();
    await setupJobUi();
  } catch (e) {
    toast(`Couldn’t open that: ${e.message}`, true, 5000);
    back();
  } finally { busy.hidden = true; opening = false; }
}
function nameJob() {
  if (!job.project) job.title = job.entries.length > 1 ? `${job.entries.length} files` : job.entries[0].name;
  $('#jobTitle').textContent = job.title;
}
// Which file a page number falls in.
function entryAt(i) {
  for (const e of job?.entries || []) { if (i < e.src.count) return { e, local: i }; i -= e.src.count; }
  return null;
}
const optsAt = (i) => ({ ...job.opts, ...entryAt(i)?.e.own });
function setOwn(o) { const at = entryAt(job.page); if (at) Object.assign(at.e.own, o); }

function renderFiles() {
  const many = (job.entries?.length || 0) > 1;
  $('#filesField').hidden = !job.entries || !!job.project;
  $('#ownHint').hidden = !many;
  const cur = entryAt(job.page)?.e;
  $('#filesList').hidden = !many;
  $('#filesList').innerHTML = many ? job.entries.map((e, i) => `<span class="${e === cur ? 'on' : ''}"><button data-go="${i}">${esc(e.name)}${e.src.count > 1 ? ` (${e.src.count})` : ''}</button><button data-drop="${i}" aria-label="Take out ${esc(e.name)}">✕</button></span>`).join('') : '';
}
$('#filesList').addEventListener('click', (ev) => {
  const g = ev.target.closest('[data-go]'), d = ev.target.closest('[data-drop]');
  if (g) { job.page = job.entries.slice(0, +g.dataset.go).reduce((n, e) => n + e.src.count, 0); showPage(); }
  if (d) { const [gone] = job.entries.splice(+d.dataset.drop, 1); gone.src.free(); nameJob(); showPage(); }
});
$('#addFiles').addEventListener('click', () => { addingTo = job; pickFiles(); });

async function openJobFromProject(p) {
  go('job');
  const busy = $('#jobBusy');
  busy.hidden = false;
  try {
    const opts = { ...defaultJobOpts(), ...p.opts, slipId: p.slipId || '' };
    let entries = null;
    if (p.source instanceof Blob) {
      const file = new File([p.source], p.sourceName || 'label', { type: p.source.type });
      entries = [{ id: uid(), name: p.name, file, src: await openSource(file), own: pick(opts, OWN), preset: '' }];
    }
    job = { kind: 'crop', title: p.name, entries, page: 0, opts, cache: new Map(), areas: new Map(), project: p, savedPages: entries ? null : p.pages };
    await setupJobUi();
  } catch (e) { toast(e.message, true); back(); } finally { busy.hidden = true; }
}

// Look at a recent print before printing it again, or print just one label of it. The labels are already made.
function openJobFromRecent(r) {
  go('job');
  job = { kind: 'crop', title: r.title, page: 0, opts: { ...defaultJobOpts(), sizeId: r.size.id }, cache: new Map(), areas: new Map(), project: null, fixedSize: r.size, savedPages: r.items.map((i) => i.mono), savedItems: r.items };
  setupJobUi();
}

function openJobFromDesign(design, title, project) {
  go('job');
  job = { kind: 'design', title: title || 'Label', design, page: 0, opts: { ...defaultJobOpts(), sizeId: design.sizeId, copies: project?.copies || 1, slipId: project?.slipId || '' }, cache: new Map(), project: project || null };
  setupJobUi();
}

async function fillSlipSelect(selected) {
  const list = (await projects.all()).filter((p) => p.type === 'design' && (!job?.project || p.id !== job.project.id));
  $('#jobSlip').innerHTML = '<option value="">None</option>' + list.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  $('#jobSlip').value = list.some((p) => p.id === selected) ? selected : '';
}

function jobPageCount() {
  if (!job) return 0;
  if (job.kind === 'design') return designRowCount(job.design, job.opts.copies);
  if (job.entries) return job.entries.reduce((n, e) => n + e.src.count, 0);
  return job.savedPages?.length || 1;
}

const jobSize = () => job.fixedSize || sizeById(job.kind === 'design' ? job.design.sizeId : job.opts.sizeId, settings.customSizes);

async function setupJobUi() {
  const o = job.opts;
  $('#jobTitle').textContent = job.title;
  fillSizeSelect($('#jobSize'), o.sizeId);
  const isCrop = job.kind === 'crop' && !!job.entries;
  for (const id of ['#presetField', '#cropField', '#rotField', '#fitField', '#marginField']) $(id).hidden = !isCrop;
  $('#jobSize').closest('.field').hidden = job.kind === 'design' || !!job.fixedSize;
  $('#lookSeg').closest('.field').hidden = job.kind === 'design' || !isCrop;
  $('#levelField').hidden = job.kind === 'design' || !isCrop || o.look === 'photo';
  setSeg($('#fitSeg'), o.fit); setSeg($('#lookSeg'), o.look);
  $('#jobMargin').value = o.marginMm; $('#marginOut').textContent = `${o.marginMm} mm`;
  $('#jobLevel').value = o.level; $('#levelOut').textContent = o.level;
  $('#jobCopies').value = o.copies;
  $('#jobPages').value = o.pages;
  // A recent print already has its slips in it.
  $('#jobSlip').closest('.field').hidden = !!job.fixedSize;
  await fillSlipSelect(o.slipId);
  await showPage();
}

// Everything on screen that follows the page being looked at.
function showPage() {
  updatePager();
  renderFiles();
  syncOwn();
  return renderJobPage();
}
function syncOwn() {
  const o = optsAt(job.page);
  setSeg($('#cropSeg'), o.crop); setSeg($('#rotSeg'), o.rotate);
  $('#nextArea').hidden = o.crop !== 'auto';
  $('#editCrop').hidden = o.crop === 'none';
  const place = entryAt(job.page)?.e.preset || '';
  setSeg($('#presetSeg'), place);
  $('#presetHint').textContent = place ? `These settings are remembered for ${PLACES[place]} when you print.` : 'Pick one to bring back the settings you last used for it.';
}

// ---------- remembered settings for each place ----------
const PLACES = { ebay: 'eBay', vinted: 'Vinted', royalmail: 'Royal Mail', evri: 'Evri' };
const SHARED = ['sizeId', 'fit', 'marginMm', 'look', 'level', 'slipId'];
$('#presetSeg').addEventListener('click', async (ev) => {
  const v = ev.target.closest('button')?.dataset.v;
  const at = entryAt(job.page);
  if (!v || !at) return;
  if (at.e.preset === v) { at.e.preset = ''; syncOwn(); return; }
  at.e.preset = v;
  const saved = settings.presets[v];
  if (saved) {
    Object.assign(at.e.own, pick({ ...pick(defaultJobOpts(), OWN), ...saved }, OWN));
    // With several files open the size, margin and slip belong to all of them, so one file's place doesn't change them.
    if (job.entries.length === 1) {
      for (const k of SHARED) if (k in saved) job.opts[k] = saved[k];
      if (!allSizes().some((s) => s.id === job.opts.sizeId)) job.opts.sizeId = settings.sizeId;
    }
  }
  await setupJobUi();
});
function rememberPlaces() {
  let any = false;
  for (const e of job.entries || []) {
    if (!e.preset) continue;
    settings.presets = { ...settings.presets, [e.preset]: { ...settings.presets[e.preset], ...structuredClone(e.own), ...(job.entries.length === 1 ? pick(job.opts, SHARED) : {}) } };
    any = true;
  }
  if (any) persist();
}

function updatePager() {
  const n = jobPageCount();
  $('#pager').hidden = n <= 1;
  $('#pagesField').hidden = n <= 1 || job.kind === 'design';
  job.page = Math.max(0, Math.min(job.page, n - 1));
  $('#pgText').textContent = `${job.page + 1} / ${n}`;
}
$('#pgPrev').addEventListener('click', () => { if (job.page > 0) { job.page--; showPage(); } });
$('#pgNext').addEventListener('click', () => { if (job.page < jobPageCount() - 1) { job.page++; showPage(); } });

function jobKey(o) {
  return JSON.stringify([o.sizeId, o.crop, o.manual, o.areaIndex, o.rotate, o.fit, o.marginMm, o.look, o.level]);
}

async function cropPageMono(i) {
  const { e: entry, local } = entryAt(i);
  const o = optsAt(i);
  const key = `${entry.id}|${local}|${jobKey(o)}`;
  if (job.cache.has(key)) return job.cache.get(key);
  // Page pictures are big: only the file being worked on keeps its own.
  for (const x of job.entries) if (x !== entry) x.src.free();
  const size = sizeById(o.sizeId, settings.customSizes);
  const dots = labelDots(size);
  const src = await entry.src.page(local);
  let crop = { x: 0, y: 0, w: src.width, h: src.height };
  if (o.crop === 'auto') {
    const aspect = dots.h / dots.w;
    const aKey = `${entry.id}|${local}|${aspect.toFixed(3)}`;
    if (!job.areas.has(aKey)) job.areas.set(aKey, findCropAreas(src, aspect));
    const areas = job.areas.get(aKey);
    crop = areas[o.areaIndex % areas.length];
  } else if (o.crop === 'manual' && o.manual) {
    crop = { x: o.manual.x * src.width, y: o.manual.y * src.height, w: o.manual.w * src.width, h: o.manual.h * src.height };
  }
  const place = { rotate: o.rotate, fit: o.fit, marginDots: mmToDots(o.marginMm) };
  const mono = toMono(composeLabel(src, crop, dots, place), o.look, o.level, true);
  if (job.cache.size > 12) job.cache.delete(job.cache.keys().next().value);
  job.cache.set(key, mono);
  return mono;
}

let renderSeq = 0;
async function renderJobPage() {
  const seq = ++renderSeq;
  const cv = $('#jobCanvas');
  let mono;
  try {
    if (job.kind === 'design') {
      const pages = await designPages(job.design, job.opts.copies, job.page, 1);
      mono = pages[0]?.mono;
    } else if (job.entries) mono = await cropPageMono(job.page);
    else mono = job.savedPages?.[job.page];
  } catch (e) { toast(e.message, true); return; }
  if (seq !== renderSeq || !mono) return;
  const pc = monoToCanvas(mono);
  cv.width = pc.width; cv.height = pc.height;
  cv.getContext('2d').drawImage(pc, 0, 0);
}

function jobChanged() { syncOwn(); renderJobPage(); }
$('#jobSize').addEventListener('change', (e) => { job.opts.sizeId = e.target.value; for (const x of job.entries || []) x.own.areaIndex = 0; jobChanged(); });
onSeg($('#cropSeg'), (v) => {
  if (v === 'manual' && !optsAt(job.page).manual) { openCropEditor(); return; }
  setOwn({ crop: v });
  jobChanged();
});
onSeg($('#rotSeg'), (v) => { setOwn({ rotate: v === 'auto' ? 'auto' : Number(v) }); jobChanged(); });
onSeg($('#fitSeg'), (v) => { job.opts.fit = v; jobChanged(); });
onSeg($('#lookSeg'), (v) => { job.opts.look = v; $('#levelField').hidden = v === 'photo'; jobChanged(); });
$('#jobMargin').addEventListener('input', (e) => { job.opts.marginMm = Number(e.target.value); $('#marginOut').textContent = `${job.opts.marginMm} mm`; jobChanged(); });
$('#jobLevel').addEventListener('input', (e) => { job.opts.level = Number(e.target.value); $('#levelOut').textContent = job.opts.level; jobChanged(); });
$('#nextArea').addEventListener('click', () => { setOwn({ areaIndex: optsAt(job.page).areaIndex + 1 }); jobChanged(); });
$('#editCrop').addEventListener('click', () => openCropEditor());
function setCopies(n) {
  job.opts.copies = Math.max(1, Math.min(999, Math.round(Number(n) || 1)));
  $('#jobCopies').value = job.opts.copies;
  if (job.kind === 'design') { updatePager(); renderJobPage(); }
}
$('#cMinus').addEventListener('click', () => setCopies(job.opts.copies - 1));
$('#cPlus').addEventListener('click', () => setCopies(job.opts.copies + 1));
$('#jobCopies').addEventListener('change', (e) => setCopies(e.target.value));
$('#jobPages').addEventListener('change', (e) => { job.opts.pages = e.target.value; });
$('#jobSlip').addEventListener('change', (e) => { job.opts.slipId = e.target.value; });

async function allJobPages() {
  const o = job.opts;
  if (job.kind === 'design') return designPages(job.design, o.copies);
  const n = jobPageCount();
  const idx = o.pages === 'current' ? [job.page] : [...Array(n).keys()];
  const out = [];
  const busy = $('#jobBusy');
  busy.hidden = false;
  try {
    for (const i of idx) {
      busy.textContent = n > 1 ? `Preparing label ${out.length + 1} of ${idx.length}…` : 'Preparing…';
      const mono = job.entries ? await cropPageMono(i) : job.savedPages[i];
      const was = job.savedItems?.[i]; // a recent print: its own copies, and the slip's own size
      out.push({ mono, copies: o.copies * (was?.copies || 1), ...(was?.size ? { size: was.size } : {}) });
    }
  } finally { busy.hidden = true; busy.textContent = 'Working…'; }
  return out;
}

$('#jobPrint').addEventListener('click', async () => {
  try {
    const size = jobSize();
    const out = await withSlips(await allJobPages(), job.opts.slipId, size);
    if (!out) return;
    rememberPlaces();
    await sendPages(out, size, { title: job.title, keep: !job.fixedSize });
  } catch (e) { toast(e.message || String(e), true); }
});

$('#jobSave').addEventListener('click', async () => {
  try {
    if (job.kind === 'design') {
      const p = job.project || { id: uid(), type: 'design', name: job.title, created: Date.now() };
      p.design = job.design; p.sizeId = job.design.sizeId; p.copies = job.opts.copies; p.slipId = job.opts.slipId;
      p.thumb = await thumbFromMono((await designPages(job.design, 1, 0, 1))[0].mono);
      await projects.put(p); job.project = p;
      if (job.fromEditor) await designSaved(p);
      toast('Saved'); noteSaved();
      return;
    }
    const name = prompt('Name this project', job.project?.name || job.title);
    if (!name) return;
    const pages = (await allJobPages()).map((p) => p.mono);
    const p = job.project || { id: uid(), type: 'crop', created: Date.now() };
    Object.assign(p, {
      name: name.trim(), sizeId: jobSize().id, opts: { ...job.opts, ...job.entries?.[0].own, pages: 'all' }, slipId: job.opts.slipId, pages,
      thumb: await thumbFromMono(pages[0]),
    });
    const only = job.entries?.length === 1 ? job.entries[0].file : null;
    if (only && only.size < 25e6) { p.source = only; p.sourceName = only.name || p.sourceName; }
    else if (job.entries) { delete p.source; delete p.sourceName; } // several files: the finished labels are what's kept
    await projects.put(p); job.project = p; job.title = p.name; $('#jobTitle').textContent = p.name;
    toast('Saved to your projects'); noteSaved();
  } catch (e) { toast(`Couldn’t save: ${e.message}`, true); }
});

// ---------- crop editor ----------
let cropState = null;
async function openCropEditor() {
  const at = entryAt(job.page);
  if (!at) return;
  const src = await at.e.src.page(at.local);
  const o = optsAt(job.page);
  const cv = $('#cropCanvas');
  const k = Math.min(1, 1000 / Math.max(src.width, src.height));
  cv.width = Math.round(src.width * k); cv.height = Math.round(src.height * k);
  let rect = o.manual;
  if (!rect) {
    // start from the auto-detected area
    const dots = labelDots(sizeById(job.opts.sizeId, settings.customSizes));
    const areas = findCropAreas(src, dots.h / dots.w);
    const a = areas[o.areaIndex % areas.length];
    rect = { x: a.x / src.width, y: a.y / src.height, w: a.w / src.width, h: a.h / src.height };
  }
  cropState = { src, rect: { ...rect }, drag: null };
  drawCrop();
  openModal('#cropModal');
}
function drawCrop() {
  const cv = $('#cropCanvas');
  const x = cv.getContext('2d');
  const { src, rect } = cropState;
  x.drawImage(src, 0, 0, cv.width, cv.height);
  const r = { x: rect.x * cv.width, y: rect.y * cv.height, w: rect.w * cv.width, h: rect.h * cv.height };
  x.fillStyle = 'rgba(0,0,0,.55)';
  x.fillRect(0, 0, cv.width, r.y); x.fillRect(0, r.y + r.h, cv.width, cv.height - r.y - r.h);
  x.fillRect(0, r.y, r.x, r.h); x.fillRect(r.x + r.w, r.y, cv.width - r.x - r.w, r.h);
  x.strokeStyle = '#ff2bd6'; x.lineWidth = 3; x.strokeRect(r.x, r.y, r.w, r.h);
  const hs = Math.max(10, cv.width * 0.025);
  x.fillStyle = '#22d3ee';
  for (const [hx, hy] of [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]]) x.fillRect(hx - hs / 2, hy - hs / 2, hs, hs);
}
function cropPt(e) {
  const cv = $('#cropCanvas'); const b = cv.getBoundingClientRect();
  return { x: (e.clientX - b.left) / b.width, y: (e.clientY - b.top) / b.height };
}
$('#cropCanvas').addEventListener('pointerdown', (e) => {
  const p = cropPt(e); const r = cropState.rect; const tol = 0.05;
  const corners = { nw: [r.x, r.y], ne: [r.x + r.w, r.y], sw: [r.x, r.y + r.h], se: [r.x + r.w, r.y + r.h] };
  let mode = null;
  for (const [k, [cx, cy]] of Object.entries(corners)) if (Math.abs(p.x - cx) < tol && Math.abs(p.y - cy) < tol) mode = k;
  if (!mode && p.x > r.x && p.x < r.x + r.w && p.y > r.y && p.y < r.y + r.h) mode = 'move';
  if (!mode) { cropState.rect = { x: p.x, y: p.y, w: 0.01, h: 0.01 }; mode = 'se'; }
  cropState.drag = { mode, p, r: { ...cropState.rect } };
  e.target.setPointerCapture(e.pointerId);
});
$('#cropCanvas').addEventListener('pointermove', (e) => {
  const d = cropState?.drag; if (!d) return;
  const p = cropPt(e); const dx = p.x - d.p.x, dy = p.y - d.p.y; const o = d.r;
  let { x, y, w, h } = o;
  const cl = (v) => Math.max(0, Math.min(1, v));
  if (d.mode === 'move') { x = cl(Math.min(1 - w, o.x + dx)); y = cl(Math.min(1 - h, o.y + dy)); }
  else {
    let x1 = o.x, y1 = o.y, x2 = o.x + o.w, y2 = o.y + o.h;
    if (d.mode.includes('w')) x1 = cl(o.x + dx); else x2 = cl(o.x + o.w + dx);
    if (d.mode.includes('n')) y1 = cl(o.y + dy); else y2 = cl(o.y + o.h + dy);
    x = Math.min(x1, x2); y = Math.min(y1, y2); w = Math.max(0.02, Math.abs(x2 - x1)); h = Math.max(0.02, Math.abs(y2 - y1));
  }
  cropState.rect = { x, y, w, h };
  drawCrop();
});
$('#cropCanvas').addEventListener('pointerup', () => { if (cropState) cropState.drag = null; });
$('#cropReset').addEventListener('click', () => { cropState.rect = { x: 0, y: 0, w: 1, h: 1 }; drawCrop(); });
$('#cropDone').addEventListener('click', () => {
  setOwn({ manual: { ...cropState.rect }, crop: 'manual' });
  closeModal('#cropModal');
  jobChanged();
});

// ---------- designs: pages ----------
function usesSerial(design) {
  return design.elements.some((el) => /\{\{\s*n\s*\}\}/i.test(`${el.text || ''}${el.value || ''}`));
}
function designRowCount(design, copies) {
  const rows = design.data?.rows || [];
  if (rows.length) return rows.length;
  return usesSerial(design) ? Math.max(1, copies) : 1;
}
// Returns pages for a design. With data rows: one page per row (each printed `copies` times).
// With a {{n}} serial and no rows: `copies` pages numbered from serialStart.
async function designPages(design, copies = 1, from = 0, count = Infinity) {
  design = countedQrs(withoutPlaceholder(design));
  const rows = design.data?.rows || [];
  const start = Number(design.data?.serialStart) || 1;
  const out = [];
  if (rows.length) {
    for (let i = from; i < Math.min(rows.length, from + count); i++) {
      out.push({ mono: toMono(await renderDesign(design, { row: rows[i], n: start + i }), 'sharp', 160), copies });
    }
  } else if (usesSerial(design)) {
    for (let i = from; i < Math.min(copies, from + count); i++) out.push({ mono: toMono(await renderDesign(design, { n: start + i }), 'sharp', 160), copies: 1 });
  } else {
    out.push({ mono: toMono(await renderDesign(design, { n: start }), 'sharp', 160), copies });
  }
  return out;
}

// ---------- designer ----------
function blankDesign(sizeId) {
  const size = sizeById(sizeId, settings.customSizes);
  const d = labelDots(size);
  return { sizeId: size.id, w: d.w, h: d.h, elements: [], data: null };
}

async function openDesigner(project, draft = null) {
  // Changes left unsaved last time come back with the label.
  if (!draft && project) draft = await drafts.get(project.id).catch(() => null);
  go('design');
  editing = project
    ? { id: project.id, name: project.name, design: structuredClone(project.design), project }
    : { id: null, name: 'New label', design: blankDesign(settings.sizeId), project: null };
  editing.key = draft?.id || project?.id || `new-${uid()}`;
  editing.clean = editing.kept = snapshot();
  if (draft) {
    editing.design = structuredClone(draft.design); editing.name = draft.name;
    editing.kept = snapshot();
    if (project) toast('Brought back your unsaved changes');
  }
  if (!editor) editor = new Editor($('#dCanvas'), (why) => { if (why === 'select') renderProps(); if (why === 'draw') draftSoon(); });
  $('#dName').value = editing.name;
  fillSizeSelect($('#dSize'), editing.design.sizeId);
  editor.load(editing.design);
  renderProps();
}

// ---------- unsaved designs ----------
// What's on the designer is kept as you go, so Back, an update or Chrome closing can't lose it. It stays apart from the
// saved project until Save is pressed.
let draftTimer = 0;
const snapshot = () => JSON.stringify([editing.name, editing.design]);
function draftSoon() { clearTimeout(draftTimer); draftTimer = setTimeout(saveDraft, 600); }
async function saveDraft() {
  clearTimeout(draftTimer);
  const ed = editing;
  if (!ed) return;
  const now = snapshot();
  if (now === ed.kept) return;
  ed.kept = now;
  try {
    if (now === ed.clean) await drafts.remove(ed.key);
    else await drafts.put({ id: ed.key, projectId: ed.project?.id || '', name: ed.name, design: structuredClone(ed.design), at: Date.now() });
  } catch (e) { ed.kept = ''; console.warn('draft not kept', e); }
  if (!$('#view-home').hidden) renderDrafts();
}
async function designSaved(p) {
  if (!editing) return;
  clearTimeout(draftTimer);
  await drafts.remove(editing.key).catch(() => {});
  editing.project = p; editing.id = p.id; editing.key = p.id;
  editing.clean = editing.kept = snapshot();
}
async function renderDrafts() {
  const list = await drafts.all().catch(() => []);
  $('#draftBox').innerHTML = list.map((d) => `<div class="install-banner" data-id="${esc(d.id)}"><span>Not saved yet: <b>${esc(d.name || 'New label')}</b></span><span class="row-btns"><button class="btn small primary" data-carry>Carry on</button><button class="btn small ghost" data-bin>Throw away</button></span></div>`).join('');
}
$('#draftBox').addEventListener('click', async (e) => {
  const d = await drafts.get(e.target.closest('[data-id]')?.dataset.id || '').catch(() => null);
  if (!d) return;
  if (e.target.closest('[data-carry]')) openDesigner((d.projectId && await projects.get(d.projectId)) || null, d);
  if (e.target.closest('[data-bin]') && await choose('Throw this away?', d.projectId ? `Your unsaved changes to “${d.name}” will go. The saved label stays as it was.` : `“${d.name}” hasn’t been saved, so it will be gone for good.`, [['yes', 'Throw away'], ['', 'Keep it']])) {
    if (editing?.key === d.id) { clearTimeout(draftTimer); editing = null; }
    await drafts.remove(d.id);
    renderDrafts();
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return saveDraft();
  reloadIfIdle();
  // Back on screen: a printer that dropped while the app was away is tried quietly, else watched for.
  if (!printing) printer.wake().catch(() => {});
});
window.addEventListener('pagehide', saveDraft);

$('#dName').addEventListener('input', (e) => { if (editing) { editing.name = e.target.value; draftSoon(); } });
$('#dSize').addEventListener('change', (e) => {
  const size = sizeById(e.target.value, settings.customSizes);
  Object.assign(editing.design, resizeDesign(editing.design, labelDots(size), size.id));
  editor.select(editor.selected);
});

$('#dTools').addEventListener('click', (e) => {
  const b = e.target.closest('[data-add]');
  if (!b) return;
  const t = b.dataset.add;
  if (t === 'image') { $('#dImageInput').click(); return; }
  let el;
  if (t === 'logo') { el = newElement('image', editing.design); el.src = 'img/asbb-logo-mono.png'; el.dither = false; el.h = Math.round(el.w * 0.4); }
  else el = newElement(t, editing.design);
  placeFree(el);
  editing.design.elements.push(el);
  editor.select(el.id);
});
// Put a new item in the first free space below what's already on the label, so nothing gets hidden.
function placeFree(el) {
  const d = editing.design;
  if (!d.elements.length) { el.y = Math.round(d.h * 0.05); return; }
  const gap = Math.round(d.h * 0.02);
  const bottom = Math.max(...d.elements.map((e) => e.y + e.h));
  if (bottom + gap + el.h <= d.h * 0.97) el.y = Math.round(bottom + gap);
  else { el.x = Math.round(el.x + d.w * 0.04); el.y = Math.round(Math.min(d.h - el.h, el.y + d.h * 0.04)); }
}
$('#dImageInput').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  const url = await shrinkImage(f, 1400);
  const el = newElement('image', editing.design);
  el.src = url;
  placeFree(el);
  editing.design.elements.push(el);
  editor.select(el.id);
});
async function shrinkImage(file, max) {
  const { loadImage } = await import('./image.js');
  const img = await loadImage(file);
  const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
  const c = makeCanvas(img.naturalWidth * k, img.naturalHeight * k);
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  x.drawImage(img, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.9);
}

$('#dData').addEventListener('click', () => { editor.select(null); renderDataPanel(); });
$('#dCsvInput').addEventListener('change', async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  const parsed = parseCsv(await f.text());
  if (!parsed.rows.length) { toast('No rows found in that file', true); return; }
  editing.design.data = { ...(editing.design.data || {}), columns: parsed.columns, rows: parsed.rows, serialStart: editing.design.data?.serialStart || 1, fileName: f.name };
  renderDataPanel();
  editor.draw();
  toast(`${parsed.rows.length} rows loaded`);
});

function renderDataPanel() {
  const d = editing.design.data || {};
  const cols = d.columns || [];
  $('#dProps').innerHTML = `
    <h3 style="margin:0;font-size:15px">Print from a spreadsheet</h3>
    <p class="hint">Load a CSV file (save your Excel or Google sheet as CSV). Put column names in curly brackets in any text, QR or barcode, like <b>{{Name}}</b>, and you'll get one label per row. Use <b>{{n}}</b> for a number that goes up on every label.</p>
    <div class="row-btns"><button class="btn small" id="csvLoad">${cols.length ? 'Load a different file' : 'Load CSV file'}</button>${cols.length ? '<button class="btn ghost small" id="csvClear">Remove data</button>' : ''}</div>
    ${cols.length ? `<p class="hint"><b>${esc(d.fileName || 'Data')}</b>: ${d.rows.length} rows. Columns: ${cols.map((c) => `<code>{{${esc(c)}}}</code>`).join(' ')}</p>` : ''}
    <label class="field"><span>Numbering starts at</span><input type="number" id="serialStart" value="${Number(d.serialStart) || 1}" min="0"></label>`;
  $('#csvLoad').onclick = () => $('#dCsvInput').click();
  if ($('#csvClear')) $('#csvClear').onclick = () => { editing.design.data = { serialStart: d.serialStart || 1 }; renderDataPanel(); editor.draw(); };
  $('#serialStart').onchange = (e) => { editing.design.data = { ...(editing.design.data || {}), serialStart: Number(e.target.value) || 1 }; editor.draw(); };
}

function renderProps() {
  const el = editor.sel();
  const P = $('#dProps');
  if (!el) { P.innerHTML = '<p class="hint">Tap something on the label to edit it, drag to move, and drag the pink dot to resize. Add things with the buttons above.</p>'; return; }
  const fontOpts = FONTS.map((f) => `<option value="${f.id}" ${el.font === f.id ? 'selected' : ''}>${f.name}</option>`).join('');
  let html = '';
  if (el.type === 'text') {
    html = `
      <label class="field"><span>Text</span><textarea data-p="text">${esc(el.text)}</textarea></label>
      <div class="field two">
        <label><span>Font</span><select data-p="font">${fontOpts}</select></label>
        <label><span>Size</span><input type="number" data-p="size" data-num value="${el.size}" min="6" max="600"></label>
      </div>
      <div class="field"><span>Align</span><div class="seg" data-seg="align"><button data-v="left">Left</button><button data-v="center">Centre</button><button data-v="right">Right</button></div></div>
      <div class="prop-row">
        <label class="check"><input type="checkbox" data-p="bold" ${el.bold ? 'checked' : ''}> Bold</label>
        <label class="check"><input type="checkbox" data-p="italic" ${el.italic ? 'checked' : ''}> Italic</label>
        <label class="check"><input type="checkbox" data-p="fit" ${el.fit ? 'checked' : ''}> Shrink to fit</label>
        <label class="check"><input type="checkbox" data-p="invert" ${el.invert ? 'checked' : ''}> White on black</label>
      </div>`;
  } else if (el.type === 'qr') {
    html = `<label class="field"><span>QR code link or text</span><input type="text" data-p="value" value="${esc(el.value)}"></label>`;
  } else if (el.type === 'barcode') {
    html = `
      <label class="field"><span>Barcode number</span><input type="text" data-p="value" value="${esc(el.value)}"></label>
      <div class="field two">
        <label><span>Type</span><select data-p="format">${['CODE128', 'EAN13', 'UPC', 'EAN8', 'CODE39', 'ITF14'].map((f) => `<option ${el.format === f ? 'selected' : ''}>${f}</option>`).join('')}</select></label>
        <label class="check" style="align-self:end"><input type="checkbox" data-p="showText" ${el.showText ? 'checked' : ''}> Show number</label>
      </div>`;
  } else if (el.type === 'image') {
    html = `
      <div class="row-btns"><button class="btn small" id="replaceImg">Replace picture</button></div>
      <label class="check"><input type="checkbox" data-p="dither" ${el.dither ? 'checked' : ''}> Photo shading (for photos, off for logos)</label>`;
  } else if (el.type === 'rect') {
    html = `
      <label class="check"><input type="checkbox" data-p="fill" ${el.fill ? 'checked' : ''}> Filled solid black</label>
      <label class="field"><span>Line thickness</span><input type="range" data-p="thick" data-num min="2" max="30" value="${el.thick}"></label>`;
  } else if (el.type === 'line') {
    html = `<label class="field"><span>Thickness</span><input type="range" data-p="thick" data-num min="2" max="30" value="${el.thick}"></label>
      <div class="row-btns"><button class="btn small ghost" id="lineTurn">Make ${el.w >= el.h ? 'vertical' : 'horizontal'}</button></div>`;
  }
  html += `
    <div class="row-btns">
      <button class="btn small ghost" data-act="rotate">Rotate 90°</button>
      <button class="btn small ghost" data-act="center">Centre</button>
      <button class="btn small ghost" data-act="up">Bring forward</button>
      <button class="btn small ghost" data-act="dup">Duplicate</button>
      <button class="btn small ghost" data-act="del">Delete</button>
    </div>`;
  P.innerHTML = html;
  const segAlign = P.querySelector('[data-seg="align"]');
  if (segAlign) { setSeg(segAlign, el.align); onSeg(segAlign, (v) => { el.align = v; editor.draw(); }); }
  for (const inp of P.querySelectorAll('[data-p]')) {
    const ev = inp.type === 'checkbox' || inp.tagName === 'SELECT' ? 'change' : 'input';
    inp.addEventListener(ev, () => {
      const k = inp.dataset.p;
      el[k] = inp.type === 'checkbox' ? inp.checked : inp.hasAttribute('data-num') ? Number(inp.value) : inp.value;
      editor.draw();
    });
  }
  if ($('#replaceImg')) $('#replaceImg').onclick = () => {
    const input = $('#dImageInput');
    const handler = async (e) => {
      input.removeEventListener('change', handler, true);
      const f = e.target.files[0];
      if (!f) return;
      e.stopImmediatePropagation();
      el.src = await shrinkImage(f, 1400); e.target.value = ''; editor.draw();
    };
    input.addEventListener('change', handler, true);
    input.click();
  };
  if ($('#lineTurn')) $('#lineTurn').onclick = () => {
    const t = el.thick || 6;
    if (el.w >= el.h) { el.h = el.w; el.w = t; } else { el.w = el.h; el.h = t; }
    editor.draw(); renderProps();
  };
  P.querySelectorAll('[data-act]').forEach((b) => b.addEventListener('click', () => {
    const els = editing.design.elements;
    const i = els.indexOf(el);
    const a = b.dataset.act;
    if (a === 'rotate') {
      el.rot = ((el.rot || 0) + 90) % 360;
      const cx = el.x + el.w / 2, cy = el.y + el.h / 2;
      [el.w, el.h] = [el.h, el.w];
      el.x = Math.round(cx - el.w / 2); el.y = Math.round(cy - el.h / 2);
    }
    if (a === 'center') { el.x = Math.round((editing.design.w - el.w) / 2); }
    if (a === 'up' && i < els.length - 1) { els.splice(i, 1); els.splice(i + 1, 0, el); }
    if (a === 'dup') { const c = { ...structuredClone(el), id: elId(), x: el.x + 20, y: el.y + 20 }; els.push(c); editor.select(c.id); return; }
    if (a === 'del') { els.splice(i, 1); editor.select(null); return; }
    editor.draw();
  }));
}

async function saveDesign() {
  const p = editing.project || { id: uid(), type: 'design', created: Date.now(), copies: 1 };
  p.name = (editing.name || 'Label').trim() || 'Label';
  p.design = structuredClone(editing.design);
  p.sizeId = p.design.sizeId;
  p.thumb = await thumbFromMono((await designPages(p.design, 1, 0, 1))[0].mono);
  await projects.put(p);
  await designSaved(p);
  return p;
}
$('#dSave').addEventListener('click', async () => {
  try { await saveDesign(); toast('Saved to your projects'); noteSaved(); } catch (e) { toast(`Couldn’t save: ${e.message}`, true); }
});
$('#dPrint').addEventListener('click', () => {
  editor.select(null);
  saveDraft();
  openJobFromDesign(structuredClone(editing.design), editing.name, editing.project);
  job.fromEditor = true;
});

// ---------- home actions ----------
let picking = false; // the phone's file picker is open, so don't reload underneath it
let addingTo = null; // a job that's getting more files
function pickFiles() { picking = true; $('#fileInput').click(); }
$('#actLabel').addEventListener('click', () => { addingTo = null; pickFiles(); });
$('#fileInput').addEventListener('cancel', () => { picking = false; });
$('#fileInput').addEventListener('change', async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  picking = false;
  if (!files.length) return;
  if (!addingTo || addingTo !== job) { openJobFromFiles(files); return; }
  const busy = $('#jobBusy');
  busy.hidden = false;
  try {
    const more = await openEntries(files);
    const at = jobPageCount();
    job.entries.push(...more);
    if (more.length) job.page = at;
    nameJob();
    await showPage();
  } finally { busy.hidden = true; }
});
$('#actDesign').addEventListener('click', () => openDesigner(null));
$('#actSlip').addEventListener('click', async () => {
  const p = await ensureSlipProject();
  if (!(await codeReady(p))) return;
  openJobFromDesign(structuredClone(p.design), p.name, p);
});

async function ensureSlipProject() {
  let p = settings.slipProjectId ? await projects.get(settings.slipProjectId) : null;
  if (p) return p;
  const size = sizeById('4x6');
  const design = { ...packingSlipDesign(labelDots(size), size.id), askCode: true };
  p = { id: uid(), type: 'design', name: 'Packing slip', pinned: true, design, sizeId: size.id, copies: 1, created: Date.now() };
  p.thumb = await thumbFromMono((await designPages(design, 1, 0, 1))[0].mono);
  await projects.put(p);
  settings.slipProjectId = p.id; persist();
  return p;
}

// The Google review card, made once and pinned so it prints in one tap. If it's deleted it stays deleted.
async function ensureReviewProject() {
  if (settings.reviewCardMade) return;
  const size = sizeById('4x6');
  const design = googleReviewDesign(labelDots(size), size.id);
  const p = { id: uid(), type: 'design', name: 'Google review card', pinned: true, design, sizeId: size.id, copies: 1, created: Date.now() };
  p.thumb = await thumbFromMono((await designPages(design, 1, 0, 1))[0].mono);
  await projects.put(p);
  settings.reviewCardMade = true; settings.reviewProjectId = p.id; persist();
}

// drag & drop on desktop
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => {
  e.preventDefault();
  openJobFromFiles([...(e.dataTransfer?.files || [])].filter((f) => /pdf|image/.test(f.type)));
});

// ---------- files from the shop ----------
// Only these sites can hand ASBB Print a file by link (anything else could be anyone's file).
const LINK_HOSTS = ['allsortsbyben.co.uk', 'www.allsortsbyben.co.uk'];
async function openFromLink(raw) {
  let url;
  try { url = new URL(raw); } catch { toast('That link isn’t a labels file', true); return; }
  if (url.protocol !== 'https:' || !LINK_HOSTS.includes(url.hostname)) { toast('Only labels from allsortsbyben.co.uk can be opened by link', true, 5000); return; }
  try {
    toast('Getting the labels…');
    const res = await fetch(url.href, { mode: 'cors', credentials: 'omit', cache: 'no-store' });
    if (!res.ok) {
      const msg = await res.json().then((d) => d.error).catch(() => '');
      throw new Error(msg || `the shop said ${res.status}`);
    }
    const blob = await res.blob();
    const name = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') || '')?.[1] || 'labels.pdf';
    await openJobFromFiles([new File([blob], name, { type: blob.type || 'application/pdf' })]);
  } catch (e) {
    toast(`Couldn’t open the labels: ${e.message}`, true, 6000);
  }
}

// ---------- updates ----------
// A new version waits until nothing is open: back on the home screen, not printing, no question up, no file being picked.
let updateReady = false;
let started = false;
function reloadIfIdle() {
  if (!updateReady || !started || printing || run || opening || picking || document.hidden) return;
  if ($('#view-home').hidden || $$('.modal').some((m) => !m.hidden)) return;
  updateReady = false;
  location.reload();
}
for (const m of $$('.modal')) m.addEventListener('closed', () => setTimeout(reloadIfIdle, 300));

async function showStorage() {
  const ok = await navigator.storage?.persisted?.().catch(() => null);
  $('#storeState').textContent = ok ? 'Chrome has agreed to keep your saved labels, even if the phone runs short of space.' : 'Chrome could clear saved labels if the phone runs very short of space. Installing the app to your home screen helps, and so does a backup.';
}

// ---------- start ----------
async function start() {
  $('#appVersion').textContent = VERSION;
  history.replaceState({ view: 'home' }, '');
  if (!support.serial && !support.ble && !support.usb) {
    const n = $('#notice');
    n.hidden = false;
    n.textContent = 'This browser can’t talk to printers. Open ASBB Print in Chrome on Android (or Chrome/Edge on a computer) to print. You can still design and save labels here.';
  }
  if (settings.savesSinceBackup >= 5) $('#backupBanner').hidden = false;
  try { await ensureSlipProject(); } catch (e) { console.warn(e); }
  try { await ensureReviewProject(); } catch (e) { console.warn(e); }
  renderProjects();
  renderDrafts();
  renderRecent();
  keepStorage();
  updatePrinterUi();
  printer.restore(settings.transport).then((t) => { if (!t) printer.watch().catch(() => {}); }).catch(() => {});
  setInterval(() => { if (!printer.connected) updatePrinterUi(); }, 60000); // keeps "last used … ago" right

  // files shared to the app from other apps (Android share menu)
  if (new URLSearchParams(location.search).has('share')) {
    history.replaceState({ view: 'home' }, '', location.pathname);
    try {
      const cache = await caches.open('asbb-share');
      const files = [];
      for (const key of await cache.keys()) {
        const res = await cache.match(key);
        await cache.delete(key);
        const blob = await res.blob();
        files.push(new File([blob], decodeURIComponent(res.headers.get('x-file-name') || 'shared'), { type: blob.type }));
      }
      await openJobFromFiles(files);
    } catch (e) { toast('Couldn’t open the shared file', true); }
  }
  // A labels file from allsortsbyben.co.uk (the "Open in ASBB Print" buttons in its Telegram bot and admin page)
  const openUrl = new URLSearchParams(location.search).get('open');
  if (openUrl) {
    history.replaceState({ view: 'home' }, '', location.pathname);
    await openFromLink(openUrl);
  }
  // launch shortcuts
  const act = new URLSearchParams(location.search).get('action');
  if (act === 'slip') $('#actSlip').click();
  if (act === 'design') openDesigner(null);
  if (act === 'review') { const p = settings.reviewProjectId && await projects.get(settings.reviewProjectId); if (p) openJobFromDesign(structuredClone(p.design), p.name, p); }
  if (act === 'label') setTimeout(() => toast('Tap “Shipping label” to pick your file'), 300);

  started = true;
  if ('serviceWorker' in navigator) {
    // When an update lands, use it as soon as nothing is open (reloadIfIdle).
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (hadController) { updateReady = true; reloadIfIdle(); }
    });
    navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((r) => r.update()).catch(() => {});
  }
}
start();

// Tells the shop the app was opened, so it can count how many times a day. Nothing goes with it: no cookie, no name, no
// labels, and the shop keeps only the day's number. Not sent offline, on a reload, or when the browser asks not to be
// tracked. It waits for nothing and says nothing if it fails.
function countOpening() {
  try {
    if (location.origin !== 'https://allsortsbyben.github.io' || !navigator.onLine || navigator.webdriver) return;
    if (navigator.doNotTrack === '1' || window.doNotTrack === '1' || navigator.globalPrivacyControl) return;
    if (performance.getEntriesByType('navigation')[0]?.type === 'reload') return;
    fetch('https://allsortsbyben.co.uk/api/print-visit', { method: 'POST', mode: 'no-cors', credentials: 'omit', referrerPolicy: 'origin', cache: 'no-store', keepalive: true }).catch(() => {});
  } catch { /* never in the way */ }
}
setTimeout(countOpening, 3000);

// exported for checks
window.__asbb = { buildTspl, packBits, findCropAreas, printer, settings: () => settings, job: () => job, projects, recent, drafts, openSource, composeLabel, toMono, update() { updateReady = true; reloadIfIdle(); } };

// ---------- Bluetooth log (Settings) ----------
function showBtLog() {
  const box = document.querySelector('#btLog');
  if (box) box.textContent = btLog.length ? btLog.join('\n') : 'Nothing yet. Connect the printer and press Test print.';
}
window.addEventListener('asbb-btlog', showBtLog);
showBtLog();
document.querySelector('#btLogCopy')?.addEventListener('click', async () => {
  const text = `ASBB Print ${VERSION}\n${navigator.userAgent}\n${btLog.join('\n')}`;
  const btn = document.querySelector('#btLogCopy');
  try {
    await navigator.clipboard.writeText(text);
    btn.textContent = 'Copied ✓';
  } catch {
    const r = document.createRange();
    r.selectNodeContents(document.querySelector('#btLog'));
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    btn.textContent = 'Selected: press Copy';
  }
  setTimeout(() => (btn.textContent = 'Copy log'), 2500);
});
