import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockBrowser, createMockServer } from './mock-browser.js';

// Runs the whole sync suite against a mocked Firefox or Chromium API.
export async function runSuite(flavor) {
const mock = createMockBrowser({ flavor });
const server = createMockServer();
if (mock.chrome) globalThis.chrome = mock.api; else globalThis.browser = mock.api;
globalThis.fetch = server.fetch;
await import('../browser-extension/background.js');
const send = (m) => mock.send(m);
const PW = 'correct horse battery staple';
const TOOLBAR = mock.toolbarId;
const OTHER = mock.otherId;

async function seed(items, parentId) {
    for (const it of items) {
        const n = await mock.api.bookmarks.create({ parentId, title: it.title, url: it.url, ...(it.type === 'separator' ? { type: 'separator' } : {}) });
        if (it.children) await seed(it.children, n.id);
    }
}
async function addToToolbar(items) {
    mock.state.seeding = true;
    try { await seed(items, TOOLBAR); } finally { mock.state.seeding = false; }
}
const strip = (n) => n.type === 'separator' ? '---' : n.url ? `${n.title}|${n.url}` : { [n.title]: n.children.map(strip) };
const toolbarShape = async () => (await mock.api.bookmarks.getSubTree(TOOLBAR))[0].children.map(strip);
const otherShape = async () => (await mock.api.bookmarks.getChildren(OTHER)).map((c) => c.title);

test('not configured', async () => {
    const r = await send({ command: 'save', password: PW });
    assert.equal(r.code, 'NOT_CONFIGURED');
    assert.equal(server.log.length, 0);
});

test('settings validation', async () => {
    const r = await send({ command: 'testConnection', settings: { server: 'http://evil.example', id: 'a', token: 't' } });
    assert.equal(r.code, 'INVALID_SETTINGS');
    const bad = await send({ command: 'testConnection', settings: { server: 'https://w.example', id: 'a/b', token: 't' } });
    assert.equal(bad.code, 'INVALID_SETTINGS');
    const wrongTok = await send({ command: 'testConnection', settings: { server: 'https://w.example/', id: 'home', token: 'x' } });
    assert.equal(wrongTok.ok, false); assert.match(wrongTok.message, /401.*token/);
    const good = await send({ command: 'testConnection', settings: { server: 'https://w.example/', id: 'home', token: 'secret-token' } });
    assert.equal(good.ok, true); assert.match(good.message, /No backup/);
    await mock.api.storage.local.set({ server: 'https://w.example', id: 'home', token: 'secret-token' });
});

test('first save requires confirmation and a strong password', async () => {
    await addToToolbar([
        { title: 'A', url: 'https://a.example/' },
        ...(mock.chrome ? [] : [{ type: 'separator' }]),
        { title: 'Dev', type: 'folder', children: [{ title: 'B', url: 'https://b.example/' }, { title: 'Sub', type: 'folder', children: [{ title: 'C', url: 'https://c.example/' }] }] },
        { title: 'Most visited', url: 'place:sort=8&maxResults=10' },
    ]);
    assert.equal((await send({ command: 'save', password: PW })).code, 'NEEDS_CONFIRM');
    assert.equal((await send({ command: 'save', password: PW, confirm: PW + '1' })).code, 'CONFIRM_MISMATCH');
    assert.equal((await send({ command: 'save', password: 'short', confirm: 'short' })).code, 'WEAK_PASSWORD');
    assert.equal(server.kv.size, 0, 'nothing uploaded yet');
    const r = await send({ command: 'save', password: PW, confirm: PW });
    assert.equal(r.ok, true, r.message);
    assert.match(r.message, /Saved 4 bookmarks/);
    const stored = JSON.parse(server.kv.get('home'));
    assert.equal(stored.v, 2);
    assert.ok(!server.kv.get('home').includes('a.example'));
});

test('later save verifies the password against the existing backup', async () => {
    const before = server.kv.get('home');
    const r = await send({ command: 'save', password: 'typo horse battery staple' });
    assert.equal(r.code, 'WRONG_PASSWORD');
    assert.equal(server.kv.get('home'), before, 'backup untouched');
    const ok = await send({ command: 'save', password: PW });
    assert.equal(ok.ok, true, ok.message);
});

test('server error is reported, not "Ok"', async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => init.method === 'POST' ? new Response('boom', { status: 500 }) : realFetch(url, init);
    const r = await send({ command: 'save', password: PW });
    globalThis.fetch = realFetch;
    assert.equal(r.ok, false); assert.match(r.message, /500/);
});

test('load: preview, then replace toolbar; place: URL skipped', async () => {
    const original = await toolbarShape();
    // change local toolbar
    for (const c of await mock.api.bookmarks.getChildren(TOOLBAR)) await mock.api.bookmarks.removeTree(c.id);
    await addToToolbar([{ title: 'Local only', url: 'https://local.example/' }]);

    assert.equal((await send({ command: 'preview', password: 'wrong password!!' })).code, 'WRONG_PASSWORD');
    const p = await send({ command: 'preview', password: PW });
    assert.equal(p.ok, true, p.message);
    assert.equal(p.count, 4); assert.equal(p.localCount, 1); assert.ok(p.savedAt);
    assert.deepEqual(await toolbarShape(), ['Local only|https://local.example/'], 'preview changes nothing');

    assert.equal((await send({ command: 'confirmLoad', nonce: 'bogus' })).code, 'PREVIEW_EXPIRED');
    const p2 = await send({ command: 'preview', password: PW });
    const r = await send({ command: 'confirmLoad', nonce: p2.nonce });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.skipped, 1);
    assert.match(r.message, /Loaded 3 bookmarks\. 1 skipped/);
    assert.deepEqual(await toolbarShape(), original.filter((x) => !String(x).startsWith('Most visited')));
    assert.deepEqual(await otherShape(), [], 'no staging or backup folders left');
    assert.equal((await send({ command: 'confirmLoad', nonce: p2.nonce })).code, 'PREVIEW_EXPIRED', 'nonce single-use');
});

