// Gemensamt för Kanban och Att-göra: personliga och delade (grupp-)tavlor/listor,
// sidomenyn, flytt mellan personligt och grupp, samt sparning med konfliktkontroll.
// All text från servern (namn, gruppnamn) sätts med textContent, aldrig som HTML.
window.DHModules = (() => {
  const KINDS = {
    kanban: { api: '/api/kanban', key: 'boards', page: '/kanban', param: 'board', icon: '📋', noun: 'tavla', nounDef: 'tavlan' },
    todo:   { api: '/api/todo',   key: 'lists',  page: '/todo',   param: 'list',  icon: '📝', noun: 'lista', nounDef: 'listan' },
  };

  (function injectCss() {
    if (document.getElementById('dhm-css')) return;
    const s = document.createElement('style');
    s.id = 'dhm-css';
    s.textContent = `
      .dhm-group-header { font-size: 0.76rem; font-weight: 600; letter-spacing: 0.02em; overflow-wrap: anywhere;
        color: var(--text-muted); padding: 0.55rem 0.5rem 0.2rem; display: flex; gap: 0.3rem; align-items: center; }
      .dhm-empty { font-size: 0.78rem; color: var(--text-muted); padding: 0.1rem 0.5rem 0.2rem 1rem; font-style: italic; }
      .dhm-place { font-size: 0.78rem; padding: 0.2rem 0.3rem; border: 1px solid var(--border); border-radius: 6px;
        background: var(--surface); color: var(--text); max-width: 100%; }
      .dhm-badge { display: inline-block; font-size: 0.72rem; font-weight: 600; padding: 0.1rem 0.5rem; border-radius: 999px;
        background: rgba(59,130,246,0.12); color: var(--accent, #3b82f6); margin-left: 0.5rem; vertical-align: middle; max-width: 100%; overflow-wrap: anywhere; }
      .dhm-dialog { position: fixed; inset: 0; margin: auto; height: fit-content; max-height: 90vh; overflow: auto;
        border: 1px solid var(--border); border-radius: 10px; padding: 1.2rem; background: var(--surface);
        color: var(--text); width: min(420px, 92vw); box-shadow: 0 12px 40px rgba(0,0,0,0.25); }
      .dhm-dialog::backdrop { background: rgba(0,0,0,0.4); }
      .dhm-dialog h3 { margin: 0 0 0.8rem; font-size: 1.05rem; }
      .dhm-dialog p { margin: 0 0 0.9rem; font-size: 0.9rem; line-height: 1.45; white-space: pre-line; }
      .dhm-dialog select { width: 100%; padding: 0.45rem; font-size: 0.95rem; border-radius: 6px;
        border: 1px solid var(--border); background: var(--bg, var(--surface)); color: var(--text); }
      .dhm-dialog .dhm-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; justify-content: flex-end; margin-top: 1rem; }
      .dhm-toast { position: fixed; bottom: 1.2rem; left: 50%; transform: translateX(-50%); background: #1f2937; color: #fff;
        padding: 0.55rem 1rem; border-radius: 8px; font-size: 0.88rem; z-index: 3000; box-shadow: 0 6px 20px rgba(0,0,0,0.3); }
    `;
    document.head.appendChild(s);
  })();

  function qs(group) { return group ? `?group=${encodeURIComponent(group)}` : ''; }

  function itemUrl(kind, name, group) {
    const k = KINDS[kind];
    return `${k.page}?${k.param}=${encodeURIComponent(name)}${group ? `&group=${encodeURIComponent(group)}` : ''}`;
  }

  function apiUrl(kind, name, suffix, group) {
    return `${KINDS[kind].api}/${encodeURIComponent(name)}${suffix || ''}${qs(group)}`;
  }

  // { personal: [namn], groups: [{id, name, items: [namn]}] }
  async function fetchListing(kind) {
    const k = KINDS[kind];
    const res = await fetch(k.api);
    const data = await res.json();
    return {
      personal: data[k.key] || [],
      groups: (data.shared || []).map(g => ({ id: g.group_id, name: g.group_name, items: g[k.key] || [] })),
    };
  }

  function groupName(listing, gid) {
    const g = (listing.groups || []).find(x => x.id === gid);
    return g ? g.name : '';
  }

  function contains(listing, name, group) {
    if (!group) return listing.personal.includes(name);
    const g = listing.groups.find(x => x.id === group);
    return !!g && g.items.includes(name);
  }

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  // Ritar sidomenyns lista. opts:
  //   style: 'list' (sidebar-list-item) | 'tree' (filträdets stil)
  //   active: {name, group}, readOnly, actions (bool), onSelect(name, group) (annars navigering),
  //   onChanged(info) efter döp om/flytta/radera.
  function renderSidebar(container, kind, listing, opts = {}) {
    const k = KINDS[kind];
    container.innerHTML = '';
    const hasGroups = listing.groups.length > 0;
    const tree = opts.style === 'tree';
    const root = tree ? el('ul', 'tree-list') : container;
    if (tree) container.appendChild(root);

    function addItem(name, group) {
      const isActive = opts.active && opts.active.name === name && (opts.active.group || null) === (group || null);
      if (tree) {
        const li = el('li', 'tree-item');
        const header = el('div', 'tree-header' + (isActive ? ' active' : ''));
        header.appendChild(el('span', 'tree-icon', k.icon));
        const a = el('a', 'tree-name', name);
        a.href = itemUrl(kind, name, group);
        header.appendChild(a);
        li.appendChild(header);
        root.appendChild(li);
        return;
      }
      const item = el('div', 'sidebar-list-item' + (isActive ? ' active' : ''));
      item.dataset.name = name;
      item.dataset.group = group || '';
      const label = el('span', null, `${k.icon} ${name}`);
      label.style.flex = '1';
      label.style.cursor = 'pointer';
      label.onclick = () => opts.onSelect ? opts.onSelect(name, group || null) : (window.location.href = itemUrl(kind, name, group));
      item.appendChild(label);
      if (!opts.readOnly && opts.actions !== false) {
        const actions = el('div', 'sidebar-item-actions');
        const btn = (icon, title, fn, danger) => {
          const b = el('button', 'sidebar-btn-icon' + (danger ? ' danger' : ''), icon);
          b.type = 'button';
          b.title = title;
          b.onclick = (e) => { e.stopPropagation(); fn(); };
          actions.appendChild(b);
        };
        btn('✏️', 'Döp om', async () => {
          const r = await rename(kind, name, group);
          if (r && opts.onChanged) opts.onChanged({ action: 'rename', name, group, newName: r });
        });
        if (hasGroups) {
          btn('👥', group ? 'Flytta (dela/sluta dela)' : 'Dela med grupp', async () => {
            const r = await move(kind, name, group, listing);
            if (r && opts.onChanged) opts.onChanged({ action: 'move', name, group, newGroup: r.group });
          });
        }
        if (opts.allowDelete !== false) {
          btn('×', 'Radera', async () => {
            if (await remove(kind, name, group, listing) && opts.onChanged) opts.onChanged({ action: 'delete', name, group });
          }, true);
        }
        item.appendChild(actions);
      }
      root.appendChild(item);
    }

    function addHeader(text, icon) {
      const h = el(tree ? 'li' : 'div', 'dhm-group-header');
      h.appendChild(el('span', null, icon));
      h.appendChild(el('span', null, text));
      root.appendChild(h);
    }

    if (hasGroups) addHeader('Mina', '🔒');
    listing.personal.forEach(n => addItem(n, null));
    if (hasGroups && listing.personal.length === 0) root.appendChild(el(tree ? 'li' : 'div', 'dhm-empty', 'Inga'));
    listing.groups.forEach(g => {
      addHeader(g.name, '👥');
      if (g.items.length === 0) root.appendChild(el(tree ? 'li' : 'div', 'dhm-empty', 'Inga ännu'));
      g.items.forEach(n => addItem(n, g.id));
    });
  }

  // Fyller en <select> med var en ny tavla/lista ska skapas. Döljs om användaren saknar grupper.
  function fillPlaceSelect(select, listing, preselect) {
    if (!select) return;
    select.innerHTML = '';
    const mine = el('option', null, '🔒 Mina');
    mine.value = '';
    select.appendChild(mine);
    listing.groups.forEach(g => {
      const o = el('option', null, '👥 ' + g.name);
      o.value = g.id;
      select.appendChild(o);
    });
    select.value = preselect && listing.groups.some(g => g.id === preselect) ? preselect : '';
    select.style.display = listing.groups.length ? '' : 'none';
  }

  function dialog(title, message, buildBody, buttons) {
    return new Promise(resolve => {
      const d = el('dialog', 'dhm-dialog');
      d.appendChild(el('h3', null, title));
      if (message) d.appendChild(el('p', null, message));
      const ctx = buildBody ? buildBody(d) : null;
      const row = el('div', 'dhm-actions');
      buttons.forEach(b => {
        const btn = el('button', 'btn' + (b.primary ? ' btn-primary' : ''), b.label);
        btn.type = 'button';
        if (b.danger) btn.style.color = '#cf222e';
        btn.onclick = () => { d.close(); d.remove(); resolve({ value: b.value, ctx }); };
        row.appendChild(btn);
      });
      d.appendChild(row);
      d.addEventListener('cancel', () => { d.remove(); resolve({ value: null, ctx }); });
      document.body.appendChild(d);
      d.showModal();
    });
  }

  function toast(text, ms = 3500) {
    const t = el('div', 'dhm-toast', text);
    document.body.appendChild(t);
    setTimeout(() => t.remove(), ms);
  }

  async function postJson(url, body) {
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    let data = {};
    try { data = await res.json(); } catch (_) {}
    if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  async function create(kind, name, group) {
    return postJson(`${KINDS[kind].api}/create`, { name, group: group || null });
  }

  async function rename(kind, name, group) {
    const k = KINDS[kind];
    const newName = prompt(`Döp om ${k.nounDef} "${name}" till:`, name);
    if (!newName || newName.trim() === name) return null;
    try {
      const data = await postJson(apiUrl(kind, name, '/rename', group), { new_name: newName.trim() });
      return data.name;
    } catch (e) { alert('Kunde inte döpa om: ' + e.message); return null; }
  }

  async function remove(kind, name, group, listing) {
    const k = KINDS[kind];
    const where = group ? `\n\nDen ligger i gruppen "${groupName(listing, group)}" och försvinner för alla medlemmar.` : '';
    if (!confirm(`Vill du radera ${k.nounDef} "${name}"?${where}`)) return false;
    try {
      const res = await fetch(apiUrl(kind, name, '', group), { method: 'DELETE' });
      const data = await res.json();
      if (!data.success) throw new Error(data.error || 'Fel');
      return true;
    } catch (e) { alert('Kunde inte radera: ' + e.message); return false; }
  }

  // Flytta mellan personligt och grupp. Returnerar {group} vid lyckad flytt, annars null.
  async function move(kind, name, group, listing) {
    const k = KINDS[kind];
    const r = await dialog(
      group ? `Flytta ${k.nounDef} "${name}"` : `Dela ${k.nounDef} "${name}"`,
      group ? `Den ligger nu i gruppen "${groupName(listing, group)}".` : 'Flytta den till en grupp så att alla medlemmar kan se och ändra den.',
      (d) => {
        const sel = el('select');
        fillPlaceSelect(sel, listing, null);
        sel.style.display = '';
        [...sel.options].forEach(o => { if ((o.value || null) === (group || null)) o.remove(); });
        d.appendChild(sel);
        return sel;
      },
      [{ label: 'Avbryt', value: null }, { label: 'Flytta', value: 'ok', primary: true }]
    );
    if (r.value !== 'ok') return null;
    const to = r.ctx.value || null;
    try {
      const data = await postJson(apiUrl(kind, name, '/move', group), { to_group: to });
      toast(to ? `Flyttad till gruppen "${groupName(listing, to)}"` : 'Flyttad till Mina');
      return { group: data.group || null };
    } catch (e) { alert('Kunde inte flytta: ' + e.message); return null; }
  }

  // Sparar med konfliktkontroll. Returnerar {ok, version} eller {conflict: {version, data|content}}.
  async function save(kind, name, group, body, contentType, version) {
    const headers = { 'Content-Type': contentType };
    if (version !== null && version !== undefined) headers['X-If-Version'] = version;
    const res = await fetch(apiUrl(kind, name, '', group), { method: 'POST', headers, body });
    let data = {};
    try { data = await res.json(); } catch (_) {}
    if (res.status === 409) return { conflict: data };
    if (!res.ok || !data.success) throw new Error(data.error || `HTTP ${res.status}`);
    return { ok: true, version: data.version };
  }

  // Frågar vad som ska hända vid en konflikt. 'reload' | 'overwrite'
  async function askConflict(kind, deleted) {
    const k = KINDS[kind];
    if (deleted) {
      await dialog('Borttagen', `Någon annan har tagit bort ${k.nounDef}.`, null, [{ label: 'OK', value: 'reload', primary: true }]);
      return 'deleted';
    }
    const r = await dialog(
      'Ändrad av någon annan',
      `Någon annan har sparat ${k.nounDef} sedan du öppnade den.\n\nLadda om för att se den senaste versionen (din senaste ändring försvinner), eller skriv över med din version.`,
      null,
      [{ label: 'Skriv över', value: 'overwrite', danger: true }, { label: 'Ladda om', value: 'reload', primary: true }]
    );
    return r.value || 'reload';
  }

  // Seriell sparkö: en sparning åt gången, och bara den senaste väntande körs.
  function saveQueue(run) {
    let running = false, pending = false;
    async function trigger() {
      if (running) { pending = true; return; }
      running = true;
      try {
        do { pending = false; await run(); } while (pending);
      } finally { running = false; }
    }
    trigger.busy = () => running || pending;
    return trigger;
  }

  // Kör fn med jämna mellanrum när fliken syns (och direkt när den blir synlig igen).
  function poll(fn, ms) {
    setInterval(() => { if (document.visibilityState === 'visible') fn(); }, ms);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') fn(); });
  }

  // Läs senaste val ({name, group}) — tål det gamla formatet (bara namnet).
  function loadLast(key) {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return null;
      if (raw.startsWith('{')) { const o = JSON.parse(raw); return { name: o.name, group: o.group || null }; }
      return { name: raw, group: null };
    } catch (_) { return null; }
  }

  function storeLast(key, name, group) {
    try { localStorage.setItem(key, JSON.stringify({ name, group: group || null })); } catch (_) {}
  }

  return { KINDS, qs, itemUrl, apiUrl, fetchListing, groupName, contains, renderSidebar, fillPlaceSelect,
           create, rename, remove, move, save, askConflict, saveQueue, poll, loadLast, storeLast, toast, dialog };
})();
