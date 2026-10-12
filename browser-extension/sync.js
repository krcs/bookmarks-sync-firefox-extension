// Server communication and bookmark tree handling.

export const TOOLBAR_ID = 'toolbar_____';
export const OTHER_ID = 'unfiled_____';
export const STAGING_TITLE = 'Bookmarks-Sync: import in progress';

const REQUEST_TIMEOUT_MS = 30000;

export class SyncError extends Error {
    constructor(code, message) {
        super(message);
        this.code = code;
    }
}

// ---------------------------------------------------------------- server

function endpoint(config, action) {
    return `${config.server}/${action}/${encodeURIComponent(config.id)}`;
}

async function request(url, init) {
    try {
        return await fetch(url, {
            cache: 'no-store',
            credentials: 'omit',
            redirect: 'follow',
            referrerPolicy: 'no-referrer',
            signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            ...init,
        });
    } catch (err) {
        if (err?.name === 'TimeoutError')
            throw new SyncError('NETWORK', 'The server did not answer within 30 seconds.');
        throw new SyncError('NETWORK', `Cannot reach the server (${err?.message || err}).`);
    }
}

async function httpError(response) {
    let detail = '';
    try { detail = (await response.text()).slice(0, 200).trim(); } catch { /* ignore */ }
    const hint = response.status === 401 || response.status === 403 ? ' — check the token in settings' : '';
    return new SyncError('HTTP', `Server error ${response.status}${hint}${detail ? `: ${detail}` : ''}`);
}

/** Download the stored envelope. Returns null when nothing is stored for this Id. */
export async function fetchBackup(config) {
    const response = await request(endpoint(config, 'get'), {
        method: 'GET',
        headers: { Authorization: `Bearer ${config.token}` },
    });
    if (response.status === 404)
        return null;
    if (!response.ok)
        throw await httpError(response);

    const text = (await response.text()).trim();
    if (text === '' || text === 'null')
        return null;
    try {
        return JSON.parse(text);
    } catch {
        throw new SyncError('BAD_RESPONSE', 'The server response is not JSON.');
    }
}

/** Upload an envelope; throws unless the server confirms with 2xx. */
export async function uploadBackup(config, envelope) {
    if (!envelope || typeof envelope.ct !== 'string')
        throw new SyncError('INTERNAL', 'Refusing to upload an empty backup.');
    const response = await request(endpoint(config, 'save'), {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${config.token}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(envelope),
    });
    if (!response.ok)
        throw await httpError(response);
}

// ---------------------------------------------------------------- bookmarks

/** Keep only what is needed to rebuild the tree. */
export function serializeNode(node) {
    if (node.type === 'separator')
        return { type: 'separator' };
    if (typeof node.url === 'string')
        return { title: node.title ?? '', url: node.url };
    return { title: node.title ?? '', children: (node.children ?? []).map(serializeNode) };
}

export function countBookmarks(node) {
    if (!node || node.type === 'separator')
        return 0;
    if (typeof node.url === 'string')
        return 1;
    return (node.children ?? []).reduce((sum, child) => sum + countBookmarks(child), 0);
}

export async function readToolbar() {
    const [root] = await browser.bookmarks.getSubTree(TOOLBAR_ID);
    return serializeNode(root);
}

async function createNode(node, parentId, stats) {
    if (!node || typeof node !== 'object')
        return;
    try {
        if (node.type === 'separator') {
            await browser.bookmarks.create({ parentId, type: 'separator' });
        } else if (typeof node.url === 'string') {
            await browser.bookmarks.create({ parentId, title: String(node.title ?? ''), url: node.url });
            stats.created++;
        } else {
            const folder = await browser.bookmarks.create({ parentId, title: String(node.title ?? ''), type: 'folder' });
            for (const child of Array.isArray(node.children) ? node.children : [])
                await createNode(child, folder.id, stats);
        }
    } catch (err) {
        // e.g. place:, about: or other URLs Firefox refuses to bookmark via the API
        const skipped = Math.max(1, countBookmarks(node));
        stats.skipped += skipped;
        if (stats.examples.length < 3)
            stats.examples.push(`${node.title || node.url || 'item'}: ${err?.message || err}`);
    }
}

async function findChildFolders(parentId, title) {
    const children = await browser.bookmarks.getChildren(parentId);
    return children.filter((c) => c.type === 'folder' && c.title === title);
}

/**
 * Replace the toolbar with the given tree without ever leaving it half-filled:
 *  1. build the new tree in a temporary folder under Other Bookmarks,
 *  2. only when that succeeded, remove the current toolbar items,
 *  3. move the new items into the toolbar and drop the temporary folder.
 * If step 1 fails, the temporary folder is removed and the toolbar is untouched.
 */
export async function replaceToolbar(root) {
    const stats = { created: 0, skipped: 0, examples: [] };

    for (const leftover of await findChildFolders(OTHER_ID, STAGING_TITLE))
        await browser.bookmarks.removeTree(leftover.id);

    const staging = await browser.bookmarks.create({ parentId: OTHER_ID, title: STAGING_TITLE, type: 'folder' });
    try {
        for (const child of Array.isArray(root.children) ? root.children : [])
            await createNode(child, staging.id, stats);
    } catch (err) {
        await browser.bookmarks.removeTree(staging.id).catch(() => {});
        throw err;
    }

    for (const old of await browser.bookmarks.getChildren(TOOLBAR_ID))
        await browser.bookmarks.removeTree(old.id);

    const staged = await browser.bookmarks.getChildren(staging.id);
    for (let i = 0; i < staged.length; i++)
        await browser.bookmarks.move(staged[i].id, { parentId: TOOLBAR_ID, index: i });

    await browser.bookmarks.removeTree(staging.id);
    return stats;
}
