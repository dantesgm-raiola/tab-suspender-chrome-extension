/**
 * Domain Tab Grouper - background service worker
 *
 * - Every http(s) tab is keyed by its registrable domain ("*.x.x"):
 *   a.b.example.com -> example.com, foo.bbc.co.uk -> bbc.co.uk.
 * - Raw IP hosts (1.2.3.4:8080, [::1]:3000) and localhost go to one special group.
 * - Tab Suspender integration: suspended tabs
 *   (chrome-extension://<id>/suspended.html?url=<original>&title=...) are keyed
 *   by the ORIGINAL url, so suspending or restoring a tab never moves it.
 * - Merge windows: every tab lives in one main window. Tabs opened or found in
 *   other windows are moved there. A tab you drag out yourself stays out until
 *   the next manual "Regroup & merge".
 * - Tabs sitting in the wrong group (old groups, groups from before a settings
 *   change) are moved to the group that matches their domain.
 * - Nesting: Chrome has no nested tab groups, so nesting is programmed on top:
 *     headers mode - each parent ("Work", "Work/Infra") gets a header group
 *       holding one small folder tab. Children are kept right after their
 *       header, collapsing a header collapses everything under it, and the
 *       folder tab lists its children.
 *     titles mode - no header tabs; children are titled "Work › Infra › x.com".
 */

const DEFAULTS = {
    enabled: true,
    minTabs: 1,                 // tabs needed before a new domain group is created (1 = every tab)
    mergeWindows: true,         // keep every tab in a single window
    respectManualGroups: false, // true: never take tabs out of groups you made by hand
    nesting: 'headers',         // 'headers' | 'titles'
    ipGroupName: 'IPs',
    ipGroupColor: 'grey',
    parents: [],                // [{ name: 'Work/Infra', color, members: ['gitlab.com', 'ip'] }]
    excluded: [],               // domains never grouped
    accordion: true,            // only the active tab's group stays open; the rest collapse/fold
    catchAll: 'Other',          // supergroup for domains without one ('' = none)
    linkTabs: true              // tabs opened from a tab stay visible; closing returns to the opener
};

const COLORS = ['blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
const SEP = ' › ';
const IP_KEY = 'ip';
const FOLDER_URL = chrome.runtime.getURL('folder.html');

// Second-level public suffixes where the registrable domain has 3 labels.
const MULTI_SUFFIXES = new Set([
    'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'ltd.uk', 'plc.uk',
    'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
    'co.nz', 'org.nz', 'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'co.kr', 'or.kr',
    'com.br', 'net.br', 'org.br', 'gov.br', 'com.mx', 'org.mx', 'gob.mx',
    'com.ar', 'com.es', 'org.es', 'gob.es', 'nom.es', 'edu.es',
    'com.cn', 'net.cn', 'org.cn', 'com.tw', 'com.hk', 'com.sg', 'com.tr',
    'co.in', 'net.in', 'org.in', 'co.za', 'co.il', 'com.pl', 'com.ua',
    'github.io', 'gitlab.io', 'herokuapp.com', 'vercel.app', 'netlify.app',
    'pages.dev', 'workers.dev', 'web.app', 'firebaseapp.com', 'blogspot.com',
    'azurewebsites.net', 'cloudfront.net', 'amazonaws.com'
]);

let settings = { ...DEFAULTS };
const ready = chrome.storage.sync.get('grouperSettings').then(async r => {
    const stored = r.grouperSettings || {};
    // v2: single-tab groups became the default; move old saved settings over once.
    if (stored.minTabs !== undefined && !stored.schema) {
        stored.minTabs = 1;
        stored.schema = 2;
        await chrome.storage.sync.set({ grouperSettings: stored });
    }
    settings = { ...DEFAULTS, ...stored };
});
chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.grouperSettings) {
        settings = { ...DEFAULTS, ...(changes.grouperSettings.newValue || {}) };
        buildContextMenu();
    }
});

// ---------------------------------------------------------------- url -> key

const rawUrl = tab => tab.pendingUrl || tab.url || '';

/**
 * The url the tab really represents. Tab Suspender pages look like
 * chrome-extension://<id>/suspended.html?url=<encoded original>&title=...;
 * Great/Marvellous Suspender put it in the hash as uri=.
 */
function effectiveUrl(tab) {
    const raw = rawUrl(tab);
    if (raw.startsWith('chrome-extension://') && /suspend/i.test(raw)) {
        try {
            const u = new URL(raw);
            const hash = new URLSearchParams(u.hash.slice(1));
            const inner = u.searchParams.get('url') || u.searchParams.get('uri') ||
                hash.get('uri') || hash.get('url');
            if (inner) return inner;
        } catch { /* fall through */ }
    }
    return raw;
}

function isIpHost(host) {
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith('[') ||
        host === 'localhost' || host.endsWith('.localhost');
}

