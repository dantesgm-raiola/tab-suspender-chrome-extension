const DEFAULTS = { enabled: true, mergeWindows: true, nesting: 'headers', minTabs: 1, accordion: true, linkTabs: true, catchAll: 'Other', ipGroupName: 'IPs', ipGroupColor: 'grey', parents: [], excluded: [] };
const COLORS = ['grey', 'blue', 'red', 'yellow', 'green', 'pink', 'purple', 'cyan', 'orange'];
const $ = id => document.getElementById(id);
const list = s => s.split(',').map(x => x.trim().toLowerCase()).filter(Boolean);

for (const c of COLORS) $('ipGroupColor').add(new Option(c, c));

function parentsToText(parents) {
    return parents.map(p => `${p.name}${p.color ? ` [${p.color}]` : ''}${p.members.length ? ': ' + p.members.join(', ') : ''}`).join('\n');
}

function textToParents(text) {
    const out = [];
    for (const line of text.split('\n')) {
        const m = line.match(/^\s*([^:\[]+?)\s*(?:\[(\w+)\])?\s*(?::\s*(.*))?$/);
        if (!m) continue;
        const color = COLORS.includes(m[2]) ? m[2] : undefined;
        out.push({ name: m[1].split('/').map(s => s.trim()).filter(Boolean).join('/'), color, members: list(m[3] || '') });
    }
    return out;
}

chrome.storage.sync.get('grouperSettings').then(r => {
    const s = { ...DEFAULTS, ...(r.grouperSettings || {}) };
    $('enabled').checked = s.enabled;
    $('mergeWindows').checked = s.mergeWindows;
    $('nesting').value = s.nesting;
    $('accordion').checked = s.accordion;
    $('linkTabs').checked = s.linkTabs !== false;
    $('catchAll').value = s.catchAll;
    $('minTabs').value = s.minTabs;
    $('ipGroupName').value = s.ipGroupName;
    $('ipGroupColor').value = s.ipGroupColor;
    $('parents').value = parentsToText(s.parents);
    $('excluded').value = s.excluded.join(', ');
});

$('save').addEventListener('click', async () => {
    const s = {
        schema: 2,
        enabled: $('enabled').checked,
        mergeWindows: $('mergeWindows').checked,
        nesting: $('nesting').value,
        accordion: $('accordion').checked,
        linkTabs: $('linkTabs').checked,
        catchAll: $('catchAll').value.trim(),
        minTabs: Math.max(1, parseInt($('minTabs').value, 10) || 1),
        ipGroupName: $('ipGroupName').value.trim() || 'IPs',
        ipGroupColor: $('ipGroupColor').value,
        parents: textToParents($('parents').value),
        excluded: list($('excluded').value)
    };
    await chrome.storage.sync.set({ grouperSettings: s });
    await chrome.runtime.sendMessage({ type: 'regroupAll' });
    $('status').textContent = 'Saved';
    setTimeout(() => ($('status').textContent = ''), 1500);
});