test('per-item failures inside import are skipped, toolbar still replaced only once', async () => {
    const p = await send({ command: 'preview', password: PW });
    mock.state.calls = 0;
    const devCall = mock.chrome ? 3 : 4;  // staging, A, [separator], Dev
    mock.state.failOn = (n) => n === devCall;   // the "Dev" folder fails -> its 2 bookmarks skipped
    const r = await send({ command: 'confirmLoad', nonce: p.nonce });
    mock.state.failOn = null;
    assert.equal(r.ok, true, r.message);
    assert.match(r.message, /Loaded 1 bookmarks\. 3 skipped/);
    assert.deepEqual(await otherShape(), []);
    const p2 = await send({ command: 'preview', password: PW });
    assert.equal((await send({ command: 'confirmLoad', nonce: p2.nonce })).ok, true);
});

test('crash during import leaves the toolbar untouched', async () => {
    const before = await toolbarShape();
    const p = await send({ command: 'preview', password: PW });
    mock.state.calls = 0;
    mock.state.failOn = (n) => n === 1;   // creating the staging folder fails
    const r = await send({ command: 'confirmLoad', nonce: p.nonce });
    mock.state.failOn = null;
    assert.equal(r.ok, false);
    assert.deepEqual(await toolbarShape(), before);
    assert.deepEqual(await otherShape(), []);
});

test('old v1 backup on the server must be replaced with "Set new password"', async () => {
    const { bytesToBase64 } = await import('../browser-extension/crypto.js');
    const r = (n) => bytesToBase64(crypto.getRandomValues(new Uint8Array(n)));
    server.kv.set('legacy', JSON.stringify({ salt: r(16), iv: r(12), cipher: r(64) }));
    await mock.api.storage.local.set({ id: 'legacy' });
    assert.equal((await send({ command: 'preview', password: PW })).code, 'BAD_FORMAT');
    assert.equal((await send({ command: 'save', password: PW })).code, 'EXISTING_UNREADABLE');
    const s = await send({ command: 'save', password: PW, newPassword: true, confirm: PW });
    assert.equal(s.ok, true, s.message);
    assert.equal(JSON.parse(server.kv.get('legacy')).v, 2);
    const p = await send({ command: 'preview', password: PW });
    assert.equal(p.ok, true, p.message);
});

test('busy lock and foreign sender', async () => {
    const a = send({ command: 'preview', password: PW });
    const b = await send({ command: 'save', password: PW });
    assert.equal(b.code, 'BUSY');
    await a;
    assert.equal(mock.listeners[0]({ command: 'status' }, { id: 'other@ext' }, () => {}), false);
});

test('preview survives a background restart (Chromium service worker)', async () => {
    await mock.api.storage.local.set({ id: 'home' });
    const p = await send({ command: 'preview', password: PW });
    assert.equal(p.ok, true, p.message);
    assert.ok(mock.session.pendingLoad, 'kept in storage.session');
    // A fresh copy of the background module = what Chromium does after stopping the worker.
    await import(`../browser-extension/background.js?restart=${flavor}`);
    const fresh = (m) => new Promise((resolve) => mock.listeners.at(-1)(m, { id: 'ext@test' }, resolve));
    const r = await fresh({ command: 'confirmLoad', nonce: p.nonce });
    assert.equal(r.ok, true, r.message);
    assert.equal(mock.session.pendingLoad, undefined, 'cleared after use');
});

test('backup with separators (made in Firefox) loads here', async () => {
    const { encryptBackup } = await import('../browser-extension/crypto.js');
    const root = { title: 'Toolbar', children: [
        { title: 'X', url: 'https://x.example/' }, { type: 'separator' }, { title: 'Y', url: 'https://y.example/' },
        { title: 'F', children: [{ type: 'separator' }, { title: 'Z', url: 'https://z.example/' }] }] };
    server.kv.set('mixed', JSON.stringify(await encryptBackup({ savedAt: new Date().toISOString(), count: 3, root }, PW)));
    await mock.api.storage.local.set({ id: 'mixed' });
    const p = await send({ command: 'preview', password: PW });
    const r = await send({ command: 'confirmLoad', nonce: p.nonce });
    assert.equal(r.ok, true, r.message);
    if (mock.chrome) {
        assert.match(r.message, /Loaded 3 bookmarks\. 2 separators left out/);
        assert.deepEqual(await toolbarShape(), ['X|https://x.example/', 'Y|https://y.example/', { F: ['Z|https://z.example/'] }]);
    } else {
        assert.equal(r.message, 'Loaded 3 bookmarks.');
        assert.deepEqual(await toolbarShape(), ['X|https://x.example/', '---', 'Y|https://y.example/', { F: ['---', 'Z|https://z.example/'] }]);
    }
    assert.deepEqual(await otherShape(), []);
});
}

