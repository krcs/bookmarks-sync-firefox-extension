// Server communication and bookmark tree handling (Firefox and Chromium browsers).

import { ext, IS_GECKO } from './browser-api.js';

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

/**
 * Locate the toolbar ("Bookmarks bar") and "Other bookmarks" folders.
 * Firefox uses fixed ids; Chromium browsers use "1"/"2" and, since Chrome 134, mark them with
 * `folderType`. With account bookmarks enabled Chrome can have a synced and a local-only bar —
 * the synced one (what follows the user's account) is preferred.
 */
export async function resolveRoots() {
    if (IS_GECKO)
        return { toolbar: 'toolbar_____', other: 'unfiled_____', separators: true };

    const [root] = await ext.bookmarks.getTree();
    const top = root?.children ?? [];
    const ofType = (type) => top.filter((n) => n.folderType === type);

    const bars = ofType('bookmarks-bar');
    const bar = bars.find((n) => n.syncing) ?? bars[0] ?? top.find((n) => n.id === '1') ?? top[0];
    const others = ofType('other');
    const other = others.find((n) => n.syncing === bar?.syncing) ?? others[0]
        ?? top.find((n) => n.id === '2') ?? top[1];

    if (!bar || !other)
        throw new SyncError('NO_TOOLBAR', 'Cannot find the bookmarks bar in this browser.');
    return { toolbar: bar.id, other: other.id, separators: false };
}

export async function readToolbar() {
    const roots = await resolveRoots();
    const [root] = await ext.bookmarks.getSubTree(roots.toolbar);
    return serializeNode(root);
}

async function createNode(node, parentId, stats, roots) {
    if (!node || typeof node !== 'object')
        return;
    if (node.type === 'separator') {
        // Chromium has no bookmark separators.
        if (!roots.separators) {
            stats.separators++;
            return;
        }
    }
    try {
        if (node.type === 'separator') {
            await ext.bookmarks.create({ parentId, type: 'separator' });
        } else if (typeof node.url === 'string') {
            await ext.bookmarks.create({ parentId, title: String(node.title ?? ''), url: node.url });
            stats.created++;
        } else {
            // No url = folder in both browsers (Chromium rejects an explicit `type`).
            const folder = await ext.bookmarks.create({ parentId, title: String(node.title ?? '') });
            for (const child of Array.isArray(node.children) ? node.children : [])
                await createNode(child, folder.id, stats, roots);
        }
    } catch (err) {
        // e.g. place:/about: URLs, or URLs one browser accepts and the other refuses
        const skipped = Math.max(1, countBookmarks(node));
        stats.skipped += skipped;
        if (stats.examples.length < 3)
            stats.examples.push(`${node.title || node.url || 'item'}: ${err?.message || err}`);
    }
}

async function findChildFolders(parentId, title) {
    const children = await ext.bookmarks.getChildren(parentId);
    return children.filter((c) => c.url === undefined && c.type !== 'separator' && c.title === title);
}

/**
 * Replace the toolbar with the given tree without ever leaving it half-filled:
 *  1. build the new tree in a temporary folder under Other Bookmarks,
 *  2. only when that succeeded, remove the current toolbar items,
 *  3. move the new items into the toolbar and drop the temporary folder.
 * If step 1 fails, the temporary folder is removed and the toolbar is untouched.
 */
export async function replaceToolbar(root) {
    const roots = await resolveRoots();
    const stats = { created: 0, skipped: 0, separators: 0, examples: [] };

    for (const leftover of await findChildFolders(roots.other, STAGING_TITLE))
        await ext.bookmarks.removeTree(leftover.id);

    const staging = await ext.bookmarks.create({ parentId: roots.other, title: STAGING_TITLE });
    try {
        for (const child of Array.isArray(root.children) ? root.children : [])
            await createNode(child, staging.id, stats, roots);
    } catch (err) {
        await ext.bookmarks.removeTree(staging.id).catch(() => {});
        throw err;
    }

    for (const old of await ext.bookmarks.getChildren(roots.toolbar))
        await ext.bookmarks.removeTree(old.id);

    const staged = await ext.bookmarks.getChildren(staging.id);
    for (let i = 0; i < staged.length; i++)
        await ext.bookmarks.move(staged[i].id, { parentId: roots.toolbar, index: i });

    await ext.bookmarks.removeTree(staging.id);
    return stats;
}
