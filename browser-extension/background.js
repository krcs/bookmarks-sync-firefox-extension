// Message router: the popup and the options page talk to this script only.
// The password arrives with each request, is used for one operation and is never stored.
// Runs as an event page in Firefox and as a service worker in Chromium browsers.

import { ext } from './browser-api.js';
import { loadConfig, validateConfig, MIN_PASSWORD_LENGTH, passwordStrength } from './config.js';
import { encryptBackup, decryptBackup, CryptoError } from './crypto.js';
import {
    fetchBackup, uploadBackup, readToolbar, replaceToolbar, countBookmarks, SyncError,
} from './sync.js';

const PREVIEW_TTL_MS = 2 * 60 * 1000;

let busy = false;

// Decrypted backup kept between "preview" and "confirm load" so Argon2 runs once.
// Holds bookmarks only (already plaintext in the browser), never the password or key.
// Chromium may stop the service worker while the user reads the preview, so it is also
// kept in storage.session (memory only, cleared when the browser closes).
const PENDING_KEY = 'pendingLoad';
let pendingMemory = null;

async function setPending(pending) {
    pendingMemory = pending;
    try {
        if (pending)
            await ext.storage.session.set({ [PENDING_KEY]: pending });
        else
            await ext.storage.session.remove(PENDING_KEY);
    } catch {
        // storage.session unavailable or over quota: the in-memory copy still works
        // as long as the background script stays alive.
    }
}

async function takePending() {
    let pending = pendingMemory;
    if (!pending) {
        try {
            pending = (await ext.storage.session.get(PENDING_KEY))[PENDING_KEY] ?? null;
        } catch {
            pending = null;
        }
    }
    await setPending(null);
    return pending;
}

class AppError extends Error {
    constructor(code, message, extra = {}) {
        super(message);
        this.code = code;
        Object.assign(this, extra);
    }
}

async function requireConfig() {
    const { ok, config } = await loadConfig();
    if (!ok)
        throw new AppError('NOT_CONFIGURED', 'Set the server address, Id and token in the extension settings first.');
    return config;
}

function requirePassword(password) {
    if (typeof password !== 'string' || password.length === 0)
        throw new AppError('NO_PASSWORD', 'Enter the password.');
}

// ------------------------------------------------------------------ commands

async function save({ password, newPassword = false, confirm = '' }) {
    const config = await requireConfig();
    requirePassword(password);

    const existing = await fetchBackup(config);

    if (existing && !newPassword) {
        // Make sure the password matches the backup we are about to overwrite.
        try {
            await decryptBackup(existing, password);
        } catch (err) {
            if (err.code === 'WRONG_PASSWORD')
                throw new AppError('WRONG_PASSWORD',
                    `The password does not match the backup stored for "${config.id}". ` +
                    'Tick "Set new password" to replace it with a new one.');
            throw new AppError('EXISTING_UNREADABLE',
                `The stored backup cannot be read (${err.message}). Tick "Set new password" to overwrite it.`);
        }
    } else {
        // First backup for this Id, or an explicit password change.
        if (!confirm)
            throw new AppError('NEEDS_CONFIRM', existing
                ? 'Confirm the new password.'
                : `No backup exists for "${config.id}" yet. Confirm the password to create it.`);
        if (confirm !== password)
            throw new AppError('CONFIRM_MISMATCH', 'The passwords do not match.');
        if (!passwordStrength(password).ok)
            throw new AppError('WEAK_PASSWORD', `Use at least ${MIN_PASSWORD_LENGTH} characters — a few random words work well.`);
    }

    const root = await readToolbar();
    const count = countBookmarks(root);
    const envelope = await encryptBackup({ savedAt: new Date().toISOString(), count, root }, password);
    await uploadBackup(config, envelope);
    await setPending(null);

    return { message: `Saved ${count} bookmarks to "${config.id}".` };
}

async function preview({ password }) {
    const config = await requireConfig();
    requirePassword(password);

    const envelope = await fetchBackup(config);
    if (!envelope)
        throw new AppError('NO_BACKUP', `No backup is stored for "${config.id}".`);

    const backup = await decryptBackup(envelope, password);
    const count = backup.count ?? countBookmarks(backup.root);
    const localCount = countBookmarks(await readToolbar());
    const nonce = crypto.randomUUID();
    await setPending({ nonce, id: config.id, root: backup.root, expires: Date.now() + PREVIEW_TTL_MS });

    return { nonce, savedAt: backup.savedAt, count, localCount };
}

async function confirmLoad({ nonce }) {
    const config = await requireConfig();
    const pending = await takePending();
    if (!pending || pending.nonce !== nonce || pending.id !== config.id || Date.now() > pending.expires)
        throw new AppError('PREVIEW_EXPIRED', 'The preview expired. Click Load again.');

    const stats = await replaceToolbar(pending.root);
    let message = `Loaded ${stats.created} bookmarks.`;
    if (stats.skipped)
        message += ` ${stats.skipped} skipped (${stats.examples.join('; ')}).`;
    if (stats.separators)
        message += ` ${stats.separators} separator${stats.separators === 1 ? '' : 's'} left out (not supported in this browser).`;
    return { message, skipped: stats.skipped };
}

async function cancelLoad() {
    await setPending(null);
    return { message: 'Cancelled.' };
}

async function testConnection({ settings }) {
    const { ok, errors, config } = validateConfig(settings);
    if (!ok)
        throw new AppError('INVALID_SETTINGS', Object.values(errors)[0]);
    const envelope = await fetchBackup(config);
    if (!envelope)
        return { message: `Connected. No backup is stored for "${config.id}" yet.` };
    if (envelope.v !== 2)
        return { message: `Connected. The backup stored for "${config.id}" is in an unsupported format; the next Save (with "Set new password") replaces it.` };
    return { message: `Connected. A backup exists for "${config.id}".` };
}

async function status() {
    const { ok, config } = await loadConfig();
    return { configured: ok, id: config.id, server: ok ? new URL(config.server).host : '', busy };
}

const COMMANDS = {
    save, preview, confirmLoad, cancelLoad, testConnection, status,
};
const EXCLUSIVE = new Set(['save', 'preview', 'confirmLoad', 'testConnection']);

async function handle(message) {
    const command = COMMANDS[message?.command];
    if (!command)
        throw new AppError('UNKNOWN_COMMAND', 'Unknown command.');
    if (!EXCLUSIVE.has(message.command))
        return command(message);
    if (busy)
        throw new AppError('BUSY', 'Another operation is still running.');
    busy = true;
    try {
        return await command(message);
    } finally {
        busy = false;
    }
}

function toResponse(err) {
    const known = err instanceof AppError || err instanceof CryptoError || err instanceof SyncError;
    if (!known)
        console.error(err);
    return {
        ok: false,
        code: err?.code || 'ERROR',
        message: known ? err.message : `Unexpected error: ${err?.message || err}`,
    };
}

// sendResponse + `return true` works in both Firefox and Chromium
// (Chromium does not use a Promise returned from the listener).
ext.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== ext.runtime.id)
        return false;
    handle(message)
        .then((result) => ({ ok: true, ...result }), toResponse)
        .then(sendResponse);
    return true;
});