/** 'example.com', 'ip', or null when the tab should not be grouped. */
function keyForUrl(url) {
    let u;
    try { u = new URL(url); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return null;
    if (isIpHost(host)) return IP_KEY;
    const labels = host.split('.');
    if (labels.length <= 2) return host;
    const lastTwo = labels.slice(-2).join('.');
    return MULTI_SUFFIXES.has(lastTwo) ? labels.slice(-3).join('.') : lastTwo;
}

const keyOf = tab => keyForUrl(effectiveUrl(tab));

// ---------------------------------------------------------------- folder (header) tabs

const isFolderTab = tab => rawUrl(tab).startsWith(FOLDER_URL);
function folderPathOf(tab) {
    try { return new URL(rawUrl(tab)).searchParams.get('path') || ''; } catch { return ''; }
}
const folderUrl = path => FOLDER_URL + '?path=' + encodeURIComponent(path);

// ---------------------------------------------------------------- parents / nesting

const pathParts = name => String(name).split('/').map(s => s.trim()).filter(Boolean);
const normPath = name => pathParts(name).join('/');
const leaf = path => pathParts(path).slice(-1)[0] || path;
/** 'Work/Infra' -> ['Work', 'Work/Infra'] */
const ancestry = path => pathParts(path).map((_, i, a) => a.slice(0, i + 1).join('/'));
const isUnder = (path, root) => path === root || path.startsWith(root + '/');

function parentPathFor(key) {
    const p = settings.parents.find(q =>
        (q.members || []).some(m => m === key || (m !== IP_KEY && key.endsWith('.' + m))));
    if (p) return normPath(p.name);
    // Domains without a supergroup share a catch-all one, so they fold away too.
    return settings.nesting === 'headers' && settings.catchAll ? normPath(settings.catchAll) : null;
}

function hashColor(key) {
    let h = 0;
    for (const c of key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
    return COLORS[h % COLORS.length];
}

/** Own color, else the nearest ancestor's ("Work/Infra" inherits "Work"). */
function colorForPath(path) {
    const chain = ancestry(path).reverse();
    for (const a of chain) {
        const p = settings.parents.find(q => normPath(q.name) === a && q.color);
        if (p) return p.color;
    }
    return hashColor(chain[chain.length - 1] || path);
}

function titleFor(key) {
    const base = key === IP_KEY ? settings.ipGroupName : key;
    const parent = parentPathFor(key);
    if (!parent || settings.nesting === 'headers') return base;
    return [...pathParts(parent), base].join(SEP);
}

function colorFor(key) {
    const parent = parentPathFor(key);
    const configured = parent && settings.parents.some(p => isUnder(parent, normPath(p.name)) || isUnder(normPath(p.name), parent));
    if (parent && configured) return colorForPath(parent);
    return key === IP_KEY ? settings.ipGroupColor : hashColor(key);
}

const headerTitle = (path, collapsed, n = 0) =>
    collapsed ? `▸ ${leaf(path)}${n ? ` (${n})` : ''}` : '▾ ' + leaf(path);

// ---------------------------------------------------------------- session state
// Survives service-worker restarts, cleared when the browser closes.
//   managed:    group ids we created (only matters with respectManualGroups)
//   userPlaced: tab ids the user dragged to another window (not merged back)
//   mainWindow: the window everything is merged into

async function getSet(name) {
    const r = await chrome.storage.session.get(name);
    return new Set(r[name] || []);
}
async function editSet(name, fn) {
    const s = await getSet(name);
    fn(s);
    await chrome.storage.session.set({ [name]: [...s] });
}
chrome.tabGroups.onRemoved.addListener(g => enqueue(() => editSet('managed', s => s.delete(g.id))));
chrome.tabs.onRemoved.addListener(id => enqueue(() => editSet('userPlaced', s => s.delete(id))));

// Tabs we move between windows ourselves; their onAttached is not a user drag.
const ourMoves = new Set();
function markOurs(ids) {
    ids.forEach(id => ourMoves.add(id));
    setTimeout(() => ids.forEach(id => ourMoves.delete(id)), 2000);
}
async function moveTabs(ids, windowId) {
    if (!ids.length) return;
    markOurs(ids);
    await chrome.tabs.move(ids, { windowId, index: -1 });
}

// ---------------------------------------------------------------- serial queue
// Everything runs one step at a time so events never interleave.

let queue = Promise.resolve();
// Chrome refuses tab edits while the user holds the mouse on the tab strip
// ("Tabs cannot be edited right now (user may be dragging a tab)"). Without a
// retry the whole step is lost and the tab stays ungrouped.
const BUSY = /cannot be edited right now|dragging a tab/i;
async function withRetry(fn, tries = 10) {
    for (let i = 0; ; i++) {
        try { return await fn(); } catch (e) {
            if (i >= tries || !BUSY.test(e?.message || '')) throw e;
            await new Promise(r => setTimeout(r, 150 * (i + 1)));
        }
    }
}
function enqueue(fn) {
    queue = queue.then(() => withRetry(fn)).catch(e => console.warn('grouper:', e?.message || e));
    return queue;
}

// ---------------------------------------------------------------- internal state
// Our own API calls fire the same events as the user's. We remember what we
// set, so those echoes are ignored and only real changes (diffs) do work.

const knownCollapsed = new Map(); // groupId -> collapsed state we last saw/set
const ourActivations = new Set(); // tab ids we activated ourselves
chrome.tabGroups.onRemoved.addListener(g => knownCollapsed.delete(g.id));

/** chrome.tabGroups.update that records the state, so its echo is ignored. */
function setGroup(gid, props) {
    if ('collapsed' in props) knownCollapsed.set(gid, props.collapsed);
    return chrome.tabGroups.update(gid, props).catch(() => {});
}
async function activate(tabId) {
    ourActivations.add(tabId);
    setTimeout(() => ourActivations.delete(tabId), 1000);
    await chrome.tabs.update(tabId, { active: true }).catch(() => {});
}

// ---------------------------------------------------------------- link tabs (opener chains)
// A tab opened from another tab (link click, ctrl/middle-click) remembers its
// opener. Until it is visited it is never hidden in a folded supergroup nor
// collapsed by the accordion. Closing the active tab returns to its opener,
// or the opener's opener if that one is gone too.

const openers = new Map();      // tabId -> openerTabId
const linkKeep = new Set();     // opened from a tab, not visited yet
const lastActive = new Map();   // windowId -> { id, prev, at }
const linkState = chrome.storage.session.get(['openers', 'linkKeep']).then(r => {
    for (const [k, v] of Object.entries(r.openers || {})) openers.set(+k, v);
    for (const id of r.linkKeep || []) linkKeep.add(id);
});
let linkSaveTimer = null;
function saveLinks() {
    clearTimeout(linkSaveTimer);
    linkSaveTimer = setTimeout(() => chrome.storage.session.set({
        openers: Object.fromEntries(openers), linkKeep: [...linkKeep]
    }), 200);
}
const keptOpen = id => settings.linkTabs && linkKeep.has(id);

// ---------------------------------------------------------------- recently opened (popup shortcuts)

const RECENT_MAX = 40; // remembered ids; the popup shows the 10 newest still open
// A tab counts as "opened" when it is created and every time it is viewed.
const touchRecent = id => enqueueRecent(list => [id, ...list.filter(x => x !== id)].slice(0, RECENT_MAX));
chrome.tabs.onCreated.addListener(tab => {
    if (tab.pinned || isFolderTab(tab)) return;
    touchRecent(tab.id);
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
    chrome.tabs.get(tabId).then(t => { if (!t.pinned && !isFolderTab(t)) touchRecent(tabId); }, () => {});
});
let recentChain = Promise.resolve();
function enqueueRecent(fn) {
    recentChain = recentChain.then(async () => {
        const { recentOpened = [] } = await chrome.storage.session.get('recentOpened');
        await chrome.storage.session.set({ recentOpened: fn(recentOpened) });
    }).catch(() => {});
    return recentChain;
}

async function recentTabs(limit = 10) {
    await recentChain;
    const { recentOpened = [] } = await chrome.storage.session.get('recentOpened');
    const out = [];
    for (const id of recentOpened) {
        if (out.length >= limit) break;
        let t;
        try { t = await chrome.tabs.get(id); } catch { continue; } // closed
        if (isFolderTab(t)) continue;
        const url = effectiveUrl(t);
        let title = t.title || url;
        if (url !== rawUrl(t)) { // suspended: use the original page's title
            try { title = new URL(rawUrl(t)).searchParams.get('title') || title; } catch { /* keep */ }
        }
        out.push({ id: t.id, windowId: t.windowId, title, url, active: t.active,
            suspended: url !== rawUrl(t) || t.discarded });
    }
    return out;
}

function noteOpener(tab) {
    if (tab.openerTabId == null || tab.pinned || openers.has(tab.id)) return;
    openers.set(tab.id, tab.openerTabId);
    if (!tab.active) linkKeep.add(tab.id); // a foreground tab is visible already
    saveLinks();
}
chrome.tabs.onCreated.addListener(tab => {
    noteOpener(tab);
    // The event's tab object doesn't always carry the opener yet; re-read it.
    if (tab.openerTabId == null) chrome.tabs.get(tab.id).then(noteOpener, () => {});
});

chrome.tabs.onRemoved.addListener(async (tabId, { windowId, isWindowClosing }) => {
    await linkState;
    const up = openers.get(tabId);
    openers.delete(tabId);
    linkKeep.delete(tabId);
    // Children of a closed tab now belong to its opener (the chain stays whole).
    for (const [child, op] of openers) if (op === tabId) up != null ? openers.set(child, up) : openers.delete(child);
    saveLinks();
    if (isWindowClosing || !settings.linkTabs || up == null) return;
    // Was it the active tab? Chrome may already have activated a neighbour.
    const a = lastActive.get(windowId);
    const wasActive = a && (a.id === tabId || (a.prev === tabId && Date.now() - a.at < 500));
    if (!wasActive) return;
    for (let id = up, hops = 0; id != null && hops < 50; id = openers.get(id), hops++) {
        try {
            const t = await chrome.tabs.get(id);
            if (t.windowId !== windowId) return;
            await chrome.tabs.update(id, { active: true });
            return;
        } catch { /* closed too: one more step back */ }
    }
});

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    const a = lastActive.get(windowId);
    lastActive.set(windowId, { id: tabId, prev: a?.id, at: Date.now() });
    if (linkKeep.delete(tabId)) saveLinks(); // visited: normal accordion rules from now on
});

