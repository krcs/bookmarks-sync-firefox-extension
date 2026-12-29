// Minimal in-memory stand-in for the WebExtension APIs used by the extension.
// flavor 'firefox': browser.*, fixed root ids, separators, `type` field.
// flavor 'chrome' : chrome.*, ids "0"/"1"/"2", folderType, no separators, rejects unknown `type`.
export function createMockBrowser({ flavor = 'firefox' } = {}) {
    const chrome = flavor === 'chrome';
    let seq = 100;
    const nodes = new Map();
    const add = (node) => { nodes.set(node.id, node); return node; };
    const rootId = chrome ? '0' : 'root________';
    add({ id: rootId, title: '', kind: 'folder', parentId: undefined, children: [] });
    const roots = chrome
        ? [['1', 'Bookmarks bar', 'bookmarks-bar'], ['2', 'Other bookmarks', 'other'], ['3', 'Mobile bookmarks', 'mobile']]
        : [['menu________', 'Bookmarks Menu'], ['toolbar_____', 'Bookmarks Toolbar'], ['unfiled_____', 'Other Bookmarks']];
    for (const [id, title, folderType] of roots) {
        add({ id, title, kind: 'folder', parentId: rootId, children: [], folderType });
        nodes.get(rootId).children.push(id);
    }
    const toolbarId = chrome ? '1' : 'toolbar_____';
    const otherId = chrome ? '2' : 'unfiled_____';

    const snapshot = (id, deep = true) => {
        const n = nodes.get(id);
        const out = { id: n.id, parentId: n.parentId, title: n.title, dateAdded: 1 };
        if (!chrome) out.type = n.kind;
        if (chrome && n.folderType) { out.folderType = n.folderType; out.syncing = false; }
        if (n.url !== undefined) out.url = n.url;
        if (n.kind === 'folder' && deep) out.children = n.children.map((c) => snapshot(c));
        return out;
    };
    const detach = (id) => {
        const n = nodes.get(id);
        const p = nodes.get(n.parentId);
        p.children.splice(p.children.indexOf(id), 1);
    };
    const drop = (id) => { const n = nodes.get(id); (n.children || []).forEach(drop); nodes.delete(id); };
    const listeners = [];
    const storage = {};
    const session = {};
    const state = { failOn: null, calls: 0, seeding: false };

    const bookmarks = {
        async getTree() { return [snapshot(rootId)]; },
        async getSubTree(id) { if (!nodes.has(id)) throw new Error('not found'); return [snapshot(id)]; },
        async getChildren(id) { return nodes.get(id).children.map((c) => snapshot(c, false)); },
        async create(details) {
            const { parentId, title = '', url, type, index } = details;
            state.calls++;
            if (state.failOn && state.failOn(state.calls)) throw new Error('simulated crash');
            if (chrome && 'type' in details) throw new Error("Unexpected property: 'type'.");
            if (!state.seeding && url !== undefined && /^(place|about|chrome):/.test(url)) throw new Error(`Invalid url ${url}`);
            if (parentId === rootId) throw new Error("Can't modify the root bookmark folders.");
            const kind = type ?? (url !== undefined ? 'bookmark' : 'folder');
            const node = add({ id: `n${seq++}`, parentId, title, kind, children: kind === 'folder' ? [] : undefined });
            if (kind === 'bookmark') node.url = url;
            const p = nodes.get(parentId);
            p.children.splice(index ?? p.children.length, 0, node.id);
            return snapshot(node.id);
        },
        async move(id, { parentId, index }) {
            detach(id);
            const p = nodes.get(parentId);
            p.children.splice(index ?? p.children.length, 0, id);
            nodes.get(id).parentId = parentId;
        },
        async removeTree(id) { detach(id); drop(id); },
    };

    const area = (obj) => ({
        async get(keys) {
            const list = keys === undefined || keys === null ? Object.keys(obj) : [].concat(keys);
            const o = {};
            for (const k of list) if (k in obj) o[k] = structuredClone(obj[k]);
            return o;
        },
        async set(v) { Object.assign(obj, structuredClone(v)); },
        async remove(k) { for (const key of [].concat(k)) delete obj[key]; },
    });

    const api = {
        bookmarks,
        storage: { local: area(storage), session: area(session) },
        runtime: {
            id: 'ext@test',
            getURL: (p) => `${chrome ? 'chrome-extension' : 'moz-extension'}://abc/${p}`,
            onMessage: { addListener: (fn) => listeners.push(fn) },
        },
    };

    // Deliver a message the way both browsers do: listener gets sendResponse, returns true to answer async.
    const send = (msg, sender = { id: 'ext@test' }) => new Promise((resolve) => {
        const keepOpen = listeners[0](msg, sender, resolve);
        if (keepOpen !== true) resolve(undefined);
    });

    return { api, nodes, state, storage, session, listeners, send, toolbarId, otherId, chrome };
}

// In-memory Worker imitation.
export function createMockServer(token = 'secret-token') {
    const kv = new Map();
    const log = [];
    async function fetch(url, init = {}) {
        const u = new URL(url);
        log.push({ method: init.method, path: u.pathname, body: init.body });
        if (init.headers?.Authorization !== `Bearer ${token}`) return new Response('unauthorized', { status: 401 });
        const [, action, id] = u.pathname.split('/');
        if (action === 'get' && init.method === 'GET') {
            const v = kv.get(decodeURIComponent(id));
            return v === undefined ? new Response('not found', { status: 404 }) : new Response(v, { status: 200 });
        }
        if (action === 'save' && init.method === 'POST') {
            kv.set(decodeURIComponent(id), init.body);
            return new Response('ok', { status: 200 });
        }
        return new Response('bad', { status: 400 });
    }
    return { fetch, kv, log };
}
