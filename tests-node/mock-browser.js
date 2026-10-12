// Minimal in-memory stand-in for the WebExtension APIs used by the extension.
export function createMockBrowser() {
    let seq = 100;
    const nodes = new Map();
    const add = (node) => { nodes.set(node.id, node); return node; };
    add({ id: 'root________', title: '', type: 'folder', parentId: undefined, children: [] });
    for (const [id, title] of [['menu________', 'Bookmarks Menu'], ['toolbar_____', 'Bookmarks Toolbar'], ['unfiled_____', 'Other Bookmarks']]) {
        add({ id, title, type: 'folder', parentId: 'root________', children: [] });
        nodes.get('root________').children.push(id);
    }
    const snapshot = (id) => {
        const n = nodes.get(id);
        const out = { id: n.id, parentId: n.parentId, title: n.title, type: n.type, dateAdded: 1 };
        if (n.url !== undefined) out.url = n.url;
        if (n.type === 'folder') out.children = n.children.map(snapshot);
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
    const state = { failOn: null, calls: 0 };

    const bookmarks = {
        async getSubTree(id) { if (!nodes.has(id)) throw new Error('not found'); return [snapshot(id)]; },
        async getChildren(id) { return nodes.get(id).children.map((c) => { const s = snapshot(c); delete s.children; return s; }); },
        async create({ parentId, title = '', url, type, index }) {
            state.calls++;
            if (state.failOn && state.failOn(state.calls)) throw new Error('simulated crash');
            if (!state.seeding && url !== undefined && /^(place|about|chrome):/.test(url)) throw new Error(`Invalid url ${url}`);
            const kind = type ?? (url !== undefined ? 'bookmark' : 'folder');
            const node = add({ id: `n${seq++}`, parentId, title, type: kind, children: kind === 'folder' ? [] : undefined });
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

    const browser = {
        bookmarks,
        storage: { local: {
            async get(keys) { const o = {}; for (const k of keys ?? Object.keys(storage)) if (k in storage) o[k] = storage[k]; return o; },
            async set(v) { Object.assign(storage, v); },
        } },
        runtime: {
            id: 'ext@test',
            onMessage: { addListener: (fn) => listeners.push(fn) },
            send: (msg) => listeners[0](msg, { id: 'ext@test' }),
        },
    };
    return { browser, nodes, snapshot, state, storage, listeners };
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
