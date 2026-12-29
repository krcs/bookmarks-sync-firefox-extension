// Settings shared by the background script, popup and options page.
// Only server address, Id and access token are stored. The password never is.

import { ext } from './browser-api.js';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);
const ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export const MIN_PASSWORD_LENGTH = 12;

/**
 * Validate and normalise raw settings.
 * @returns {{ ok: boolean, errors: Record<string,string>, config: {server:string,id:string,token:string} }}
 */
export function validateConfig(raw = {}) {
    const errors = {};
    const server = String(raw.server ?? '').trim().replace(/\/+$/, '');
    const id = String(raw.id ?? '').trim();
    const token = String(raw.token ?? '').trim();

    if (!server) {
        errors.server = 'Server address is required.';
    } else {
        let url = null;
        try { url = new URL(server); } catch { /* handled below */ }
        if (!url) {
            errors.server = 'Not a valid URL.';
        } else if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname))) {
            errors.server = 'Use https:// (http:// is allowed only for localhost).';
        } else if (url.search || url.hash || url.username || url.password) {
            errors.server = 'The address must not contain a query, fragment or credentials.';
        }
    }

    if (!id)
        errors.id = 'Id is required.';
    else if (!ID_PATTERN.test(id))
        errors.id = 'Use 1-64 characters: letters, digits, dot, dash or underscore.';

    if (!token)
        errors.token = 'Token is required.';
    else if (/\s/.test(token))
        errors.token = 'Token must not contain spaces or line breaks.';

    return { ok: Object.keys(errors).length === 0, errors, config: { server, id, token } };
}

export async function loadConfig() {
    const stored = await ext.storage.local.get(['server', 'id', 'token']);
    return validateConfig(stored);
}

export async function saveConfig(raw) {
    const result = validateConfig(raw);
    if (result.ok)
        await ext.storage.local.set(result.config);
    return result;
}

/** Rough password strength hint for new passwords (not a substitute for a real passphrase). */
export function passwordStrength(password) {
    const length = [...password].length;
    if (length < MIN_PASSWORD_LENGTH)
        return { ok: false, level: 'weak', text: `Too short — at least ${MIN_PASSWORD_LENGTH} characters.` };
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter((r) => r.test(password)).length;
    if (length >= 20 || (length >= 16 && classes >= 3))
        return { ok: true, level: 'strong', text: 'Strong.' };
    return { ok: true, level: 'fair', text: 'Acceptable — a longer passphrase is stronger.' };
}