// Layout is recomputed at most once per burst of events: requests coalesce
// into a single arrange() that runs after everything already queued.
const arrangePending = new Set();
function requestArrange(windowId) {
    if (arrangePending.has(windowId)) return;
    arrangePending.add(windowId);
    queue = queue.then(() => { arrangePending.delete(windowId); return withRetry(() => arrange(windowId)); })
        .catch(e => console.warn('grouper:', e?.message || e));
}

// ---------------------------------------------------------------- main window

/** The window `win`'s tabs are merged into, or null when not merging. */
async function mainWindowFor(win) {
    if (!settings.mergeWindows || win.type !== 'normal') return null;
    const slot = win.incognito ? 'mainWindowIncognito' : 'mainWindow';
    const stored = (await chrome.storage.session.get(slot))[slot];
    if (stored === win.id) return stored;
    if (stored != null && await chrome.windows.get(stored).then(() => true, () => false)) return stored;
    const all = (await chrome.windows.getAll({ windowTypes: ['normal'], populate: true }))
        .filter(w => w.incognito === win.incognito);
    // Pick the window with the most tabs; it moves the fewest tabs.
    const best = all.sort((a, b) => b.tabs.length - a.tabs.length)[0];
    if (!best) return null;
    await chrome.storage.session.set({ [slot]: best.id });
    return best.id;
}

// ---------------------------------------------------------------- custom groups
// A group the user made by hand is NEVER touched: no tab is taken out of it,
// it is never merged, folded, collapsed or reordered. A group counts as ours
// only if it is a supergroup header ("▸ x" / "▾ x" holding a folder tab), or
// its title is the domain title of one of its tabs. Decided from the title,
// so it still holds after a browser restart, when group ids change.

function isOurGroup(group, groupTabs) {
    if (!group) return false;
    const title = group.title || '';
    if (groupTabs.some(isFolderTab)) return true;
    if (!title) return false; // unnamed groups are always hand-made
    return groupTabs.some(t => {
        const k = keyOf(t);
        if (!k) return false;
        const base = k === IP_KEY ? settings.ipGroupName : k;
        return title === titleFor(k) || title === base || title.endsWith(SEP + base);
    });
}

/** Ids of the hand-made groups in a window, from one tabs/groups snapshot. */
function customGroupIds(tabs, groups) {
    const ids = new Set();
    for (const g of groups) if (!isOurGroup(g, tabs.filter(t => t.groupId === g.id))) ids.add(g.id);
    return ids;
}

async function inCustomGroup(tab) {
    if (tab.groupId === -1) return false;
    try {
        const [g, inside] = await Promise.all([chrome.tabGroups.get(tab.groupId), chrome.tabs.query({ groupId: tab.groupId })]);
        return !isOurGroup(g, inside);
    } catch { return false; }
}

// ---------------------------------------------------------------- backup of hand-made groups
// Every change to a hand-made group is snapshotted (title, color, tab urls),
// keeping the last snapshots, so a lost group can be rebuilt from the popup.

const BACKUP_MAX = 15;
let backupTimer = null;
function scheduleBackup() {
    clearTimeout(backupTimer);
    backupTimer = setTimeout(() => enqueue(backupCustomGroups), 3000);
}
async function backupCustomGroups() {
    const [tabs, groups] = await Promise.all([chrome.tabs.query({}), chrome.tabGroups.query({})]);
    const custom = customGroupIds(tabs, groups);
    const snap = groups.filter(g => custom.has(g.id)).map(g => ({
        title: g.title || '', color: g.color,
        urls: tabs.filter(t => t.groupId === g.id).sort((a, b) => a.index - b.index).map(effectiveUrl)
    })).filter(g => g.urls.length);
    if (!snap.length) return;
    const { customBackups = [] } = await chrome.storage.local.get('customBackups');
    if (customBackups[0] && JSON.stringify(customBackups[0].groups) === JSON.stringify(snap)) return;
    customBackups.unshift({ at: Date.now(), groups: snap });
    await chrome.storage.local.set({ customBackups: customBackups.slice(0, BACKUP_MAX) });
}
for (const ev of ['onCreated', 'onUpdated', 'onMoved']) chrome.tabGroups[ev].addListener(scheduleBackup);
ready.then(scheduleBackup); // first snapshot as soon as the worker starts
chrome.tabs.onUpdated.addListener((id, info) => { if ('groupId' in info) scheduleBackup(); });

