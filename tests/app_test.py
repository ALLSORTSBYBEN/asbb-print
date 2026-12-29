"""The whole app in a real browser against a pretend Bluetooth printer. python tests/app_test.py [shots folder]
The pretend printer speaks the PM-241's credit flow control, keeps every byte, can drop the link and can answer ESC ! ?."""
import functools, http.server, io, json, re, sys, tempfile, threading, time
from pathlib import Path
from playwright.sync_api import sync_playwright
from reportlab.graphics.barcode import code128
from reportlab.pdfgen import canvas

ROOT = Path(__file__).resolve().parent.parent
SHOTS = Path(sys.argv[1]) if len(sys.argv) > 1 else None
TMP = Path(tempfile.mkdtemp())
VERSION = re.search(r"const VERSION = '([^']+)'", (ROOT / 'js/app.js').read_text(encoding='utf8'))[1]
passed, failed = 0, []


def check(name, ok, info=''):
    global passed
    if ok: passed += 1
    else: failed.append(f'{name} {info}')
    print('  ok  ' if ok else ' FAIL ', name, '' if ok else info, flush=True)


class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass


def pdf(name, size, text, pages=1, at=None):
    p = TMP / name
    c = canvas.Canvas(str(p), pagesize=size)
    for n in range(pages):
        x, y = at or (10, 10)
        w, h = (268, 400)
        c.setLineWidth(2); c.rect(x, y, w, h)
        c.setFont('Helvetica-Bold', 22); c.drawString(x + 14, y + h - 40, f'{text} {n + 1}')
        code128.Code128(f'TRK{n}12345678', barWidth=1.4, barHeight=70).drawOn(c, x - 2, y + 120)
        c.showPage()
    c.save()
    return str(p)


PRINTER = r"""
(() => {
  const P = window.__fake = { bytes: [], links: 0, dropAt: null, deadFor: 0, status: 0, answers: true, slow: 0 };
  const listeners = new Set();
  const say = (arr) => setTimeout(() => { for (const f of listeners) f({ target: { value: new DataView(new Uint8Array(arr).buffer) } }); }, 0);
  const svc = { uuid: '0000ff00-0000-1000-8000-00805f9b34fb' };
  const gone = () => { const e = new Error('GATT Server is disconnected.'); e.name = 'NetworkError'; return e; };
  const out = { uuid: '0000ff02-0000-1000-8000-00805f9b34fb', service: svc, properties: { write: true, writeWithoutResponse: true },
    async writeValueWithoutResponse(v) {
      if (!dev.gatt.connected) throw gone();
      if (P.dropAt !== null && P.bytes.length + v.length > P.dropAt) { P.dropAt = null; dev.gatt.connected = false; throw gone(); }
      for (const b of v) P.bytes.push(b);
      if (P.slow) await new Promise((r) => setTimeout(r, P.slow));
      if (v.length === 3 && v[0] === 0x1b) { P.bytes.length -= 3; P.asked = (P.asked || 0) + 1; if (P.answers) say([P.status]); }
      say([1, 1]);
    },
    async writeValueWithResponse(v) { return this.writeValueWithoutResponse(v); } };
  const back = { uuid: '0000ff03-0000-1000-8000-00805f9b34fb', service: svc, properties: { notify: true },
    addEventListener: (n, f) => listeners.add(f), async startNotifications() { say([2, 0, 1]); say([1, 8]); } };
  svc.getCharacteristics = async () => [out, back];
  const dev = { id: 'x', name: 'PM2410BT-TEST', addEventListener() {}, gatt: { connected: false,
    async connect() { if (P.deadFor > 0) { P.deadFor--; throw gone(); } this.connected = true; P.links++; listeners.clear(); delete back.listening; return { getPrimaryServices: async () => [svc] }; },
    disconnect() { this.connected = false; } } };
  Object.defineProperty(navigator, 'bluetooth', { value: { requestDevice: async (o) => { P.picks = (P.picks || 0) + 1; P.lastPick = o; if (P.cancel) { const e = new Error('User cancelled the requestDevice() chooser.'); e.name = 'NotFoundError'; throw e; } return dev; }, getDevices: async () => (P.noList ? [] : [dev]) }, configurable: true });
})();
"""


