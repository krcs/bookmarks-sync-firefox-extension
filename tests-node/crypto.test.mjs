import test from 'node:test';
import assert from 'node:assert/strict';
import { argon2id } from '../browser-extension/lib/hash-wasm.esm.min.js';
import { encryptBackup, decryptBackup, bytesToBase64 } from '../browser-extension/crypto.js';

const payload = { savedAt: '2026-10-09T10:00:00.000Z', count: 2, root: { title: 'T', children: [{ title: 'a', url: 'https://a.example/' }, { title: 'zażółć', url: 'https://b.example/' }] } };
const PW = 'correct horse battery staple';

// Exact copy of the encryption used by extension version 2 (v1 envelope).
async function legacyEncrypt(content, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const raw = await argon2id({ password, salt, parallelism: 4, iterations: 3, memorySize: 65536, hashLength: 32, outputType: 'binary' });
    const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: salt }, key, new TextEncoder().encode(content)));
    return { salt: bytesToBase64(salt), iv: bytesToBase64(iv), cipher: bytesToBase64(cipher) };
}

test('v2 round trip', async () => {
    const env = await encryptBackup(payload, PW);
    assert.equal(env.v, 2);
    assert.deepEqual(Object.keys(env), ['v', 'kdf', 'enc', 'comp', 'ct']);
    assert.ok(!JSON.stringify(env).includes('a.example'));
    const out = await decryptBackup(JSON.parse(JSON.stringify(env)), PW);
    assert.deepEqual(out.root, payload.root);
    assert.equal(out.savedAt, payload.savedAt);
    assert.equal(out.count, 2);
});

test('fresh salt and IV per encryption', async () => {
    const a = await encryptBackup(payload, PW), b = await encryptBackup(payload, PW);
    assert.notEqual(a.kdf.salt, b.kdf.salt);
    assert.notEqual(a.enc.iv, b.enc.iv);
    assert.notEqual(a.ct, b.ct);
});

test('wrong password', async () => {
    const env = await encryptBackup(payload, PW);
    await assert.rejects(decryptBackup(env, PW + 'x'), { code: 'WRONG_PASSWORD' });
});

test('tampering with ciphertext or authenticated header is detected', async () => {
    const env = await encryptBackup(payload, PW);
    const ct = Uint8Array.from(atob(env.ct), (c) => c.charCodeAt(0)); ct[5] ^= 1;
    await assert.rejects(decryptBackup({ ...env, ct: bytesToBase64(ct) }, PW), { code: 'WRONG_PASSWORD' });
    await assert.rejects(decryptBackup({ ...env, comp: 'none' }, PW), { code: 'WRONG_PASSWORD' });
    await assert.rejects(decryptBackup({ ...env, kdf: { ...env.kdf, t: 4 } }, PW), { code: 'WRONG_PASSWORD' });
});

test('hostile KDF parameters rejected before Argon2 runs', async () => {
    const env = await encryptBackup(payload, PW);
    const t0 = Date.now();
    await assert.rejects(decryptBackup({ ...env, kdf: { ...env.kdf, m: 4194304 } }, PW), { code: 'BAD_FORMAT' });
    await assert.rejects(decryptBackup({ ...env, kdf: { ...env.kdf, m: 8 } }, PW), { code: 'BAD_FORMAT' });
    await assert.rejects(decryptBackup({ ...env, v: 3 }, PW), { code: 'BAD_FORMAT' });
    assert.ok(Date.now() - t0 < 200);
});

test('old v1 envelopes are rejected', async () => {
    const env = await legacyEncrypt(JSON.stringify({ title: 'T', children: [] }), PW);
    await assert.rejects(decryptBackup(env, PW), { code: 'BAD_FORMAT' });
});

test('empty password and junk input', async () => {
    await assert.rejects(encryptBackup(payload, ''), { code: 'NO_PASSWORD' });
    await assert.rejects(decryptBackup(null, PW), { code: 'BAD_FORMAT' });
    await assert.rejects(decryptBackup({ foo: 1 }, PW), { code: 'BAD_FORMAT' });
});

test('large tree compresses', async () => {
    const children = Array.from({ length: 3000 }, (_, i) => ({ title: `Bookmark number ${i}`, url: `https://example.com/page/${i}` }));
    const big = { savedAt: 'x', count: 3000, root: { title: 'T', children } };
    const env = await encryptBackup(big, PW);
    const plain = JSON.stringify(big).length;
    console.log(`plain ${plain} B -> envelope ${JSON.stringify(env).length} B`);
    assert.ok(JSON.stringify(env).length < plain / 3);
    assert.equal((await decryptBackup(env, PW)).root.children.length, 3000);
});
