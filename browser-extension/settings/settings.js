import { ext } from '../browser-api.js';
import { validateConfig, saveConfig } from '../config.js';

const $ = (id) => document.getElementById(id);
const fields = { server: $('server'), id: $('identifier'), token: $('token') };
const statusEl = $('status');

function setStatus(text, kind = '') {
    statusEl.textContent = text;
    statusEl.className = `status ${kind}`;
}

function readForm() {
    return { server: fields.server.value, id: fields.id.value, token: fields.token.value };
}

function showErrors(errors) {
    for (const [name, input] of Object.entries(fields)) {
        const message = errors[name] ?? '';
        $(`${name}-error`).textContent = message;
        input.setAttribute('aria-invalid', message ? 'true' : 'false');
    }
}

// Keep the form disabled until the stored settings are in, so they cannot overwrite user input.
function setFormDisabled(disabled) {
    for (const el of $('form').elements) el.disabled = disabled;
}

setFormDisabled(true);
document.addEventListener('DOMContentLoaded', async () => {
    try {
        const stored = await ext.storage.local.get(['server', 'id', 'token']);
        fields.server.value = String(stored.server ?? '').trim();
        fields.id.value = stored.id ?? '';
        fields.token.value = stored.token ?? '';
    } catch (err) {
        setStatus(`Could not load settings: ${err?.message || err}`, 'error');
    } finally {
        setFormDisabled(false);
    }
});

$('form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
        const result = await saveConfig(readForm());
        showErrors(result.errors);
        if (result.ok) {
            fields.server.value = result.config.server;
            setStatus('Saved.', 'ok');
        } else {
            setStatus('Fix the highlighted fields.', 'error');
        }
    } catch (err) {
        setStatus(`Could not save: ${err?.message || err}`, 'error');
    }
});

$('testBtn').addEventListener('click', async () => {
    const settings = readForm();
    const { ok, errors } = validateConfig(settings);
    showErrors(errors);
    if (!ok) {
        setStatus('Fix the highlighted fields.', 'error');
        return;
    }
    const btn = $('testBtn');
    btn.disabled = true;
    setStatus('Connecting…', 'busy');
    try {
        const response = await ext.runtime.sendMessage({ command: 'testConnection', settings });
        setStatus(response.message, response.ok ? 'ok' : 'error');
    } catch (err) {
        setStatus(err?.message || String(err), 'error');
    } finally {
        btn.disabled = false;
    }
});

$('revealToken').addEventListener('click', (e) => {
    const show = fields.token.type === 'password';
    fields.token.type = show ? 'text' : 'password';
    e.currentTarget.setAttribute('aria-label', show ? 'Hide token' : 'Show token');
});