/** Rebuild the hand-made groups of a backup from the tabs that are open. */
async function restoreCustomGroups(at) {
    const { customBackups = [] } = await chrome.storage.local.get('customBackups');
    const b = customBackups.find(x => x.at === at) || customBackups[0];
    if (!b) return { groups: 0, tabs: 0, missing: 0 };
    const [tabs, groups] = await Promise.all([chrome.tabs.query({}), chrome.tabGroups.query({})]);
    const custom = customGroupIds(tabs, groups);
    const used = new Set();
    let nGroups = 0, nTabs = 0, missing = 0;
    for (const g of b.groups) {
        const ids = [];
        for (const url of g.urls) {
            const t = tabs.find(x => !used.has(x.id) && !x.pinned && effectiveUrl(x) === url &&
                (x.groupId === -1 || !custom.has(x.groupId) || groups.find(q => q.id === x.groupId)?.title === g.title));
            if (!t) { missing++; continue; }
            used.add(t.id);
            ids.push(t);
        }
        if (!ids.length) continue;
        const win = ids[0].windowId;
        const same = ids.filter(t => t.windowId === win).map(t => t.id);
        const other = ids.filter(t => t.windowId !== win).map(t => t.id);
        if (other.length) { markOurs(other); await chrome.tabs.move(other, { windowId: win, index: -1 }); }
        const existing = groups.find(q => q.windowId === win && custom.has(q.id) && q.title === g.title);
        const gid = await chrome.tabs.group(existing ? { groupId: existing.id, tabIds: [...same, ...other] }
            : { tabIds: [...same, ...other], createProperties: { windowId: win } });
        await chrome.tabGroups.update(gid, { title: g.title, color: g.color });
        nGroups++; nTabs += ids.length;
    }
    return { groups: nGroups, tabs: nTabs, missing };
}

// ---------------------------------------------------------------- core: one tab

async function groupTab(tabId, { arrangeAfter = true } = {}) {
    await ready;
    if (!settings.enabled) return;
    let tab, win;
    try {
        tab = await chrome.tabs.get(tabId);
        win = await chrome.windows.get(tab.windowId);
    } catch { return; }
    if (win.type !== 'normal' || isFolderTab(tab)) return;

    const [managed, userPlaced] = await Promise.all([getSet('managed'), getSet('userPlaced')]);

    // 1. Merge windows: bring the tab into the main window.
    let moved = false;
    const main = await mainWindowFor(win);
    if (main && main !== tab.windowId && !userPlaced.has(tab.id)) {
        if (await inCustomGroup(tab)) {
            // Never pull one tab out of a hand-made group: move the whole group.
            const ids = (await chrome.tabs.query({ groupId: tab.groupId })).map(t => t.id);
            markOurs(ids);
            await chrome.tabGroups.move(tab.groupId, { windowId: main, index: -1 }).catch(() => {});
            return;
        }
        await moveTabs([tab.id], main);
        moved = true;
        tab = await chrome.tabs.get(tabId);
    }

    try {
        const key = keyOf(tab);
        if (!key || tab.pinned || settings.excluded.includes(key)) return;
        const title = titleFor(key);
        if (await inCustomGroup(tab)) return; // hand-made group: leave it alone

        // 1b. Its supergroup is folded: keep it hidden inside the folded header,
        //     unless it is the domain being looked at.
        const active = await activeTab(tab.windowId);
        const isOpen = tab.active || keptOpen(tab.id) || (active && keyOf(active) === key);
        const folded = isOpen ? null : await foldedHeaderFor(tab.windowId, key);
        if (folded !== null) {
            if (tab.groupId !== folded) await chrome.tabs.group({ groupId: folded, tabIds: [tab.id] });
            return;
        }

        // 2. Already in the right group (incl. suspend/restore): nothing to do.
        if (tab.groupId !== -1) {
            let current = null;
            try { current = await chrome.tabGroups.get(tab.groupId); } catch { /* gone */ }
            if (current && current.title === title) return;
        }

        // 3. Join the domain's group, or create it.
        const groups = await chrome.tabGroups.query({ windowId: tab.windowId, title });
        const custom = customGroupIds(await chrome.tabs.query({ windowId: tab.windowId }),
            await chrome.tabGroups.query({ windowId: tab.windowId }));
        const movable = gid => gid === -1 || !custom.has(gid);
        if (groups.length) {
            await chrome.tabs.group({ groupId: groups[0].id, tabIds: [tab.id] });
        } else {
            const all = await chrome.tabs.query({ windowId: tab.windowId, pinned: false });
            const mates = all.filter(t => !isFolderTab(t) && keyOf(t) === key &&
                (t.id === tab.id || movable(t.groupId)));
            if (key !== IP_KEY && mates.length < Math.max(1, settings.minTabs)) {
                // Too few for a group: at least get it out of the wrong one.
                if (tab.groupId !== -1 && movable(tab.groupId)) await chrome.tabs.ungroup(tab.id);
                return;
            }
            const groupId = await chrome.tabs.group({
                tabIds: mates.map(t => t.id), createProperties: { windowId: tab.windowId }
            });
            await editSet('managed', s => s.add(groupId));
            await setGroup(groupId, { title, color: colorFor(key), collapsed: false });
        }
        if (arrangeAfter) requestArrange(tab.windowId);
    } finally {
        if (moved) await follow(tab);
    }
}

/**
 * groupTab() for many tabs of one window at once (unfolding a big supergroup):
 * one snapshot, one chrome.tabs.group() call per domain instead of per tab.
 */
async function groupMany(windowId, tabIds) {
    if (!tabIds.length) return;
    const ids = new Set(tabIds);
    const [tabs, groups] = await Promise.all([chrome.tabs.query({ windowId }), chrome.tabGroups.query({ windowId })]);
    const managed = await getSet('managed');
    const custom = customGroupIds(tabs, groups);
    const active = tabs.find(t => t.active);
    const openKey = active && !isFolderTab(active) ? keyOf(active) : null;
    const byKey = new Map();
    for (const t of tabs) {
        if (!ids.has(t.id) || t.pinned || isFolderTab(t) || custom.has(t.groupId)) continue;
        const k = keyOf(t);
        if (!k || settings.excluded.includes(k)) continue;
        if (!byKey.has(k)) byKey.set(k, []);
        byKey.get(k).push(t.id);
    }
    for (const [key, list] of byKey) {
        const visible = list.filter(keptOpen);
        const hide = key === openKey ? [] : list.filter(id => !keptOpen(id));
        const folded = hide.length ? await foldedHeaderFor(windowId, key) : null;
        if (folded !== null) {
            await chrome.tabs.group({ groupId: folded, tabIds: hide });
            if (!visible.length) continue;
            list.splice(0, list.length, ...visible);
        }
        const title = titleFor(key);
        const g = groups.find(q => q.title === title);
        if (g) { await chrome.tabs.group({ groupId: g.id, tabIds: list }); continue; }
        const loose = tabs.filter(t => !ids.has(t.id) && t.groupId === -1 && !t.pinned && keyOf(t) === key).map(t => t.id);
        const all = [...list, ...loose];
        if (key !== IP_KEY && all.length < Math.max(1, settings.minTabs)) continue;
        const groupId = await chrome.tabs.group({ tabIds: all, createProperties: { windowId } });
        managed.add(groupId);
        groups.push({ id: groupId, title });
        await setGroup(groupId, { title, color: colorFor(key), collapsed: false });
    }
    await chrome.storage.session.set({ managed: [...managed] });
}