def jobs(raw):
    """Split a TSPL stream into [(size, copies, bitmap)] the way the printer reads it."""
    raw, i, out, size, bmp = bytes(raw), 0, [], None, None
    while i < len(raw):
        m = re.compile(rb'BITMAP 0,0,(\d+),(\d+),0,').match(raw, i)
        if m:
            n = int(m[1]) * int(m[2]); bmp = (int(m[1]), int(m[2]), raw[m.end():m.end() + n]); i = m.end() + n; continue
        j = raw.find(b'\n', i); j = len(raw) if j < 0 else j
        line = raw[i:j].strip().decode('latin1'); i = j + 1
        if line.startswith('SIZE'): size = line[5:]
        if line.startswith('PRINT'): out.append((size, int(line.split(',')[1]), bmp))
    return out


def main():
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), functools.partial(Quiet, directory=str(ROOT)))
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    url = f'http://127.0.0.1:{srv.server_port}/'
    a4 = pdf('ebay-a4.pdf', (595, 842), 'EBAY', at=(20, 420))
    small = pdf('vinted-4x6.pdf', (288, 432), 'VINTED', pages=3)
    evri = pdf('evri-a4.pdf', (595, 842), 'EVRI', at=(300, 30))
    bad = TMP / 'broken.pdf'; bad.write_bytes(b'not a pdf')
    errors = []
    with sync_playwright() as pw:
        br = pw.chromium.launch()

        def context(w=390, h=844, sw='block'):
            c = br.new_context(viewport={'width': w, 'height': h}, service_workers=sw, has_touch=True)
            c.route(re.compile('fonts\\.g'), lambda r: r.abort())
            c.add_init_script(PRINTER)
            return c

        def opened(c, path=''):
            p = c.new_page()
            p.on('pageerror', lambda e: errors.append(str(e)))
            p.goto(url + path); p.wait_for_selector('.tile'); p.wait_for_timeout(300)
            return p

        ctx = context(); p = opened(ctx)
        E = p.evaluate
        shot = lambda n: SHOTS and p.screenshot(path=str(SHOTS / f'{n}.png'))
        sent = lambda: jobs(E('Array.from(window.__fake.bytes)'))
        clear = lambda: E('window.__fake.bytes.length = 0')
        home = lambda: (p.click('#homeBtn'), p.wait_for_timeout(150))
        def done(ms=20000):
            p.wait_for_function("/^Sent to printer/.test(document.querySelector('#toast').textContent) && !document.querySelector('#printerChip').classList.contains('busy')", timeout=ms)
            p.wait_for_timeout(150); done.said = p.inner_text('#toast'); E("document.querySelector('#toast').textContent = ''")
        connect = lambda: (p.click('#settingsBtn'), p.click('#connBle'), p.wait_for_function("document.querySelector('#printerStatus').classList.contains('ok')"), p.click('#settingsModal [data-close]'))

        print('Packing slip code')
        connect()
        p.click('#actSlip'); p.wait_for_selector('#codeModal:not([hidden])'); shot('code')
        check('the code box says it must already be a code on the website', 'must already be a code on your website' in p.inner_text('#codeModal'))
        p.click('#codeModal [data-close]'); p.wait_for_timeout(200)
        check('closing the question prints nothing and stays home', p.is_visible('#view-home') and not sent())
        p.click('#actSlip'); p.fill('#codeInput', 'thanks10'); p.click('#codeUse'); p.wait_for_selector('#view-job:not([hidden])'); p.wait_for_timeout(500); shot('slip')
        texts = E("__asbb.projects.all().then(l => l.find(p => p.name === 'Packing slip').design.elements.map(e => e.text).filter(Boolean))")
        check('the code is on the slip', 'CODE: THANKS10' in texts and any(t.startswith('Scan for 10% off') for t in texts), texts)
        home(); p.click('#actSlip'); p.wait_for_selector('#view-job:not([hidden])')
        check('it only asks once', p.is_hidden('#codeModal'))
        p.click('#jobPrint'); done()
        check('slip prints once at 4x6', [j[:2] for j in sent()] == [('102 mm,152 mm', 1)], [j[:2] for j in sent()])
        home(); clear()
        # an old slip still saying EDIT ME
        E("""(async()=>{const l=await __asbb.projects.all();const s=l.find(p=>p.name==='Packing slip');for(const e of s.design.elements)if(e.role==='code'){e.text='CODE: EDIT ME';delete e.role}else delete e.role;delete s.design.askCode;await __asbb.projects.put(s)})()""")
        home(); p.locator('.tile', has_text='Packing slip').locator('[data-print]').click()
        p.wait_for_selector('#codeModal:not([hidden])'); p.click('#codeNone'); done()
        texts = E("__asbb.projects.all().then(l => l.find(p => p.name === 'Packing slip').design.elements.map(e => e.text).filter(Boolean))")
        check('“Leave it off” takes the code and offer away from an old slip', not any('EDIT' in t or 'Scan for' in t for t in texts) and len(sent()) == 1, texts)

        print('Several files in one go')
        clear(); home()
        p.set_input_files('#fileInput', [a4, small, evri, str(bad)]); p.wait_for_selector('#filesList span'); p.wait_for_timeout(1200); shot('files')
        check('a broken file is skipped and the rest open', p.locator('#filesList span').count() == 3 and p.inner_text('#pgText') == '1 / 5', p.inner_text('#pgText'))
        check('label-size PDF whole, A4 cropped', E("__asbb.job().entries.map(e=>e.own.crop)") == ['auto', 'none', 'auto'])
        p.click('#filesList [data-go="2"]'); p.click('#rotSeg [data-v="180"]'); p.wait_for_timeout(300)
        check('turning one file leaves the others', E("__asbb.job().entries.map(e=>e.own.rotate)") == ['auto', 'auto', 180])
        slip = E("__asbb.projects.all().then(l => l.find(p => p.name === 'Packing slip').id)")
        p.select_option('#jobSlip', slip)
        p.click('#jobPrint'); done()
        s = sent()
        check('5 labels + 5 slips, one send each', len(s) == 10 and all(j[1] == 1 for j in s), len(s))
        check('slips follow labels', s[1][2] == s[3][2] == s[9][2] and s[0][2] != s[1][2])
        check('toast says sent, not printed', 'Sent to printer ✓ 10 labels' in done.said, done.said)

        print('Link drops part-way')
        one = E('window.__fake.bytes.length') // 10
        clear(); E(f'window.__fake.dropAt = {int(one * 3.5)}')
        p.click('#jobPrint'); done(30000)
        short = sent()
        raw = bytes(E('Array.from(window.__fake.bytes)'))
        check('a short drop: every label prints once, only the broken one is sent again', raw.count(b'PRINT 1,1') == 10 and raw.count(b'BITMAP') == 11, (raw.count(b'PRINT 1,1'), raw.count(b'BITMAP')))
        check('a printer still waiting for the broken picture prints all 10 correctly', short == s, len(short))
        clear(); E(f'window.__fake.dropAt = {int(one * 4.5)}; window.__fake.deadFor = 2')
        p.click('#jobPrint'); p.wait_for_selector('#psPaused:not([hidden])', timeout=30000); shot('dropped')
        check('a long drop says where it got to', '4 of 10 labels' in p.inner_text('#psText') and p.input_value('#psFrom') == '5', p.inner_text('#psText'))
        n4 = bytes(E('Array.from(window.__fake.bytes)')).count(b'PRINT')
        p.click('#psGo'); done(30000)
        check('carry on prints the other 6, all 10 correct', n4 == 4 and sent() == s, (n4, len(sent())))

        print('Stop')
        clear(); E('window.__fake.slow = 1'); p.click('#jobPrint'); p.wait_for_function("/^Label 2 /.test(document.querySelector('#psTitle').textContent)", timeout=30000); shot('sending')
        p.click('#psStop'); p.wait_for_selector('#psPaused:not([hidden])', timeout=30000); E('window.__fake.slow = 0')
        n = len(sent()); check('stops between labels with nothing half sent', 2 <= n <= 3 and p.input_value('#psFrom') == str(n + 1), (n, p.input_value('#psFrom')))
        p.click('#psEnd'); check('finish closes it', p.is_hidden('#printSheet'))

        print('Copies')
        clear(); home(); p.set_input_files('#fileInput', small); p.wait_for_timeout(700)
        p.select_option('#jobPages', 'current'); p.fill('#jobCopies', '23'); p.locator('#jobCopies').dispatch_event('change'); p.click('#jobPrint'); done()
        check('23 copies go as 10 + 10 + 3', [j[1] for j in sent()] == [10, 10, 3], [j[1] for j in sent()])

        print('Small labels and slip size')
        clear(); p.select_option('#jobSize', '2x1'); p.fill('#jobCopies', '1'); p.locator('#jobCopies').dispatch_event('change'); p.select_option('#jobSlip', slip); p.click('#jobPrint'); done()
        s = sent()
        check('2x1 sent exactly, slip fitted to the loaded label', [j[0] for j in s] == ['50.80 mm,25.40 mm'] * 2 and all(j[2][1] == 203 for j in s), [(j[0], j[2][:2]) for j in s])
        E("__asbb.settings().gapType = 'continuous'"); clear(); p.click('#jobPrint'); done()
        check('continuous roll: the slip keeps its own length', [j[0] for j in sent()] == ['50.80 mm,25.40 mm', '102 mm,152 mm'], [j[0] for j in sent()])
        E("__asbb.settings().gapType = 'gap'")

        print('Remembered places')
        home(); p.set_input_files('#fileInput', a4); p.wait_for_timeout(800)
        p.click('#presetSeg [data-v="ebay"]'); p.click('#rotSeg [data-v="180"]'); p.select_option('#jobSize', '100x150'); p.select_option('#jobSlip', slip); p.click('#jobPrint'); done()
        home(); p.set_input_files('#fileInput', a4); p.wait_for_timeout(800)
        check('a fresh file starts from normal settings', p.input_value('#jobSize') == '4x6')
        p.click('#presetSeg [data-v="ebay"]'); p.wait_for_timeout(400); shot('place')
        check('eBay brings back size, turn and slip', p.input_value('#jobSize') == '100x150' and p.input_value('#jobSlip') == slip and p.locator('#rotSeg .on').inner_text() == '180°')

        print('Recent prints')
        home(); p.wait_for_timeout(300); shot('home')
        n = E('__asbb.recent.all().then(l=>l.length)'); check('prints are kept', n >= 4 and p.locator('.rec').count() == 3, n)
        check('carrying on doesn’t list it twice', E("__asbb.recent.all().then(l=>new Set(l.map(x=>x.id)).size===l.length)"))
        clear(); p.locator('.rec [data-again]').first.click(); done()
        check('print again sends the same job', len(sent()) == 2 and E('__asbb.recent.all().then(l=>l.length)') == n, len(sent()))
        p.click('#recentMore'); p.wait_for_timeout(200)
        p.locator('.rec', has_text='3 files').first.locator('[data-look]').click(); p.wait_for_timeout(400)
        check('looking at one shows all its labels', p.inner_text('#pgText') == '1 / 10' and p.is_hidden('#jobSlip'), p.inner_text('#pgText'))
        p.click('#pgNext'); p.select_option('#jobPages', 'current'); clear(); p.click('#jobPrint'); done()
        check('one label of it can be printed alone', len(sent()) == 1)
        home()
        E("(async()=>{for(const r of await __asbb.recent.all()){r.at-=8*864e5;await __asbb.recent.put(r)}})()"); home(); p.wait_for_timeout(400)
        check('gone after 7 days', E('__asbb.recent.all().then(l=>l.length)') == 0 and p.is_hidden('#recentSection'))

        print('Designs aren’t lost')
        p.click('#actDesign'); p.click('[data-add="text"]'); p.wait_for_timeout(100); p.fill('[data-p="text"]', 'KEEP ME'); p.fill('#dName', 'My sign')
        p.go_back(); p.wait_for_timeout(500); shot('draft')
        check('Back offers it', 'My sign' in p.inner_text('#draftBox'))
        p.reload(); p.wait_for_selector('#draftBox [data-carry]'); p.click('#draftBox [data-carry]'); p.wait_for_timeout(500)
        check('it survives a reload with its words', E("document.querySelector('#dName').value") == 'My sign')
        p.click('#dSave'); p.wait_for_timeout(500); home(); p.wait_for_timeout(200)
        check('saving clears the reminder', p.inner_text('#draftBox') == '' and p.locator('.tile', has_text='My sign').count() == 1)
        check('the words were saved', E("__asbb.projects.all().then(l=>l.find(p=>p.name==='My sign').design.elements[0].text)") == 'KEEP ME')
        p.locator('.tile', has_text='My sign').locator('[data-open]').click(); p.wait_for_timeout(900); p.go_back(); p.wait_for_timeout(300)
        check('just looking leaves no reminder', p.inner_text('#draftBox') == '')
        p.locator('.tile', has_text='My sign').locator('[data-open]').click(); p.wait_for_timeout(200); p.fill('#dName', 'Changed'); p.go_back(); p.wait_for_timeout(400)
        p.click('#draftBox [data-bin]'); p.click('#askBtns [data-v="yes"]'); p.wait_for_timeout(700)
        check('throwing away changes keeps the saved label', p.inner_text('#draftBox') == '' and p.locator('.tile', has_text='My sign').count() == 1)
        p.click('#actDesign'); p.click('[data-add="text"]'); p.wait_for_timeout(100); p.click('#dPrint'); p.wait_for_timeout(400); p.click('#jobSave'); p.wait_for_timeout(500)
        before = E('__asbb.projects.all().then(l=>l.length)'); p.go_back(); p.wait_for_timeout(300); p.click('#dSave'); p.wait_for_timeout(500)
        check('saving from the preview then the designer makes one label', E('__asbb.projects.all().then(l=>l.length)') == before)
        home()

        print('Updates wait')
        E('window.__mark = 1'); p.click('#actDesign'); p.wait_for_timeout(200); E('__asbb.update()'); p.wait_for_timeout(500)
        check('no reload while designing', E('window.__mark') == 1)
        p.click('#homeBtn'); p.wait_for_function('window.__mark === undefined'); p.wait_for_selector('.tile')
        check('reloads once home', True)

        print('Backup')
        with p.expect_download() as d:
            p.click('#settingsBtn'); p.click('#exportBtn')
        d.value.save_as(str(TMP / 'b.json')); p.wait_for_timeout(200)
        E("(async()=>{const s=(await __asbb.projects.all()).find(p=>p.name==='My sign');s.name='My sign v2';await __asbb.projects.put(s)})()")
        ask = lambda v: (p.set_input_files('#importInput', str(TMP / 'b.json')), p.wait_for_selector('#askModal:not([hidden])'), p.click(f'#askBtns [data-v="{v}"]'), p.wait_for_timeout(600))
        names = lambda: E("__asbb.projects.all().then(l=>l.map(p=>p.name))")
        ask(''); check('cancel changes nothing', 'My sign v2' in names())
        ask('keep'); check('keep newer keeps it', 'My sign v2' in names() and 'My sign' not in names())
        ask('all'); check('replace replaces it', 'My sign' in names() and 'My sign v2' not in names())

        print('Printer’s own answers')
        p.wait_for_function("document.querySelector('#printerStatus').classList.contains('ok')")
        p.click('#askPrinter'); p.wait_for_function("/answered: ready/.test(document.querySelector('#askOut').textContent)"); shot('settings')
        p.click('#settingsModal [data-close]'); clear(); E('window.__fake.status = 4'); p.click('#actTest'); p.wait_for_selector('#psPaused:not([hidden])')
        check('out of labels is caught before sending', 'out of labels' in p.inner_text('#psText') and not sent(), p.inner_text('#psText'))
        E('window.__fake.status = 0'); p.click('#psGo'); done(); check('try again prints', len(sent()) == 1)
        p.click('#settingsBtn'); E('window.__fake.answers = false'); p.click('#askPrinter'); p.wait_for_function("/didn’t answer/.test(document.querySelector('#askOut').textContent)", timeout=9000)
        n = E('window.__fake.asked'); p.click('#settingsModal [data-close]'); clear(); p.click('#actTest'); done()
        check('a printer that can’t answer is never asked again, and still prints', len(sent()) == 1 and E('window.__fake.asked') == n)

        print('Barcode sharpness')
        res = E("""async (b64) => {
          const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
          const s = await __asbb.openSource(new File([bytes], 'x.pdf', { type: 'application/pdf' }));
          const src = await s.page(0), k = src.width / 595, c = __asbb.composeLabel(src, { x: 18*k, y: 20*k, w: 250*k, h: 404*k }, { w: 812, h: 1218 }, { rotate: 0, fit: 'fit', marginDots: 16 });
          const ink = (m) => { const y = Math.round(m.h * 0.6); let n = 0; for (let x = 30; x < m.w - 30; x++) if (m.bits[y*m.wb+(x>>3)] & (0x80 >> (x&7))) n++; return n; };
          const t = __asbb.composeLabel(src, { x: 0, y: 0, w: 1, h: 1 }, { w: 80, h: 80 }, {}), x = t.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0,0,80,80); x.fillStyle = '#999'; x.fillRect(20,20,3,40);
          return { old: ink(__asbb.toMono(c, 'sharp', 160)), now: ink(__asbb.toMono(c, 'sharp', 160, true)), mid: ink(__asbb.toMono(c, 'sharp', 128)), grey: __asbb.toMono(t, 'sharp', 160, true).bits.some(b => b) };
        }""", __import__('base64').b64encode(Path(a4).read_bytes()).decode())
        print('   black dots across the barcode: before', res['old'], 'now', res['now'], 'true halfway', res['mid'])
        check('bars are no longer too wide', abs(res['now'] - res['mid']) <= 3 and res['now'] <= res['old'], res)
        check('grey writing still prints', res['grey'])
        ctx.close()

        print('One-tap reconnect')
        c = context(); p = opened(c); E = p.evaluate
        chip = lambda: p.inner_text('#printerChip .chip-text')
        def off():
            if p.is_hidden('#settingsModal'): p.click('#settingsBtn')
            p.click('#connOff'); p.wait_for_timeout(200)
        check('nothing saved yet: plain Connect, no Reconnect button', chip() == 'Connect printer' and p.is_hidden('#lastBox'), chip())
        p.click('#settingsBtn'); p.click('#connBle'); p.wait_for_function("document.querySelector('#printerStatus').classList.contains('ok')"); p.click('#settingsModal [data-close]')
        saved = E("JSON.parse(localStorage.getItem('asbb-print-printer'))")
        check('the printer is saved with its name, type and time', saved.get('name') == 'PM2410BT-TEST' and saved.get('kind') == 'ble' and saved.get('at', 0) > 0, saved)
        off()
        check('after Disconnect the Reconnect button shows the name and when', p.is_visible('#connLast') and p.inner_text('#lastName') == 'Reconnect PM2410BT-TEST' and 'Bluetooth LE · last used just now' in p.inner_text('#lastWhen'), p.inner_text('#lastBox'))
        if SHOTS: p.screenshot(path=str(SHOTS / 'reconnect-settings.png'))
        p.click('#settingsModal [data-close]')
        check('the top chip says Reconnect', chip() == 'Reconnect PM2410BT-TEST', chip())
        if SHOTS: p.screenshot(path=str(SHOTS / 'reconnect-chip.png'))
        picks = E('window.__fake.picks')
        p.click('#printerChip'); p.wait_for_function("document.querySelector('#printerChip').classList.contains('on')")
        check('one tap on the chip connects with no list when Chrome allows it', E('window.__fake.picks') == picks and p.is_hidden('#settingsModal'))
        off(); E('window.__fake.noList = true'); p.click('#connLast'); p.wait_for_function("document.querySelector('#printerStatus').classList.contains('ok')")
        pick = E('window.__fake.lastPick')
        check('if Chrome forgot it, the list shows only that printer', E('window.__fake.picks') == picks + 1 and pick.get('filters') == [{'name': 'PM2410BT-TEST'}], pick)
        off(); E('window.__fake.noList = false; window.__fake.deadFor = 99'); p.click('#connLast'); p.wait_for_timeout(600)
        check('printer switched off: says so, not connected, no list', 'Switch it on' in p.inner_text('#toast') and not E("document.querySelector('#printerStatus').classList.contains('ok')") and E('window.__fake.picks') == picks + 1, p.inner_text('#toast'))
        E('window.__fake.deadFor = 0; window.__fake.noList = true; window.__fake.cancel = true'); p.click('#connLast'); p.wait_for_timeout(400)
        check('closing the list without picking says so', 'No printer chosen' in p.inner_text('#toast'), p.inner_text('#toast'))
        E('window.__fake.cancel = false'); p.click('#settingsModal [data-close]'); E('window.__fake.bytes.length = 0')
        p.click('#actTest'); p.wait_for_function("/^Sent to printer/.test(document.querySelector('#toast').textContent)", timeout=20000)
        check('pressing Print with nothing connected reconnects and prints', len(jobs(E('Array.from(window.__fake.bytes)'))) == 1)
        off(); p.click('#connForget'); p.wait_for_timeout(200)
        check('Forget this printer: button gone, chip back to Connect, nothing saved', p.is_hidden('#lastBox') and chip() == 'Connect printer' and E("localStorage.getItem('asbb-print-printer')") is None, chip())
        p.click('#settingsModal [data-close]'); p.click('#printerChip'); p.wait_for_timeout(200)
        check('with nothing saved the chip opens Settings as before', p.is_visible('#settingsModal'))
        c.close()

        print('Counted QR codes')
        c = context(); p = opened(c)
        got = p.evaluate("""async () => { const { countedQrs, googleReviewDesign } = await import('./js/designer.js');
          const qr = (d) => countedQrs(d).elements.filter((e) => e.type === 'qr').map((e) => e.value);
          return [qr(googleReviewDesign({ w: 102, h: 152 })), qr({ elements: [{ type: 'qr', value: 'https://allsortsbyben.co.uk' }, { type: 'qr', value: 'https://example.com' }, { type: 'text', value: 'https://allsortsbyben.co.uk' }] })]; }""")
        check('the review and website codes are the counted ones, others are left alone', got == [['https://allsortsbyben.co.uk/g/print'], ['https://allsortsbyben.co.uk/g/slip', 'https://example.com']], got)
        c.close()

        print('Fits every screen')
        for w, h in ((320, 568), (360, 740), (390, 844), (768, 1024), (1366, 768)):
            c = context(w, h); p = opened(c); E = p.evaluate
            wide = lambda: E('document.documentElement.scrollWidth - innerWidth')
            out = {'home': wide()}
            p.click('#actSlip'); p.fill('#codeInput', 'X1'); p.click('#codeUse'); p.wait_for_timeout(500); out['slip'] = wide(); p.click('#homeBtn')
            p.set_input_files('#fileInput', [a4, small]); p.wait_for_timeout(900); out['files'] = wide()
            if SHOTS and w == 320: p.screenshot(path=str(SHOTS / '320-files.png'), full_page=True)
            p.click('#homeBtn'); p.click('#actDesign'); p.wait_for_timeout(300); out['design'] = wide(); p.click('#homeBtn')
            p.click('#settingsBtn'); out['settings'] = E("(()=>{const c=document.querySelector('#settingsModal .modal-card');return c.scrollWidth-c.clientWidth})()")
            if SHOTS and w == 320: p.click('#settingsModal [data-close]'); p.screenshot(path=str(SHOTS / '320-home.png'))
            check(f'{w} wide', all(v <= 0 for v in out.values()), out)
            c.close()

        print('Share menu, offline')
        c = context(sw='allow'); p = opened(c); E = p.evaluate
        p.wait_for_function('navigator.serviceWorker.controller !== null')
        E("""async () => { const f = new FormData(); for (const n of ['one','two']) { const c = document.createElement('canvas'); c.width = 400; c.height = 600; const x = c.getContext('2d'); x.fillStyle='#fff'; x.fillRect(0,0,400,600); x.fillStyle='#000'; x.fillRect(50,50,300,500);
          f.append('file', new File([await new Promise(r => c.toBlob(r))], n + '.png', { type: 'image/png' })); } await fetch('share', { method: 'POST', body: f, redirect: 'manual' }); }""")
        p.goto(url + '?share=1'); p.wait_for_selector('#filesList span'); check('two shared pictures both open', p.locator('#filesList span').count() == 2)
        c.set_offline(True); p.goto(url); p.wait_for_selector('.tile'); check('opens with no internet', E("document.querySelector('#appVersion').textContent") == VERSION); c.close()

        # The day's count (1.4.2): the app is opened here as its real address, answered from this folder; the shop is pretend.
        print('Counting openings')
        LIVE = 'https://allsortsbyben.github.io/asbb-print/'
        kinds = {'.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json'}
        def app_file(r):
            f = ROOT / (r.request.url.split('?')[0].removeprefix(LIVE) or 'index.html')
            r.fulfill(body=f.read_bytes(), content_type=kinds.get(f.suffix, 'text/plain')) if f.is_file() else r.fulfill(status=404, body='')
        def visit(shop='ok', extra='', reload=False):
            told = []
            c = context(); c.add_init_script("Object.defineProperty(navigator, 'webdriver', { get: () => false });" + extra)
            c.route(LIVE + '**', app_file)
            def hit(r):
                q = r.request; told.append((q.method, q.url, q.post_data, q.headers))
                r.abort() if shop == 'down' else r.fulfill(status=204, body='')
            c.route('https://allsortsbyben.co.uk/**', hit)
            q = c.new_page(); q.on('pageerror', lambda e: errors.append(str(e)))
            q.goto(LIVE); q.wait_for_selector('.tile'); q.wait_for_timeout(3600)
            if reload: q.reload(); q.wait_for_selector('.tile'); q.wait_for_timeout(3600)
            shown = q.evaluate("document.querySelector('#toast').classList.contains('show')"); cookies = c.cookies(); c.close()
            return told, shown, cookies
        told, shown, cookies = visit(reload=True)
        check('one opening tells the shop once, and a reload does not count again', len(told) == 1 and told[0][:2] == ('POST', 'https://allsortsbyben.co.uk/api/print-visit'), told)
        check('nothing goes with it: no body, no cookie, only the site it came from', told and not told[0][2] and 'cookie' not in told[0][3] and told[0][3].get('referer', 'https://allsortsbyben.github.io/') == 'https://allsortsbyben.github.io/' and not cookies, told)
        told, shown, _ = visit(shop='down'); check('the shop not answering shows nothing', len(told) == 1 and not shown, [told, shown])
        off = {'Do Not Track': "Object.defineProperty(navigator, 'doNotTrack', { get: () => '1' });", 'Global Privacy Control': "Object.defineProperty(navigator, 'globalPrivacyControl', { get: () => true });", 'no internet': "Object.defineProperty(navigator, 'onLine', { get: () => false });"}
        for name, js in off.items(): check(f'{name}: the shop is not told', visit(extra=js)[0] == [])

        check('no page errors', not errors, errors[:5])
        br.close()
    print(f'\n{passed} passed, {len(failed)} failed'); [print(' -', f) for f in failed]
    sys.exit(bool(failed))


main()
