import { ext } from '../browser-api.js';
import { passwordStrength } from '../config.js';

const $ = (id) => document.getElementById(id);

const el = {
    profile: $('profile'),
    notConfigured: $('notConfigured'),
    main: $('main'),
    password: $('password'),
    newPassword: $('newPassword'),
    confirmRow: $('confirmRow'),
    confirm: $('confirm'),
    strength: $('strength'),
    actions: $('actions'),
    saveBtn: $('saveBtn'),
    loadBtn: $('loadBtn'),
    loadConfirm: $('loadConfirm'),
    loadSummary: $('loadSummary'),
    replaceBtn: $('replaceBtn'),
    cancelBtn: $('cancelBtn'),
    status: $('status'),
};

let pendingNonce = null;

function setStatus(text, kind = '') {
    el.status.textContent = text;
    el.status.className = `status ${kind}`;
}

function setBusy(busy) {
    for (const b of [el.saveBtn, el.loadBtn, el.replaceBtn, el.cancelBtn])
        b.disabled = busy;
    el.password.disabled = busy;
    el.confirm.disabled = busy;
    el.newPassword.disabled = busy;
}

async function send(message) {
    try {
        const response = await ext.runtime.sendMessage(message);
        return response ?? { ok: false, message: 'No response from the extension.' };
    } catch (err) {
        return { ok: false, message: err?.message || String(err) };
    }
}

function showConfirm(show) {
    el.confirmRow.hidden = !show;
    if (!show) {
        el.confirm.value = '';
        el.strength.textContent = '';
    }
    updateStrength();
}

function updateStrength() {
    if (el.confirmRow.hidden)
        return;
    const pw = el.password.value;
    if (!pw) {
        el.strength.textContent = '';
        return;
    }
    const s = passwordStrength(pw);
    let text = s.text;
    if (el.confirm.value && el.confirm.value !== pw)
        text += ' Passwords do not match.';
    el.strength.textContent = text;
    el.strength.className = `hint ${s.level}`;
}

function clearSecrets() {
    el.password.value = '';
    el.confirm.value = '';
    el.newPassword.checked = false;
    showConfirm(false);
}

function showLoadConfirm(show) {
    el.loadConfirm.hidden = !show;
    el.actions.hidden = show;
    if (!show)
        pendingNonce = null;
}

function formatDate(iso) {
    if (!iso)
        return 'an unknown date';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

// ------------------------------------------------------------------ actions

async function onSave() {
    setBusy(true);
    setStatus(el.confirmRow.hidden ? 'Checking password and encrypting…' : 'Encrypting…', 'busy');

    const response = await send({
        command: 'save',
        password: el.password.value,
        newPassword: el.newPassword.checked,
        confirm: el.confirmRow.hidden ? '' : el.confirm.value,
    });
    setBusy(false);

    if (response.ok) {
        clearSecrets();
        setStatus(response.message, 'ok');
        return;
    }
    if (response.code === 'NEEDS_CONFIRM' || response.code === 'CONFIRM_MISMATCH' || response.code === 'WEAK_PASSWORD') {
        showConfirm(true);
        el.confirm.focus();
    } else if (response.code === 'NO_PASSWORD') {
        el.password.focus();
    }
    setStatus(response.message, 'error');
}

async function onLoad() {
    setBusy(true);
    setStatus('Downloading and decrypting…', 'busy');
    const response = await send({ command: 'preview', password: el.password.value });
    setBusy(false);

    if (!response.ok) {
        setStatus(response.message, 'error');
        if (response.code === 'NO_PASSWORD' || response.code === 'WRONG_PASSWORD')
            el.password.focus();
        return;
    }

    pendingNonce = response.nonce;
    el.loadSummary.textContent =
        `Backup from ${formatDate(response.savedAt)} with ${response.count} bookmarks. ` +
        `Replace the ${response.localCount} bookmarks currently in the toolbar?`;
    showLoadConfirm(true);
    setStatus('');
    el.replaceBtn.focus();
}

async function onReplace() {
    setBusy(true);
    setStatus('Importing…', 'busy');
    const response = await send({ command: 'confirmLoad', nonce: pendingNonce });
    setBusy(false);
    showLoadConfirm(false);

    if (response.ok) {
        clearSecrets();
        setStatus(response.message, response.skipped ? 'error' : 'ok');
    } else {
        setStatus(response.message, 'error');
    }
}

async function onCancel() {
    await send({ command: 'cancelLoad' });
    showLoadConfirm(false);
    setStatus('Load cancelled.');
}

// ------------------------------------------------------------------ init

function openSettings() {
    ext.runtime.openOptionsPage();
    window.close();
}

document.addEventListener('DOMContentLoaded', async () => {
    $('settingsBtn').addEventListener('click', openSettings);
    $('openSettingsBtn').addEventListener('click', openSettings);

    for (const btn of document.querySelectorAll('button.reveal')) {
        btn.addEventListener('click', () => {
            const input = $(btn.dataset.target);
            const show = input.type === 'password';
            input.type = show ? 'text' : 'password';
            el.confirm.type = input.type;
            btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
        });
    }

    el.newPassword.addEventListener('change', () => showConfirm(el.newPassword.checked));
    el.password.addEventListener('input', updateStrength);
    el.confirm.addEventListener('input', updateStrength);
    el.confirm.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') onSave();
    });
    el.saveBtn.addEventListener('click', onSave);
    el.loadBtn.addEventListener('click', onLoad);
    el.replaceBtn.addEventListener('click', onReplace);
    el.cancelBtn.addEventListener('click', onCancel);

    const state = await send({ command: 'status' });
    if (!state.ok || !state.configured) {
        el.profile.textContent = 'Not configured';
        el.notConfigured.hidden = false;
        return;
    }
    el.profile.textContent = `Id: ${state.id} · ${state.server}`;
    el.main.hidden = false;
    el.password.focus();
    if (state.busy) {
        setBusy(true);
        setStatus('An operation is still running in the background…', 'busy');
        const poll = setInterval(async () => {
            const s = await send({ command: 'status' });
            if (!s.busy) {
                clearInterval(poll);
                setBusy(false);
                setStatus('The previous operation has finished.');
            }
        }, 1000);
    }
});
