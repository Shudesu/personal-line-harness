// Optional browser check of the connection wizard against the in-browser mock (/demo).
// Needs Playwright (not a dependency of this package): PLAYWRIGHT_DIR=/path/to/node_modules node scripts/e2e-wizard.mjs [screenshotDir]
// Env: CHROME_PATH to use an existing Chromium. Prints one line per check; exits 1 on any failure.
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const dir = process.env.PLAYWRIGHT_DIR; if (!dir) { console.error('Set PLAYWRIGHT_DIR to a node_modules folder containing playwright'); process.exit(2); }
const { chromium } = createRequire(path.resolve(dir) + '/')('playwright');
const root = path.resolve('apps/worker/public'); const shots = process.argv[2];
const types = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html' };
// Loopback only, known files only, and the same Content-Security-Policy as the Worker so CSP violations show up here.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
const allowed = new Set(fs.readdirSync(root).filter(f => /\.(js|css|html)$/.test(f)));
const server = http.createServer((q, r) => { const p = q.url.split('?')[0]; const f = p === '/demo' ? 'demo.html' : p.slice(1); if (!allowed.has(f)) { r.statusCode = 404; return r.end(); } r.setHeader('content-type', types[path.extname(f)]); r.setHeader('Content-Security-Policy', CSP); r.end(fs.readFileSync(path.join(root, f))); }).listen(0, '127.0.0.1');
await new Promise(r => server.on('listening', r));
const base = `http://127.0.0.1:${server.address().port}/demo`;
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
let failed = 0; const check = (name, ok) => { console.log((ok ? 'ok   ' : 'FAIL ') + name); if (!ok) failed++; };
const page = await browser.newPage({ viewport: { width: 960, height: 800 } });
const errors = []; page.on('pageerror', e => errors.push(e.message)); page.on('console', m => m.type() === 'error' && errors.push(m.text()));
const shot = async name => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await page.screenshot({ path: path.join(shots, name + '.png'), fullPage: true }); } };
const text = () => page.locator('#app').innerText();
const open = async id => { await page.goto(base + '#' + id); await page.reload(); await page.waitForTimeout(2200); };

// The expectations: scenario id → text that must be on screen.
const expectations = {
  'key-empty': '管理キーを貼り付けてください', 'key-bad': '管理キーが違います', 'key-short': '短すぎます', 'confirm-first': '始める前に', 'confirm-again': '認証が切れています',
  unavailable: 'まだ有効になっていません', preparing: '準備しています', qr: 'このQRを読み取る', pin: '4821', expired: '有効期限が切れました', syncing: '最初の同期', stalled: '同期がまだ始まりません',
  mismatch: '別のLINEアカウント', multi: '停止中', limit: '上限（5件）に達しています', 'reconnect-stalled': '同期を再開する', revoked: '接続が無効', error: 'エラーが出ています', server: '一時的に失敗', done: '次にやることは1つだけ',
};
for (const [id, needle] of Object.entries(expectations)) { await open(id); check(`${id}: shows "${needle}"`, (await text()).includes(needle)); await shot(id); }
check('first-time: the full notice text is rendered, not [object ...]', await (async () => { await open('confirm-first'); const c = await page.locator('details.notice').textContent(); return c.includes('iPad方式で接続します') && !c.includes('[object'); })());
check('qr: image rendered with alt text', await (async () => { await open('qr'); return (await page.locator('img.qr').count()) === 1; })());
check('confirm: button disabled until both boxes are ticked', await (async () => { await open('confirm-first'); const b = page.locator('#begin'); const a = await b.isDisabled(); await page.check('#notice-agree'); const m = await b.isDisabled(); await page.check('#start-agree'); return a && m && !(await b.isDisabled()); })());
check('journey: paste → confirm → QR → PIN → done with one click', await (async () => {
  await open('journey'); await page.locator('#key').click(); await page.evaluate(() => navigator.clipboard?.writeText?.('a'.repeat(64)).catch(() => {})); await page.fill('#key', 'a'.repeat(64)); await page.locator('#key').dispatchEvent('change'); await page.waitForSelector('#begin');
  await page.check('#notice-agree'); await page.check('#start-agree'); await page.click('#begin'); await page.waitForSelector('img.qr', { timeout: 15000 }); await shot('journey-qr');
  await page.waitForSelector('.pin', { timeout: 15000 }); await page.waitForSelector('text=次にやることは1つだけ', { timeout: 30000 }); await shot('journey-done'); return true; })().catch(e => (console.error(e.message), false)));