/** A tab the user is looking at was moved to the main window: go with it. */
async function follow(tab) {
    if (!tab.active) return;
    try {
        await activate(tab.id);
        await chrome.windows.update(tab.windowId, { focused: true });
    } catch { /* tab gone */ }
}

// ---------------------------------------------------------------- nesting: arrange a window

async function snapshot(windowId) {
    const [tabs, groups] = await Promise.all([
        chrome.tabs.query({ windowId }),
        chrome.tabGroups.query({ windowId })
    ]);
    const span = new Map(); // groupId -> { first, last }
    for (const t of tabs) {
        if (t.groupId === -1) continue;
        const s = span.get(t.groupId);
        if (!s) span.set(t.groupId, { first: t.index, last: t.index });
        else s.last = Math.max(s.last, t.index);
    }
    return { tabs, groups, span };
}

/** groupId -> header path, for header groups (the ones holding a folder tab). */
function headerGroups(tabs) {
    const map = new Map();
    for (const t of tabs) if (isFolderTab(t) && t.groupId !== -1) map.set(t.groupId, normPath(folderPathOf(t)));
    return map;
}

/** groupId -> domain key, for domain groups whose title matches a key. */
function domainGroups(tabs, groups) {
    const byId = new Map(groups.map(g => [g.id, g]));
    const map = new Map();
    for (const t of tabs) {
        if (t.groupId === -1 || map.has(t.groupId) || isFolderTab(t)) continue;
        const k = keyOf(t);
        if (k && byId.get(t.groupId)?.title === titleFor(k)) map.set(t.groupId, k);
    }
    return map;
}

/**
 * Lay out nested groups: header, its direct domain groups, then its
 * sub-parents (recursively), each top-level parent as one contiguous block.
 */
async function arrange(windowId) {
    let snap = await snapshot(windowId);
    const domains = domainGroups(snap.tabs, snap.groups);
    const pathOfGroup = new Map();
    for (const [gid, key] of domains) {
        const p = parentPathFor(key);
        if (p) pathOfGroup.set(gid, p);
    }
    const needed = new Set([...pathOfGroup.values()].flatMap(ancestry));
    const useHeaders = settings.nesting === 'headers';
    // Folded headers hold their children's tabs; keep them even with no child groups left.
    const collapsedIds = new Set(snap.groups.filter(g => g.collapsed).map(g => g.id));
    for (const [gid, p] of headerGroups(snap.tabs)) {
        if (collapsedIds.has(gid) && snap.tabs.some(t => t.groupId === gid && !isFolderTab(t))) {
            ancestry(p).forEach(a => needed.add(a));
        }
    }

    // Header tabs: one per needed path, none for anything else. Duplicates
    // (e.g. two windows merged) are folded into the first; headers that lost
    // their folder tab are dissolved. No tab inside them is ever closed.
    const keep = new Map(); // path -> header group id
    const release = [];     // tabs to put back into their domain groups
    const inGroup = gid => snap.tabs.filter(t => t.groupId === gid && !isFolderTab(t));
    for (const t of snap.tabs.filter(isFolderTab)) {
        const p = normPath(folderPathOf(t));
        const others = t.groupId === -1 ? [] : inGroup(t.groupId);
        if (useHeaders && needed.has(p) && t.groupId !== -1 && !keep.has(p)) {
            keep.set(p, t.groupId);
            continue;
        }
        if (useHeaders && keep.has(p) && others.length) {
            await chrome.tabs.group({ groupId: keep.get(p), tabIds: others.map(o => o.id) });
        } else {
            release.push(...others);
        }
        await chrome.tabs.remove(t.id).catch(() => {});
    }
    const folderGroups = new Set(snap.tabs.filter(isFolderTab).map(t => t.groupId));
    for (const g of snap.groups) {
        if (/^[▸▾] /.test(g.title || '') && !folderGroups.has(g.id)) release.push(...inGroup(g.id));
    }
    if (release.length) {
        await chrome.tabs.ungroup(release.map(t => t.id)).catch(() => {});
        await groupMany(windowId, release.map(t => t.id));
    }
    if (useHeaders) {
        for (const p of needed) {
            if (keep.has(p)) continue;
            const t = await chrome.tabs.create({ windowId, url: folderUrl(p), active: false, index: 0 });
            await chrome.tabs.group({ tabIds: [t.id], createProperties: { windowId } });
        }
    }

    snap = await snapshot(windowId);
    const headers = headerGroups(snap.tabs);
    const headerOf = new Map([...headers].map(([gid, p]) => [p, gid]));
    const byId = new Map(snap.groups.map(g => [g.id, g]));

    // Keep header titles/colors right. A folded (collapsed) header also holds
    // every tab of its subgroups; emptying it on expand is unfold()'s job, not
    // ours, because Chrome briefly expands it whenever a tab inside is activated.
    for (const [gid, p] of headers) {
        const g = byId.get(gid);
        const inside = snap.tabs.filter(t => t.groupId === gid && !isFolderTab(t));
        const want = { title: headerTitle(p, g.collapsed, inside.length), color: colorForPath(p) };
        if (g.title !== want.title || g.color !== want.color) await setGroup(gid, want);
    }

    // Canonical order, computed from settings only, never from where things
    // happen to sit, so the same tabs always produce the same layout:
    //   1. supergroups in the order they are listed in the settings (the
    //      catch-all one last), each as: header, its domain groups A→Z, then
    //      its sub-supergroups in settings order, recursively;
    //   2. domain groups without a supergroup, A→Z;
    //   3. anything else (hand-made groups, loose tabs) after that, untouched.
    await placeInOrder(windowId, canonicalOrder(snap));
}

/** Supergroup paths in settings order (ancestors before children), catch-all last. */
function orderedPaths() {
    const out = [];
    for (const p of settings.parents) for (const a of ancestry(normPath(p.name))) if (!out.includes(a)) out.push(a);
    const c = settings.catchAll && normPath(settings.catchAll);
    if (c && !out.includes(c)) out.push(c);
    return out;
}

