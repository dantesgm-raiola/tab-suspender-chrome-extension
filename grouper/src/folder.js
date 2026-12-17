const $ = id => document.getElementById(id);
const send = msg => chrome.runtime.sendMessage(msg);
const COLORS = { grey: '#5f6368', blue: '#1a73e8', red: '#d93025', yellow: '#f9ab00', green: '#188038',
    pink: '#d01884', purple: '#a142f4', cyan: '#007b83', orange: '#fa903e' };

async function render() {
    const info = await send({ type: 'folderInfo' });
    if (!info) return;
    const parts = info.path.split('/');
    $('name').textContent = parts[parts.length - 1];
    document.title = '📁 ' + parts[parts.length - 1];
    $('path').textContent = parts.join(' › ');
    $('dot').style.background = COLORS[info.color] || '#888';
    const ul = $('children');
    ul.textContent = '';
    if (!info.children.length) ul.innerHTML = '<li class="hint">No groups yet.</li>';
    for (const c of info.children) {
        const li = document.createElement('li');
        const sub = c.path !== info.path ? c.path.slice(info.path.length + 1).split('/').join(' › ') + ' › ' : '';
        li.innerHTML = '<span class="dot"></span><span class="t"></span><span class="n"></span>';
        li.querySelector('.dot').style.background = COLORS[c.color] || '#888';
        li.querySelector('.t').textContent = sub + c.title;
        li.querySelector('.n').textContent = c.count;
        li.addEventListener('click', () => send({ type: 'focusGroup', groupId: c.id }));
        li.appendChild(moveSelect(c, info));
        const x = document.createElement('button');
        x.className = 'close'; x.textContent = '✕';
        x.title = 'Close all ' + c.count + ' tabs of this group';
        x.addEventListener('click', async e => {
            e.stopPropagation();
            if (!confirm('Close ' + c.title + ' (' + c.count + ' tabs)?\nYou can restore them from History → Recently closed.')) return;
            x.disabled = true;
            await send({ type: 'closeGroup', groupId: c.id });
            render();
        });
        li.appendChild(x);
        ul.appendChild(li);
    }
}

// "Move to…" dropdown: reassigns the domain group to another supergroup.
function moveSelect(c, info) {
    const sel = document.createElement('select');
    sel.title = 'Move this group to another supergroup';
    const add = (value, text) => { const o = new Option(text, value); sel.add(o); return o; };
    add('', 'Move to…').disabled = true;
    const paths = [...new Set([...info.paths, ...(info.catchAll ? [info.catchAll] : [])])];
    for (const p of paths) {
        const o = add(p, '\u2003'.repeat(p.split('/').length - 1) + p.split('/').pop());
        if (p === c.path) o.disabled = true;
    }
    if (!info.catchAll) add('\u0000none', '(no supergroup)');
    add('\u0000new', 'New supergroup…');
    sel.value = '';
    sel.addEventListener('click', e => e.stopPropagation());
    sel.addEventListener('change', async () => {
        let path = sel.value;
        if (path === '\u0000new') {
            path = (prompt('New supergroup name (use / to nest, e.g. study/nis2):', info.path + '/') || '').trim();
            if (!path) { sel.value = ''; return; }
        } else if (path === '\u0000none' || path === info.catchAll) path = '';
        sel.disabled = true;
        await send({ type: 'setParent', key: c.key, path });
        render();
    });
    return sel;
}

$('collapse').addEventListener('click', () => send({ type: 'folderCollapse', collapsed: true }));
$('expand').addEventListener('click', () => send({ type: 'folderCollapse', collapsed: false }).then(render));
$('options').addEventListener('click', () => chrome.runtime.openOptionsPage());
document.addEventListener('visibilitychange', () => { if (!document.hidden) render(); });
render();