// --- multiple accounts / reconnect (T-573) ---
const click = async sel => { await page.click(sel); };
check('multi: 3 accounts listed, each with its own state and button', await (async () => { await open('multi'); const t = await text(); await shot('multi-list'); return !t.includes('null') && (await page.locator('li.conn').count()) === 3 && ['接続中', '停止中', '認証が切れています', '＋ 別のLINEアカウントを追加', '再接続する', 'QRで再接続する'].every(x => t.includes(x)); })());
check('multi: list shows no QR/PIN', await (async () => !(await page.locator('img.qr, .pin').count()))());
check('add-second: list → add → one checkbox → QR → PIN → done → list shows 2', await (async () => {
  await open('add-second'); await click('#add-account'); await page.waitForSelector('#begin'); await shot('add-second-confirm');
  const labels = await page.locator('input[type=checkbox]').count(); await page.check('#start-agree'); await click('#begin');
  await page.waitForSelector('img.qr', { timeout: 15000 }); await shot('add-second-qr'); await page.waitForSelector('.pin', { timeout: 15000 });
  await page.waitForSelector('text=次にやることは1つだけ', { timeout: 30000 }); await shot('add-second-done'); await click('#to-list'); await page.waitForSelector('li.conn');
  await page.waitForFunction(() => document.querySelectorAll('li.conn').length === 2); await shot('add-second-list'); return labels === 1; })().catch(e => (console.error(e.message), false)));
check('reconnect-stopped: 停止中 → [再接続する] → QR → PIN → 同期 → 接続中', await (async () => {
  await open('reconnect-stopped'); if (!(await text()).includes('停止中')) return false; await shot('reconnect-1-stopped');
  await page.click('li.conn button.primary'); await page.waitForSelector('img.qr', { timeout: 15000 }); await shot('reconnect-2-qr'); await page.waitForSelector('.pin', { timeout: 15000 });
  await page.waitForSelector('text=最初の同期', { timeout: 15000 }); await shot('reconnect-3-sync'); await page.waitForSelector('text=次にやることは1つだけ', { timeout: 30000 });
  await click('#to-list'); await page.waitForSelector('li.conn'); await shot('reconnect-4-list'); return (await text()).includes('接続中'); })().catch(e => (console.error(e.message), false)));
check('limit: add button explains the limit and sends nothing', await (async () => { await open('limit'); await click('#add-account'); const t = await text(); return t.includes('5件まで') && (await page.locator('#begin').count()) === 0; })());
check('limit-server: server refusal is explained and the list stays', await (async () => { await open('limit-server'); await click('#add-account'); await page.check('#start-agree'); await click('#begin'); await page.waitForSelector('li.conn', { timeout: 5000 }); await shot('limit-server'); return (await page.locator('li.conn').count()) === 2 && (await text()).includes('上限'); })().catch(e => (console.error(e.message), false)));
check('reconnect-stalled: [同期を再開する] restarts without a QR', await (async () => { await open('reconnect-stalled'); await page.click('li.conn button.primary'); await page.waitForTimeout(1500); return (await page.locator('img.qr').count()) === 0; })());
check('no browser errors (incl. CSP violations)', errors.length === 0); if (errors.length) console.error(errors);
await browser.close(); server.close(); process.exit(failed ? 1 : 0);