function canonicalOrder(snap) {
    const headers = headerGroups(snap.tabs);
    const domains = domainGroups(snap.tabs, snap.groups);
    const titleOf = new Map(snap.groups.map(g => [g.id, g.title || '']));
    const byTitle = (a, b) => titleOf.get(a).localeCompare(titleOf.get(b));
    const headerOf = new Map([...headers].map(([gid, p]) => [p, gid]));

    const pathOfDomain = new Map();
    for (const [gid, key] of domains) pathOfDomain.set(gid, parentPathFor(key));
    const present = new Set([...headers.values(), ...[...pathOfDomain.values()].filter(Boolean)].flatMap(ancestry));
    const rank = orderedPaths();
    const rankOf = p => { const i = rank.indexOf(p); return i === -1 ? rank.length : i; };
    const byRank = (a, b) => rankOf(a) - rankOf(b) || a.localeCompare(b);

    const children = p => [...present]
        .filter(q => pathParts(q).length === pathParts(p).length + 1 && isUnder(q, p)).sort(byRank);
    const sequence = p => [
        headerOf.get(p),
        ...[...pathOfDomain].filter(([, q]) => q === p).map(([g]) => g).sort(byTitle),
        ...children(p).flatMap(sequence)
    ].filter(g => g !== undefined);

    const tops = [...present].filter(p => pathParts(p).length === 1).sort(byRank);
    const unparented = [...pathOfDomain].filter(([, q]) => !q).map(([g]) => g).sort(byTitle);
    return [...tops.flatMap(sequence), ...unparented];
}

/** Move groups so they appear exactly in `order`, right after the pinned tabs. */
async function placeInOrder(windowId, order) {
    // One snapshot, then the moves are simulated in memory: only groups that
    // are actually out of place cost an API call.
    const snap = await snapshot(windowId);
    let cursor = snap.tabs.filter(t => t.pinned).length;
    const rest = []; // unplaced blocks, left to right: group ids or 'tab:<id>'
    for (const t of snap.tabs) {
        if (t.pinned) continue;
        const id = t.groupId === -1 ? 'tab:' + t.id : t.groupId;
        if (rest[rest.length - 1] !== id) rest.push(id);
    }
    for (const gid of order) {
        const s = snap.span.get(gid);
        const i = rest.indexOf(gid);
        if (!s || i === -1) continue;
        // Everything not yet placed sits at or after cursor: always a move left.
        if (i !== 0) await chrome.tabGroups.move(gid, { index: cursor }).catch(() => {});
        rest.splice(i, 1);
        cursor += s.last - s.first + 1;
    }
}

// ---------------------------------------------------------------- folding supergroups
// Chrome can't hide a group, so collapsing a supergroup header FOLDS it: every
// tab of its subgroups moves into the header group, which then shows as one
// chip "▸ Work (12)". Expanding it (or clicking a tab inside) unfolds: the tabs
// are put back into their domain groups, which are rebuilt from the domains.

/** Header group id of a collapsed supergroup that covers `key`, or null. */
async function foldedHeaderFor(windowId, key) {
    const parent = parentPathFor(key);
    if (!parent || settings.nesting !== 'headers') return null;
    const [tabs, groups] = await Promise.all([
        chrome.tabs.query({ windowId }), chrome.tabGroups.query({ windowId, collapsed: true })
    ]);
    const collapsed = new Set(groups.map(g => g.id));
    const byPath = new Map([...headerGroups(tabs)].map(([gid, p]) => [p, gid]));
    // Deepest header on the domain's path decides: folded -> hide in it,
    // expanded -> stay visible. "study/nis2" wins over "study" when both exist.
    for (const p of ancestry(parent).reverse()) {
        if (byPath.has(p)) return collapsed.has(byPath.get(p)) ? byPath.get(p) : null;
    }
    return null;
}

async function fold(windowId, gid, path) {
    const tabs = await chrome.tabs.query({ windowId });
    const groups = await chrome.tabGroups.query({ windowId });
    const headers = headerGroups(tabs);
    const domains = domainGroups(tabs, groups);
    // The domain being looked at stays visible, and so does the chain of
    // supergroups leading to it: folding "study" while on an incibe.es tab
    // (study/nis2) keeps the "nis2" header and incibe.es outside the fold.
    const active = tabs.find(t => t.active);
    const openKey = active && !isFolderTab(active) ? keyOf(active) : null;
    const openPath = openKey ? parentPathFor(openKey) : null;
    const keep = openPath && openPath !== path && isUnder(openPath, path)
        ? ancestry(openPath)[pathParts(path).length] : null; // e.g. "study/nis2"
    const tabPath = t => { const k = keyOf(t); return k ? parentPathFor(k) : null; };
    const inScope = p => !!p && isUnder(p, path) && !(keep && isUnder(p, keep));
    const under = (g, t) => {
        if (keptOpen(t.id)) return false;             // link tab not visited yet
        if (g === gid || isFolderTab(t) && headers.get(g) === undefined) return false;
        if (isFolderTab(t)) return headers.get(g) !== path && inScope(headers.get(g));
        if (openKey && keyOf(t) === openKey) return false;
        if (g === -1) return inScope(tabPath(t));                 // stray loose tabs
        if (headers.has(g)) {
            // Sub-header inside our scope, or a tab of our scope parked in an ancestor.
            return inScope(headers.get(g)) || (isUnder(path, headers.get(g)) && inScope(tabPath(t)));
        }
        return domains.has(g) && inScope(parentPathFor(domains.get(g)));
    };
    const moving = tabs.filter(t => !t.pinned && under(t.groupId, t));
    const ids = moving.filter(t => !isFolderTab(t)).map(t => t.id);
    const subFolders = moving.filter(isFolderTab).map(t => t.id);
    if (!ids.length && !subFolders.length) {
        const n = (await chrome.tabs.query({ groupId: gid })).filter(t => !isFolderTab(t)).length;
        await setGroup(gid, { title: headerTitle(path, true, n) });
        return;
    }

    // The tab in view can't be hidden; step to a tab outside first.
    if (moving.some(t => t.active)) {
        const out = tabs.find(t => t.groupId !== gid && !moving.includes(t));
        if (out) await activate(out.id);
    }
    if (ids.length) await chrome.tabs.group({ groupId: gid, tabIds: ids });
    if (subFolders.length) await chrome.tabs.remove(subFolders).catch(() => {});
    const n = (await chrome.tabs.query({ groupId: gid })).filter(t => !isFolderTab(t)).length;
    await setGroup(gid, { collapsed: true, title: headerTitle(path, true, n) });
}

