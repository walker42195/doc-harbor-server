/* Global sökpalett (Ctrl+K / Cmd+K) för doc-harbor */
(function (global) {
  'use strict';

  let modalEl = null;
  let inputEl = null;
  let listEl = null;
  let kindFilter = '';
  let results = [];
  let activeIdx = -1;
  let debounceTimer = null;
  let reqSeq = 0;

  const KIND_META = {
    file:   { icon: '📄', label: 'Fil' },
    kanban: { icon: '📋', label: 'Kanban' },
    todo:   { icon: '📝', label: 'Todo' },
    gantt:  { icon: '📅', label: 'Tidsschema' },
  };

  function esc(str) {
    return String(str || '').replace(/[&<>"']/g, c => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[c]));
  }

  function highlight(text, query) {
    const safe = esc(text);
    const terms = String(query || '').trim().split(/\s+/).filter(t => t.length >= 2).slice(0, 5);
    if (!terms.length) return safe;
    const escaped = terms.map(t => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp('(' + escaped.join('|') + ')', 'gi');
    return safe.replace(re, '<mark class="dh-search-hl">$1</mark>');
  }

  function ensureModal() {
    if (modalEl) return modalEl;
    const style = document.createElement('style');
    style.textContent = `
      .dh-search-backdrop { position:fixed; inset:0; background:rgba(0,0,0,0.52); z-index:1300; display:none; align-items:flex-start; justify-content:center; padding:8vh 1rem 1rem; }
      .dh-search-box { background:var(--surface); border:1px solid var(--border); border-radius:12px; width:100%; max-width:640px; max-height:78vh; display:flex; flex-direction:column; box-shadow:0 16px 48px rgba(0,0,0,0.32); color:var(--text); overflow:hidden; }
      .dh-search-top { display:flex; align-items:center; gap:0.5rem; padding:0.75rem 1rem; border-bottom:1px solid var(--border); }
      .dh-search-top input { flex:1; border:none; outline:none; background:transparent; color:var(--text); font-size:1rem; }
      .dh-search-filters { display:flex; gap:0.35rem; padding:0.45rem 1rem; border-bottom:1px solid var(--border); background:var(--bg); flex-wrap:wrap; }
      .dh-search-chip { font-size:0.75rem; padding:0.15rem 0.55rem; border-radius:999px; border:1px solid var(--border); background:var(--surface); color:var(--text-muted); cursor:pointer; }
      .dh-search-chip.active { background:var(--accent); color:#fff; border-color:var(--accent); }
      .dh-search-list { overflow-y:auto; flex:1; padding:0.4rem; }
      .dh-search-item { display:flex; flex-direction:column; gap:0.15rem; padding:0.55rem 0.75rem; border-radius:8px; text-decoration:none; color:var(--text); cursor:pointer; }
      .dh-search-item:hover, .dh-search-item.active { background:var(--hover-bg); }
      .dh-search-row { display:flex; align-items:center; gap:0.45rem; }
      .dh-search-name { font-weight:600; font-size:0.9rem; color:var(--accent); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .dh-search-badge { margin-left:auto; font-size:0.7rem; color:var(--text-muted); border:1px solid var(--border); border-radius:4px; padding:0.02rem 0.35rem; flex-shrink:0; }
      .dh-search-folder { font-size:0.74rem; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .dh-search-snippet { font-size:0.8rem; color:var(--text-muted); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
      .dh-search-hl { background:rgba(210,153,34,0.32); color:inherit; border-radius:2px; padding:0 1px; }
      .dh-search-empty { padding:1.75rem 1rem; text-align:center; color:var(--text-muted); font-size:0.88rem; }
      .dh-search-foot { padding:0.45rem 1rem; border-top:1px solid var(--border); background:var(--bg); font-size:0.74rem; color:var(--text-muted); display:flex; justify-content:space-between; }
    `;
    document.head.appendChild(style);

    modalEl = document.createElement('div');
    modalEl.className = 'dh-search-backdrop';
    modalEl.id = 'dh-search-modal';
    modalEl.innerHTML = `
      <div class="dh-search-box" role="dialog" aria-modal="true" aria-label="Global sökning">
        <div class="dh-search-top">
          <span>🔍</span>
          <input type="text" id="dh-search-input" placeholder="Sök i filer, Markdown, Kanban, Todo och Tidsscheman..." autocomplete="off">
          <button type="button" class="btn" id="dh-search-close" style="padding:0.15rem 0.5rem;font-size:0.78rem;">Esc</button>
        </div>
        <div class="dh-search-filters" id="dh-search-filters">
          <button type="button" class="dh-search-chip active" data-kind="">Alla</button>
          <button type="button" class="dh-search-chip" data-kind="file">📄 Filer</button>
          <button type="button" class="dh-search-chip" data-kind="kanban">📋 Kanban</button>
          <button type="button" class="dh-search-chip" data-kind="todo">📝 Todo</button>
          <button type="button" class="dh-search-chip" data-kind="gantt">📅 Tidsscheman</button>
        </div>
        <div class="dh-search-list" id="dh-search-list">
          <div class="dh-search-empty">Börja skriva för att söka i hela ditt doc-harbor...</div>
        </div>
        <div class="dh-search-foot">
          <span>↑↓ navigera · Enter öppna · Esc stäng</span>
          <span id="dh-search-count"></span>
        </div>
      </div>
    `;
    document.body.appendChild(modalEl);

    inputEl = document.getElementById('dh-search-input');
    listEl = document.getElementById('dh-search-list');

    modalEl.addEventListener('click', (e) => { if (e.target === modalEl) close(); });
    document.getElementById('dh-search-close').addEventListener('click', close);

    document.getElementById('dh-search-filters').addEventListener('click', (e) => {
      const btn = e.target.closest('.dh-search-chip');
      if (!btn) return;
      kindFilter = btn.dataset.kind || '';
      modalEl.querySelectorAll('.dh-search-chip').forEach(b => b.classList.toggle('active', b === btn));
      runSearch();
    });

    inputEl.addEventListener('input', () => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(runSearch, 140);
    });

    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (results.length) { activeIdx = (activeIdx + 1) % results.length; updateActive(); }
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (results.length) { activeIdx = (activeIdx - 1 + results.length) % results.length; updateActive(); }
      } else if (e.key === 'Enter' && activeIdx >= 0 && results[activeIdx]) {
        e.preventDefault();
        window.location.href = results[activeIdx].url;
      }
    });
    return modalEl;
  }

  function updateActive() {
    const items = listEl.querySelectorAll('.dh-search-item');
    items.forEach((el, idx) => {
      el.classList.toggle('active', idx === activeIdx);
      if (idx === activeIdx) el.scrollIntoView({ block: 'nearest' });
    });
  }

  async function runSearch() {
    const q = (inputEl.value || '').trim();
    const countEl = document.getElementById('dh-search-count');
    if (!q) {
      results = [];
      activeIdx = -1;
      listEl.innerHTML = '<div class="dh-search-empty">Börja skriva för att söka i hela ditt doc-harbor...</div>';
      countEl.textContent = '';
      return;
    }
    const seq = ++reqSeq;
    try {
      const qs = new URLSearchParams({ q });
      if (kindFilter) qs.set('kind', kindFilter);
      const res = await fetch('/api/search?' + qs.toString());
      if (!res.ok) throw new Error('Sökningen misslyckades');
      const data = await res.json();
      if (seq !== reqSeq) return;
      results = data.results || [];
      activeIdx = results.length ? 0 : -1;
      countEl.textContent = results.length === 1 ? '1 träff' : `${results.length} träffar`;
      if (!results.length) {
        listEl.innerHTML = `<div class="dh-search-empty">Inga träffar för "${esc(q)}".</div>`;
        return;
      }
      listEl.innerHTML = '';
      results.forEach((r, idx) => {
        const meta = KIND_META[r.kind] || KIND_META.file;
        const a = document.createElement('a');
        a.className = 'dh-search-item' + (idx === 0 ? ' active' : '');
        a.href = r.url;
        a.innerHTML = `
          <div class="dh-search-row">
            <span>${meta.icon}</span>
            <span class="dh-search-name">${highlight(r.name, q)}</span>
            <span class="dh-search-badge">${meta.label}</span>
          </div>
          ${r.folder ? `<div class="dh-search-folder">${esc(r.folder)}</div>` : ''}
          ${r.snippet ? `<div class="dh-search-snippet">${highlight(r.snippet, q)}</div>` : ''}
        `;
        a.addEventListener('mouseenter', () => { activeIdx = idx; updateActive(); });
        listEl.appendChild(a);
      });
    } catch (err) {
      if (seq === reqSeq) {
        listEl.innerHTML = '<div class="dh-search-empty">Kunde inte söka just nu.</div>';
      }
    }
  }

  function open() {
    ensureModal();
    modalEl.style.display = 'flex';
    inputEl.focus();
    inputEl.select();
  }

  function close() {
    if (modalEl) modalEl.style.display = 'none';
  }

  // Global kortkommando Ctrl+K / Cmd+K
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      if (modalEl && modalEl.style.display === 'flex') close();
      else open();
    }
  });

  global.DHSearch = { open, close };
})(window);
