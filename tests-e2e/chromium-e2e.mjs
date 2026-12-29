// End-to-end test: load the unpacked extension in real Chromium and talk to a local mock worker.
// Run: npm install && npx playwright install chromium && npm run test:e2e
// (or set CHROMIUM_PATH to an existing Chromium/Chrome binary).
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(HERE, '../browser-extension');
const TOKEN = 'e2e-token-1234567890';
const PW = 'correct horse battery staple';
const SHOTS = path.join(HERE, 'screenshots');
fs.mkdirSync(SHOTS, { recursive: true });

// --- mock worker (same contract as the Cloudflare worker, incl. CORS) ---
const kv = new Map();
const server = http.createServer(async (req, res) => {
    const cors = {
        'Access-Control-Allow-Origin': req.headers.origin ?? '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }
    if (req.headers.authorization !== `Bearer ${TOKEN}`) { res.writeHead(401, cors); return res.end('Unauthorized'); }
    const m = req.url.match(/^\/bksync\/(get|save)\/([^/]+)$/);
    if (!m) { res.writeHead(404, cors); return res.end(); }
    const id = decodeURIComponent(m[2]);
    if (m[1] === 'get') {
        if (!kv.has(id)) { res.writeHead(404, cors); return res.end('Not found'); }
        res.writeHead(200, { ...cors, 'Content-Type': 'application/json' }); return res.end(kv.get(id));
    }
    let body = ''; for await (const c of req) body += c;
    const j = JSON.parse(body);
    if (j.v !== 2 || typeof j.ct !== 'string') { res.writeHead(400, cors); return res.end('Bad Request'); }
    kv.set(id, body); res.writeHead(200, cors); res.end('Saved');
}).listen(8787);

const context = await chromium.launchPersistentContext('', {
    executablePath: process.env.CHROMIUM_PATH || undefined,
    channel: process.env.CHROMIUM_PATH ? undefined : 'chromium',
    headless: true,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--headless=new'],
    viewport: { width: 360, height: 420 },
    deviceScaleFactor: 2,
});
const errors = [];
let [sw] = context.serviceWorkers();
if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 15000 });
const extId = new URL(sw.url()).host;
console.log('extension loaded, id', extId, 'worker', sw.url());

const tree = () => sw.evaluate(async () => {
    const strip = (n) => n.url ? `${n.title}|${n.url}` : { [n.title]: (n.children ?? []).map(strip) };
    const [bar] = await chrome.bookmarks.getSubTree('1');
    return bar.children.map(strip);
});
const otherTitles = () => sw.evaluate(async () => (await chrome.bookmarks.getChildren('2')).map((c) => c.title));

async function openPage(path) {
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(`${path}: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(`${path} console: ${m.text()}`); });
    await page.goto(`chrome-extension://${extId}/${path}`);
    return page;
}
const statusOf = async (page) => {
    await page.waitForFunction(() => !document.querySelector('#status').classList.contains('busy') && document.querySelector('#status').textContent.trim() !== '', null, { timeout: 30000 });
    return page.locator('#status').innerText();
};

// 1. settings
const settings = await openPage('settings/settings.html');
await settings.fill('#server', 'http://localhost:8787/bksync/');
await settings.fill('#identifier', 'home');
await settings.fill('#token', TOKEN);
await settings.click('#testBtn');
console.log('test connection:', await statusOf(settings));
await settings.click('button[type=submit]');
await settings.waitForFunction(() => document.querySelector('#status').textContent === 'Saved.');
await settings.screenshot({ path: `${SHOTS}/chrome-settings.png` });
await settings.close();

// 2. seed bookmarks bar
await sw.evaluate(async () => {
    await chrome.bookmarks.create({ parentId: '1', title: 'A', url: 'https://a.example/' });
    const f = await chrome.bookmarks.create({ parentId: '1', title: 'Dev' });
    await chrome.bookmarks.create({ parentId: f.id, title: 'B', url: 'https://b.example/' });
    const s = await chrome.bookmarks.create({ parentId: f.id, title: 'Sub' });
    await chrome.bookmarks.create({ parentId: s.id, title: 'C', url: 'https://c.example/' });
});
const original = await tree();
console.log('original bar:', JSON.stringify(original));

// 3. first save (needs confirmation)
let popup = await openPage('popup/popup.html');
await popup.screenshot({ path: `${SHOTS}/chrome-popup.png` });
await popup.fill('#password', PW);
await popup.click('#saveBtn');
console.log('save #1:', await statusOf(popup));
assert.equal(await popup.locator('#confirmRow').isVisible(), true);
await popup.fill('#confirm', PW);
await popup.click('#saveBtn');
const saved = await statusOf(popup);
console.log('save #2:', saved);
assert.match(saved, /Saved 3 bookmarks to "home"/);
assert.equal(JSON.parse(kv.get('home')).v, 2);
assert.ok(!kv.get('home').includes('a.example'));

// 4. wrong password on later save is refused
await popup.fill('#password', 'typo horse battery staple');
await popup.click('#saveBtn');
const wrong = await statusOf(popup);
console.log('wrong password save:', wrong);
assert.match(wrong, /does not match/);

// 5. change local bar, then load
await sw.evaluate(async () => {
    for (const c of await chrome.bookmarks.getChildren('1')) await chrome.bookmarks.removeTree(c.id);
    await chrome.bookmarks.create({ parentId: '1', title: 'Local only', url: 'https://local.example/' });
});
await popup.fill('#password', PW);
await popup.click('#loadBtn');
await popup.waitForSelector('#loadConfirm:not([hidden])', { timeout: 30000 });
console.log('preview:', await popup.locator('#loadSummary').innerText());
await popup.screenshot({ path: `${SHOTS}/chrome-load-confirm.png` });
await popup.click('#replaceBtn');
const loaded = await statusOf(popup);
console.log('load:', loaded);
assert.match(loaded, /Loaded 3 bookmarks\.$/);
assert.deepEqual(await tree(), original);
assert.deepEqual(await otherTitles(), [], 'no staging folder left');
await popup.close();

// 6. a backup made in Firefox (with separators and a place: query) loads here
const { encryptBackup } = await import(new URL('../browser-extension/crypto.js', import.meta.url).href);
const ffRoot = { title: 'Bookmarks Toolbar', children: [
    { title: 'X', url: 'https://x.example/' }, { type: 'separator' },
    { title: 'Most visited', url: 'place:sort=8&maxResults=10' },
    { title: 'F', children: [{ type: 'separator' }, { title: 'Z', url: 'https://z.example/' }] }] };
kv.set('firefox', JSON.stringify(await encryptBackup({ savedAt: new Date().toISOString(), count: 3, root: ffRoot }, PW)));
await sw.evaluate(() => chrome.storage.local.set({ id: 'firefox' }));
popup = await openPage('popup/popup.html');
await popup.fill('#password', PW);
await popup.click('#loadBtn');
await popup.waitForSelector('#loadConfirm:not([hidden])', { timeout: 30000 });
await popup.click('#replaceBtn');
const mixed = await statusOf(popup);
console.log('firefox backup in chrome:', mixed);
await popup.screenshot({ path: `${SHOTS}/chrome-loaded-firefox-backup.png` });
console.log('bar now:', JSON.stringify(await tree()));
assert.match(mixed, /2 separators left out/);
assert.deepEqual(await otherTitles(), []);

console.log('page errors:', errors.length ? errors : 'none');
await context.close();
server.close();
console.log('E2E OK');