async function unfold(windowId, gid) {
    const inside = (await chrome.tabs.query({ groupId: gid })).filter(t => !isFolderTab(t));
    if (!inside.length) return;
    knownCollapsed.set(gid, false);
    await chrome.tabs.ungroup(inside.map(t => t.id));
    await groupMany(windowId, inside.map(t => t.id));
    requestArrange(windowId);
}

chrome.tabGroups.onUpdated.addListener(group => {
    // Title/color changes and echoes of our own collapse/expand: nothing to do.
    if (knownCollapsed.get(group.id) === group.collapsed) return;
    knownCollapsed.set(group.id, group.collapsed);
    enqueue(() => onGroupToggled(group));
});
async function onGroupToggled(group) {
    try { group = await chrome.tabGroups.get(group.id); } catch { return; }
    const tabs = await chrome.tabs.query({ windowId: group.windowId });
    const path = headerGroups(tabs).get(group.id);
    if (path === undefined || settings.nesting !== 'headers') return;
    // Both are idempotent, so title updates and repeats cost nothing.
    if (group.collapsed) return fold(group.windowId, group.id, path);
    // Chrome expands a folded group when one of its tabs gets activated.
    // Then only pull that domain out and keep the rest folded; a click on
    // the chip itself (active tab elsewhere, or the folder tab) unfolds all.
    const active = tabs.find(t => t.active);
    if (settings.accordion && active && active.groupId === group.id && !isFolderTab(active)) {
        await openDomain(active);
        await setGroup(group.id, { collapsed: true });
        return;
    }
    await unfold(group.windowId, group.id);
}

const activeTab = async windowId => (await chrome.tabs.query({ windowId, active: true }))[0];

/** Take every tab of `tab`'s domain out of a folded header into its own group. */
async function openDomain(tab) {
    const key = keyOf(tab);
    if (!key) return;
    const tabs = await chrome.tabs.query({ windowId: tab.windowId });
    const headers = headerGroups(tabs);
    const ids = tabs.filter(t => headers.has(t.groupId) && !isFolderTab(t) && keyOf(t) === key).map(t => t.id);
    if (!ids.length) return;
    await chrome.tabs.ungroup(ids);
    await groupMany(tab.windowId, ids);
    requestArrange(tab.windowId);
}

/**
 * Accordion: the active tab's domain group and supergroup chain stay open,
 * every other group collapses and every other supergroup folds into one chip.
 */
async function focusOn(tabId) {
    let tab;
    try { tab = await chrome.tabs.get(tabId); } catch { return; }
    if (isFolderTab(tab)) return;
    await openDomain(tab);
    await groupTab(tab.id, { arrangeAfter: false });
    if (!settings.accordion) return requestArrange(tab.windowId);
    tab = await chrome.tabs.get(tabId);
    const tabs = await chrome.tabs.query({ windowId: tab.windowId });
    const headers = headerGroups(tabs);
    for (const g of await chrome.tabGroups.query({ windowId: tab.windowId })) {
        if (g.id === tab.groupId) continue;
        if (!isOurGroup(g, tabs.filter(t => t.groupId === g.id))) continue; // hand-made: untouched
        if (tabs.some(t => t.groupId === g.id && keptOpen(t.id))) continue; // holds an unvisited link tab
        const hp = headers.get(g.id);
        if (hp !== undefined) {
            // Fold every supergroup; one on the active domain's path folds
            // too, but fold() leaves the active domain outside it.
            if (!g.collapsed) { await setGroup(g.id, { collapsed: true }); await fold(tab.windowId, g.id, hp); }
            else await fold(tab.windowId, g.id, hp); // re-absorb the previous domain
        } else if (!g.collapsed) {
            await setGroup(g.id, { collapsed: true });
        }
    }
    if (tab.groupId !== -1) await setGroup(tab.groupId, { collapsed: false });
    requestArrange(tab.windowId);
}

// ---------------------------------------------------------------- regroup everything

async function regroupAll() {
    await ready;
    await chrome.storage.session.set({ userPlaced: [] });
    const wins = await chrome.windows.getAll({ windowTypes: ['normal'], populate: true });

    // 1. Merge: move whole groups (keeps them intact), then loose tabs.
    if (settings.mergeWindows) {
        for (const w of wins) {
            const main = await mainWindowFor(w);
            if (!main || main === w.id) continue;
            for (const g of await chrome.tabGroups.query({ windowId: w.id })) {
                markOurs(w.tabs.filter(t => t.groupId === g.id).map(t => t.id));
                await chrome.tabGroups.move(g.id, { windowId: main, index: -1 }).catch(() => {});
            }
            const rest = (await chrome.tabs.query({ windowId: w.id })).map(t => t.id);
            await moveTabs(rest, main).catch(() => {});
        }
    }

    const live = await chrome.windows.getAll({ windowTypes: ['normal'] });
    for (const w of live) {
        // 2. Fold groups with the same title (e.g. one came from another window).
        const groups = await chrome.tabGroups.query({ windowId: w.id });
        const tabs = await chrome.tabs.query({ windowId: w.id });
        const byTitle = new Map();
        for (const g of groups) {
            if (!g.title || g.title.startsWith('▾ ') || g.title.startsWith('▸ ')) continue;
            if (!isOurGroup(g, tabs.filter(t => t.groupId === g.id))) continue; // hand-made
            if (!byTitle.has(g.title)) { byTitle.set(g.title, g.id); continue; }
            const ids = tabs.filter(t => t.groupId === g.id).map(t => t.id);
            if (ids.length) await chrome.tabs.group({ groupId: byTitle.get(g.title), tabIds: ids });
        }
        // 3. Put every tab in its domain group.
        for (const t of await chrome.tabs.query({ windowId: w.id })) {
            await groupTab(t.id, { arrangeAfter: false });
        }
        // 4. Nesting layout.
        await arrange(w.id);
    }
}

// ---------------------------------------------------------------- parent assignment

async function setParent(key, path) {
    path = normPath(path || '');
    const parents = settings.parents.map(p => ({ ...p, members: (p.members || []).filter(m => m !== key) }));
    if (path) {
        let p = parents.find(q => normPath(q.name) === path);
        if (!p) parents.push(p = { name: path, members: [] });
        p.members.push(key);
    }
    settings = { ...settings, parents };
    await chrome.storage.sync.set({ grouperSettings: settings });
}

const allPaths = () =>
    [...new Set(settings.parents.flatMap(p => ancestry(normPath(p.name))))].sort();

// ---------------------------------------------------------------- context menu

