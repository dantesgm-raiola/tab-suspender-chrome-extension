const DEFAULTS = { enabled: true, mergeWindows: true, nesting: 'headers', minTabs: 1, accordion: true, linkTabs: true };
const $ = id => document.getElementById(id);
const send = msg => chrome.runtime.sendMessage(msg);
let settings, key;

function flash(text) {
    $('status').textContent = text;
    setTimeout(() => ($('status').textContent = ''), 1500);
}

async function load() {
    const r = await chrome.storage.sync.get('grouperSettings');
    settings = { ...DEFAULTS, ...(r.grouperSettings || {}) };
    for (const id of ['enabled', 'mergeWindows', 'accordion', 'linkTabs']) $(id).checked = settings[id];
    $('nesting').value = settings.nesting;
    $('minTabs').value = settings.minTabs;

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const info = await send({ type: 'tabInfo', url: tab?.url || '' });
    key = info?.key;
    $('domain').textContent = key ? (key === 'ip' ? 'Raw IP / localhost' : key) : 'Not a web page';
    const sel = $('parent');
    sel.disabled = !key;
    sel.add(new Option('(no supergroup)', ''));
    for (const p of info?.paths || []) {
        sel.add(new Option('  '.repeat(p.split('/').length - 1) + p.split('/').pop(), p));
    }
    sel.add(new Option('New supergroup…', '__new'));
    sel.value = info?.parent || '';
    // Opened from the right-click "New supergroup…" entry.
    const { popupNewSupergroup } = await chrome.storage.session.get('popupNewSupergroup');
    if (popupNewSupergroup && key) {
        await chrome.storage.session.remove('popupNewSupergroup');
        sel.value = '__new';
        $('newRow').hidden = false;
        $('newPath').focus();
    }
}

async function save(patch) {
    const r = await chrome.storage.sync.get('grouperSettings');
    settings = { ...settings, ...(r.grouperSettings || {}), ...patch, schema: 2 };
    await chrome.storage.sync.set({ grouperSettings: settings });
    await send({ type: 'regroupAll' });
    flash('Saved');
}

for (const id of ['enabled', 'mergeWindows', 'accordion', 'linkTabs']) {
    $(id).addEventListener('change', () => save({ [id]: $(id).checked }));
}
$('nesting').addEventListener('change', () => save({ nesting: $('nesting').value }));
$('minTabs').addEventListener('change', () => save({ minTabs: Math.max(1, parseInt($('minTabs').value, 10) || 1) }));

$('parent').addEventListener('change', async () => {
    const v = $('parent').value;
    $('newRow').hidden = v !== '__new';
    if (v === '__new') { $('newPath').focus(); return; }
    await send({ type: 'setParent', key, path: v });
    flash('Moved');
});
$('newOk').addEventListener('click', async () => {
    const path = $('newPath').value.trim();
    if (!path) return;
    await send({ type: 'setParent', key, path });
    window.close();
});
$('regroup').addEventListener('click', async () => {
    flash('Working…');
    await send({ type: 'regroupAll' });
    flash('Done');
});
$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());

$('version').textContent = 'v' + chrome.runtime.getManifest().version;
load();

// ---- recently opened tabs: one-click shortcuts
async function loadRecent() {
    const list = await send({ type: 'recentTabs', limit: 10 });
    const ul = $('recent');
    ul.textContent = '';
    if (!list?.length) { ul.innerHTML = '<li class="hint">No tabs opened or viewed yet in this session.</li>'; return; }
    for (const t of list) {
        const li = document.createElement('li');
        li.title = t.url;
        if (t.active) li.classList.add('active');
        const img = document.createElement('img');
        const fav = new URL(chrome.runtime.getURL('/_favicon/'));
        fav.searchParams.set('pageUrl', t.url);
        fav.searchParams.set('size', '16');
        img.src = fav.toString();
        const span = document.createElement('span');
        span.className = 't';
        span.textContent = t.title;
        li.append(img, span);
        if (t.suspended) { const z = document.createElement('span'); z.className = 'z'; z.textContent = '💤'; li.append(z); }
        li.addEventListener('click', async () => { await send({ type: 'openTab', tabId: t.id }); window.close(); });
        ul.appendChild(li);
    }
}
loadRecent();

// ---- backups of hand-made groups
async function loadBackups() {
    const list = await send({ type: 'listBackups' }) || [];
    const sel = $('backup');
    sel.textContent = '';
    if (!list.length) { sel.add(new Option('No snapshot yet', '')); sel.disabled = $('restore').disabled = true; return; }
    for (const b of list) {
        const when = new Date(b.at).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' });
        const n = b.groups.reduce((a, g) => a + g.n, 0);
        const o = new Option(`${when} · ${b.groups.length} groups · ${n} tabs`, String(b.at));
        o.title = b.groups.map(g => `${g.title || '(unnamed)'} (${g.n})`).join(', ');
        sel.add(o);
    }
}
$('restore').addEventListener('click', async () => {
    const at = Number($('backup').value);
    if (!at) return;
    const r = await send({ type: 'restoreBackup', at });
    flash(r?.error ? 'Error: ' + r.error : `Restored ${r.groups} groups, ${r.tabs} tabs` + (r.missing ? ` (${r.missing} tabs no longer open)` : ''));
});
loadBackups();
