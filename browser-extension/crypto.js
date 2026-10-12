// Local encryption of the bookmark backup.
//
// Key derivation: Argon2id (RFC 9106), 64 MiB, 3 passes, 4 lanes, 16-byte random salt.
// Cipher: AES-256-GCM, 12-byte random IV, the whole envelope header as additional data.
// The plaintext is gzip-compressed JSON: { savedAt, count, root }.
//
// Envelope v2 (what is sent to the server):
// { "v": 2,
//   "kdf":  { "alg": "argon2id", "m": 65536, "t": 3, "p": 4, "salt": "<base64>" },
//   "enc":  { "alg": "A256GCM", "iv": "<base64>" },
//   "comp": "gzip",
//   "ct":   "<base64 ciphertext + tag>" }

import { argon2id } from './lib/hash-wasm.esm.min.js';

export const FORMAT_VERSION = 2;
export const KDF_DEFAULTS = Object.freeze({ alg: 'argon2id', m: 65536, t: 3, p: 4 });

// Parameters accepted when reading a backup. Lower bounds stop a downgrade,
// upper bounds stop a hostile server from making the browser allocate gigabytes.
const KDF_LIMITS = Object.freeze({ m: [19456, 262144], t: [1, 10], p: [1, 8] });
const SALT_BYTES = 16;
const IV_BYTES = 12;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class CryptoError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

/** Encrypt a payload object with the password. Returns a v2 envelope. */
export async function encryptBackup(payload, password) {
    if (typeof password !== 'string' || password.length === 0)
        throw new CryptoError('NO_PASSWORD', 'Enter the password.');

    const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const header = canonicalHeader({
        v: FORMAT_VERSION,
        kdf: { ...KDF_DEFAULTS, salt: bytesToBase64(salt) },
        enc: { alg: 'A256GCM', iv: bytesToBase64(iv) },
        comp: 'gzip',
    });

    const key = await deriveKey(password.normalize('NFC'), salt, header.kdf);
    const plain = await gzip(encoder.encode(JSON.stringify(payload)));
    const ct = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: headerAad(header) }, key, plain);

    return { ...header, ct: bytesToBase64(new Uint8Array(ct)) };
}

/**
 * Decrypt a v2 envelope.
 * @returns {Promise<{ savedAt: string|null, count: number|null, root: object }>}
 */
export async function decryptBackup(envelope, password) {
    if (typeof password !== 'string' || password.length === 0)
        throw new CryptoError('NO_PASSWORD', 'Enter the password.');
    if (!envelope || typeof envelope !== 'object')
        throw new CryptoError('BAD_FORMAT', 'The server returned no readable backup.');

    if (envelope.v !== FORMAT_VERSION)
        throw new CryptoError('BAD_FORMAT', `Unsupported backup format${envelope.v ? ` (v${envelope.v})` : ''}.`);

    const header = canonicalHeader(envelope);   // rebuilt from validated fields, not trusted as-is
    const salt = base64ToBytes(header.kdf.salt);
    const iv = base64ToBytes(header.enc.iv);
    if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES)
        throw new CryptoError('BAD_FORMAT', 'Backup header is damaged.');

    const key = await deriveKey(password.normalize('NFC'), salt, header.kdf);
    const plain = await aesDecrypt(key, iv, headerAad(header), base64ToBytes(envelope.ct));
    const json = decoder.decode(header.comp === 'gzip' ? await gunzip(plain) : plain);
    const payload = parseJson(json);

    if (!payload || typeof payload.root !== 'object')
        throw new CryptoError('BAD_FORMAT', 'Decrypted backup has no bookmark tree.');

    return {
        savedAt: typeof payload.savedAt === 'string' ? payload.savedAt : null,
        count: Number.isInteger(payload.count) ? payload.count : null,
        root: payload.root,
    };
}

/** Validate header fields and return them in a fixed key order (used as AAD). */
function canonicalHeader(env) {
    const kdf = env.kdf ?? {};
    const enc = env.enc ?? {};
    if (env.v !== FORMAT_VERSION || kdf.alg !== 'argon2id' || enc.alg !== 'A256GCM')
        throw new CryptoError('BAD_FORMAT', 'Unsupported backup algorithms.');
    for (const [name, [min, max]] of Object.entries(KDF_LIMITS)) {
        const value = kdf[name];
        if (!Number.isInteger(value) || value < min || value > max)
            throw new CryptoError('BAD_FORMAT', `Key derivation parameter "${name}" is out of the allowed range.`);
    }
    if (typeof kdf.salt !== 'string' || typeof enc.iv !== 'string')
        throw new CryptoError('BAD_FORMAT', 'Backup header is damaged.');
    if (env.comp !== 'gzip' && env.comp !== 'none')
        throw new CryptoError('BAD_FORMAT', 'Unsupported compression.');

    return {
        v: FORMAT_VERSION,
        kdf: { alg: 'argon2id', m: kdf.m, t: kdf.t, p: kdf.p, salt: kdf.salt },
        enc: { alg: 'A256GCM', iv: enc.iv },
        comp: env.comp,
    };
}

function headerAad(header) {
    return encoder.encode(JSON.stringify(header));
}

async function deriveKey(password, salt, { m, t, p }) {
    const raw = await argon2id({
        password,
        salt,
        parallelism: p,
        iterations: t,
        memorySize: m,
        hashLength: 32,
        outputType: 'binary',
    });
    try {
        return await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    } finally {
        raw.fill(0);
    }
}

async function aesDecrypt(key, iv, aad, ct) {
    try {
        return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, ct));
    } catch {
        // GCM authentication failure: wrong password or modified data — indistinguishable by design.
        throw new CryptoError('WRONG_PASSWORD', 'Wrong password or corrupted backup.');
    }
}

function parseJson(text) {
    try {
        return JSON.parse(text);
    } catch {
        throw new CryptoError('BAD_FORMAT', 'Decrypted backup is not valid JSON.');
    }
}

async function gzip(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function gunzip(bytes) {
    try {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        return new Uint8Array(await new Response(stream).arrayBuffer());
    } catch {
        throw new CryptoError('BAD_FORMAT', 'Decrypted backup could not be decompressed.');
    }
}

export function bytesToBase64(bytes) {
    let binary = '';
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK)
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    return btoa(binary);
}

export function base64ToBytes(base64) {
    if (typeof base64 !== 'string')
        throw new CryptoError('BAD_FORMAT', 'Backup is damaged (missing data).');
    try {
        return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    } catch {
        throw new CryptoError('BAD_FORMAT', 'Backup is damaged (invalid base64).');
    }
}