const MENU_ROOT = 'dtg-root';
// Called from onInstalled, onStartup and every settings change; overlapping
// runs would create duplicate ids ("Cannot create item with duplicate id").
let menuChain = Promise.resolve();
function buildContextMenu() {
    menuChain = menuChain.then(() => new Promise(done => chrome.contextMenus.removeAll(() => {
        void chrome.runtime.lastError;
        const create = props => chrome.contextMenus.create(props, () => void chrome.runtime.lastError);
        const contexts = ['page', 'action'];
        create({ id: MENU_ROOT, title: 'Add this domain to supergroup', contexts });
        for (const path of allPaths()) {
            create({
                id: 'dtg-parent:' + path, parentId: MENU_ROOT, contexts,
                title: '\u2003'.repeat(pathParts(path).length - 1) + leaf(path)
            });
        }
        create({ id: 'dtg-sep', parentId: MENU_ROOT, type: 'separator', contexts });
        create({ id: 'dtg-new', parentId: MENU_ROOT, title: 'New supergroup…', contexts });
        create({ id: 'dtg-parent:', parentId: MENU_ROOT, title: 'Remove from supergroup', contexts });
        done();
    })));
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
    const id = String(info.menuItemId);
    if (id === 'dtg-new') {
        // Ask for the name in the toolbar popup (needs the click's user gesture: no await before it).
        chrome.storage.session.set({ popupNewSupergroup: true });
        chrome.action.openPopup().catch(() => chrome.runtime.openOptionsPage());
        return;
    }
    enqueue(async () => {
        const key = tab && keyOf(tab);
        if (!key || !id.startsWith('dtg-parent:')) return;
        await setParent(key, id.slice('dtg-parent:'.length));
        await regroupAll();
    });
});

// ---------------------------------------------------------------- messages (popup, options, folder page)

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    const run = fn => { enqueue(fn).then(reply, e => reply({ error: String(e) })); return true; };
    switch (msg?.type) {
        case 'regroupAll':
            return run(async () => { await regroupAll(); return { ok: true }; });
        case 'tabInfo':
            return run(async () => {
                await ready;
                const key = keyOf({ url: msg.url });
                return { key, parent: key ? parentPathFor(key) : null, paths: allPaths(), title: key ? titleFor(key) : null };
            });
        case 'setParent':
            return run(async () => { await setParent(msg.key, msg.path); await regroupAll(); return { ok: true }; });
        case 'folderInfo':
            return run(async () => folderInfo(sender.tab));
        case 'folderCollapse':
            return run(async () => {
                const { windowId, groupId } = sender.tab;
                if (groupId === -1) return { ok: false };
                if (msg.collapsed) await fold(windowId, groupId, normPath(folderPathOf(sender.tab)));
                else { await setGroup(groupId, { collapsed: false }); await unfold(windowId, groupId); }
                return { ok: true };
            });
        case 'closeGroup':
            return run(async () => {
                const tabs = await chrome.tabs.query({ groupId: msg.groupId });
                if (tabs.length) await chrome.tabs.remove(tabs.map(t => t.id));
                return { ok: true, closed: tabs.length };
            });
        case 'listBackups':
            chrome.storage.local.get('customBackups').then(r => reply((r.customBackups || []).map(b =>
                ({ at: b.at, groups: b.groups.map(g => ({ title: g.title, color: g.color, n: g.urls.length })) }))));
            return true;
        case 'restoreBackup':
            return run(async () => restoreCustomGroups(msg.at));
        case 'recentTabs':
            recentTabs(msg.limit || 10).then(reply, () => reply([]));
            return true;
        case 'openTab':
            chrome.tabs.update(msg.tabId, { active: true })
                .then(t => chrome.windows.update(t.windowId, { focused: true }))
                .then(() => reply({ ok: true }), () => reply({ ok: false }));
            return true;
        case 'focusGroup':
            return run(async () => {
                const [t] = await chrome.tabs.query({ groupId: msg.groupId });
                if (t) await chrome.tabs.update(t.id, { active: true });
                return { ok: true };
            });
    }
});

async function folderInfo(tab) {
    await ready;
    const path = normPath(folderPathOf(tab));
    const tabs = await chrome.tabs.query({ windowId: tab.windowId });
    const groups = await chrome.tabGroups.query({ windowId: tab.windowId });
    const domains = domainGroups(tabs, groups);
    const count = gid => tabs.filter(t => t.groupId === gid).length;
    const children = groups
        .filter(g => domains.has(g.id) && isUnder(parentPathFor(domains.get(g.id)) || '', path))
        .map(g => ({ id: g.id, key: domains.get(g.id), title: g.title, color: g.color, count: count(g.id),
            path: parentPathFor(domains.get(g.id)) }));
    return { path, color: colorForPath(path), children, paths: allPaths(),
        catchAll: settings.catchAll ? normPath(settings.catchAll) : '' };
}

// ---------------------------------------------------------------- events (all instant)

chrome.runtime.onInstalled.addListener(({ reason }) => {
    // Only a fresh install reshuffles everything; updates leave tabs where they are.
    // Installing/updating never reshuffles existing tabs; use "Regroup & merge now".
    ready.then(buildContextMenu);
});
// Browser start: Chrome restores tabs first and puts them back into their
// groups afterwards. Acting in between would treat restored tabs as loose and
// break hand-made groups, so stay still until the restore has settled.
let settleUntil = 0, settleTimer = null;
function settling() { return Date.now() < settleUntil; }
function extendSettle(ms) {
    settleUntil = Math.max(settleUntil, Date.now() + ms);
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => enqueue(async () => { await backupCustomGroups(); await regroupAll(); }),
        settleUntil - Date.now() + 50);
}
chrome.runtime.onStartup.addListener(() => { extendSettle(8000); ready.then(buildContextMenu); });

chrome.tabs.onCreated.addListener(tab => {
    if (settling()) return extendSettle(3000);
    enqueue(() => groupTab(tab.id));
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    // Only real navigations. Tab Suspender rewrites the url on suspend/restore,
    // but the effective url is unchanged, so groupTab() finds nothing to do.
    if (changeInfo.url && !settling()) enqueue(() => groupTab(tabId));
});

chrome.tabs.onActivated.addListener(({ tabId }) => {
    if (ourActivations.delete(tabId)) return; // we switched tabs ourselves
    enqueue(() => focusOn(tabId));
});

chrome.tabs.onAttached.addListener(tabId => {
    // A drag by the user keeps the tab in its new window; our own moves don't.
    if (!ourMoves.has(tabId)) enqueue(() => editSet('userPlaced', s => s.add(tabId)));
    enqueue(() => groupTab(tabId));
});

chrome.commands.onCommand.addListener(cmd => {
    if (cmd === 'regroup_window') enqueue(regroupAll);
});
