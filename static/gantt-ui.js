// Doc-Harbor tidsschema: webbvyn (översikt + schemavy med tabell och Gantt-diagram).
// Beräkningarna görs av GanttEngine (gantt-engine.js). All text från filen sätts med
// textContent/setAttribute, aldrig som HTML, eftersom scheman kan ligga i delade gruppmappar.
(() => {
  'use strict';
  const G = window.GanttEngine;
  const M = window.DHModules;
  const cfg = JSON.parse(document.getElementById('gantt-config').textContent);
  const $ = id => document.getElementById(id);
  const enc = rel => rel.split('/').map(encodeURIComponent).join('/');
  const SVGNS = 'http://www.w3.org/2000/svg';

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }
  function sv(tag, attrs, text) {
    const e = document.createElementNS(SVGNS, tag);
    for (const k in attrs || {}) if (attrs[k] != null) e.setAttribute(k, attrs[k]);
    if (text != null) e.textContent = text;
    return e;
  }
  // Enter i ett textfält i en dialog = klicka på huvudknappen
  function enterSubmits(dlg) {
    dlg.addEventListener('keydown', e => {
      if (e.key === 'Enter' && e.target.tagName === 'INPUT') {
        e.preventDefault();
        const b = dlg.querySelector('.dhm-actions .btn-primary');
        if (b) b.click();
      }
    });
  }

  async function createSchedule(groups, preGroup) {
    const r = await M.dialog('Nytt tidsschema', null, d => {
      enterSubmits(d);
      const name = el('input');
      name.type = 'text';
      name.placeholder = 'Namn, t.ex. Projekt X';
      name.style.cssText = 'width:100%;padding:0.45rem;font-size:0.95rem;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--text);margin-bottom:0.6rem;';
      d.appendChild(name);
      let place = null;
      if (groups.length) {
        place = el('select');
        place.appendChild(new Option('🔒 Mina (bara jag)', ''));
        for (const g of groups) place.appendChild(new Option('👥 ' + g.group_name, g.group_id));
        place.value = preGroup || '';
        d.appendChild(place);
      }
      setTimeout(() => name.focus(), 0);
      return { name, place };
    }, [{ label: 'Avbryt', value: null }, { label: 'Skapa', value: 'ok', primary: true }]);
    if (r.value !== 'ok') return;
    const name = r.ctx.name.value.trim();
    if (!name) return;
    const res = await fetch('/api/gantt/create', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, group: r.ctx.place ? r.ctx.place.value || null : null }),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { M.toast(j.error || 'Kunde inte skapa schemat'); return; }
    location.href = '/gantt/' + enc(j.rel);
  }

  // ═════════════════════════════════════════════════════════════════════════
  // Översikt (/gantt)
  // ═════════════════════════════════════════════════════════════════════════
  async function initIndex() {
    const box = $('gi-list');
    let data;
    try {
      const r = await fetch('/api/gantt');
      if (!r.ok) throw new Error();
      data = await r.json();
    } catch (_) {
      box.replaceChildren(el('p', 'gi-empty', 'Kunde inte hämta listan.'));
      return;
    }
    box.replaceChildren();
    const section = (title, items) => {
      const s = el('div', 'gi-section');
      s.appendChild(el('h2', null, title));
      if (!items.length) s.appendChild(el('div', 'gi-empty', 'Inga tidsscheman ännu'));
      for (const it of items) {
        const a = el('a', 'gi-item');
        a.href = '/gantt/' + enc(it.rel);
        a.appendChild(el('span', null, '📅'));
        a.appendChild(el('span', 'gi-name', it.name));
        if (it.folder) a.appendChild(el('span', 'gi-folder', it.folder));
        s.appendChild(a);
      }
      box.appendChild(s);
    };
    section('🔒 Mina', data.personal);
    for (const g of data.groups) section('👥 ' + g.group_name, g.items);
    if (data.truncated) box.appendChild(el('p', 'gi-empty', 'Listan är avkortad (max 500 scheman).'));
    const nb = $('gi-new');
    if (nb) nb.onclick = () => createSchedule(data.groups);
    try {
      const j = await (await fetch('/api/me/settings')).json();
      const p = el('p', 'gi-notify');
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = j.notify_email;
      const l = el('label'); l.append(cb, document.createTextNode(' 📧 Mejla mig när jag tilldelas en uppgift i ett tidsschema'));
      p.appendChild(l);
      if (!j.has_email) p.appendChild(el('span', null, ' (ditt konto har ingen e-postadress)'));
      cb.onchange = () => fetch('/api/me/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notify_email: cb.checked }) })
        .then(() => M.toast(cb.checked ? 'Du får mejl när du tilldelas uppgifter' : 'Notiserna är avstängda'));
      box.appendChild(p);
    } catch (_) { /* inställningen är inte kritisk */ }
  }

  if (!cfg.rel) { initIndex(); return; }

  // ═════════════════════════════════════════════════════════════════════════
  // Schemavyn (/gantt/<sökväg>)
  // ═════════════════════════════════════════════════════════════════════════
  const API = '/api/gantt/' + enc(cfg.rel);
  const CAN_EDIT = !!cfg.canEdit;
  const ROW = 28;
  const ZOOMS = { day: 30, week: 14, month: 4, quarter: 1.5 };
  const PAD = { day: 7, week: 14, month: 45, quarter: 120 };
  const MONTHS = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december'];
  const MON = ['jan', 'feb', 'mar', 'apr', 'maj', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];
  const WD = ['', 'M', 'T', 'O', 'T', 'F', 'L', 'S'];
  const CONSTRAINT_LABELS = { ASAP: 'Så snart som möjligt', SNET: 'Starta tidigast', FNET: 'Sluta tidigast', MSO: 'Måste starta' };
  const DEP_LABELS = { FS: 'Slut–start (FS)', SS: 'Start–start (SS)', FF: 'Slut–slut (FF)', SF: 'Start–slut (SF)' };

  let project = null, result = null, version = null;
  let selected = new Set(), anchorId = null;
  let visible = [];
  let undoStack = [], redoStack = [];
  let dirty = false, saveTimer = null, saveError = false;
  let dragging = null, editing = null;
  let origin = 0, px = 14;
  let tab = 'gantt';
  let showCritical = localStorage.getItem('gantt_critical') === '1';
  let showBaseline = localStorage.getItem('gantt_baseline') !== '0';
  let members = null; // konton som kan kopplas till resurser (förslag)
  const RES_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316'];
  const lsKey = k => `gantt_${k}:${cfg.rel}`;
  let zoom = localStorage.getItem(lsKey('zoom')) || null;
  let collapsed = new Set();
  try { collapsed = new Set(JSON.parse(localStorage.getItem(lsKey('collapsed')) || '[]')); } catch (_) { /* ignorera */ }

  const tbody = $('g-tbody'), thead = $('g-thead'), cbody = $('g-cbody'), chead = $('g-chead');
  const tip = el('div', 'g-tip');
  tip.style.display = 'none';
  document.body.appendChild(tip);

  // ── Laddning, normalisering ──────────────────────────────────────────────
  function normalize(p) {
    if (!p || typeof p !== 'object') p = {};
    p.format = 'doc-harbor-gantt';
    p.version = 1;
    if (typeof p.title !== 'string') p.title = cfg.name || '';
    if (G.parseISO(p.projectStart) === null) p.projectStart = G.toISO(G.todayDay());
    if (!p.calendar || typeof p.calendar !== 'object') p.calendar = {};
    if (!Array.isArray(p.calendar.workdays) || !p.calendar.workdays.length) p.calendar.workdays = [1, 2, 3, 4, 5];
    if (p.calendar.holidays === undefined) p.calendar.holidays = 'SE';
    if (!Array.isArray(p.calendar.exceptions)) p.calendar.exceptions = [];
    if (!Array.isArray(p.resources)) p.resources = [];
    if (!Array.isArray(p.tasks)) p.tasks = [];
    p.tasks = p.tasks.filter(t => t && typeof t === 'object');
    const ids = new Set();
    for (const t of p.tasks) {
      if (typeof t.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(t.id) || ids.has(t.id)) t.id = G.newId(p.tasks);
      ids.add(t.id);
      if (typeof t.name !== 'string') t.name = t.name == null ? '' : String(t.name);
      if (!Array.isArray(t.predecessors)) t.predecessors = [];
    }
    for (const t of p.tasks) {
      t.predecessors = t.predecessors.filter(x => x && ids.has(String(x.id)) && x.id !== t.id)
        .map(x => ({ id: String(x.id), type: G.DEP_TYPES.includes(x.type) ? x.type : 'FS', lag: Math.round(+x.lag || 0) }));
    }
    if (!('baselineSavedAt' in p)) p.baselineSavedAt = null;
    if (!p.view || typeof p.view !== 'object') p.view = {};
    G.normalizeLevels(p.tasks);
    return p;
  }

  // Tar bort kopplingar mellan en sammanfattning och dess egna deluppgifter (som MS Project).
  function cleanupLinks(p) {
    const ol = G.outline(p.tasks);
    const idx = new Map(p.tasks.map((t, i) => [t.id, i]));
    const related = (a, b) => {
      for (let x = ol.parent[b]; x >= 0; x = ol.parent[x]) if (x === a) return true;
      for (let x = ol.parent[a]; x >= 0; x = ol.parent[x]) if (x === b) return true;
      return false;
    };
    p.tasks.forEach((t, i) => {
      t.predecessors = t.predecessors.filter(x => idx.has(x.id) && !related(idx.get(x.id), i));
    });
  }

  function recompute() {
    result = G.schedule(project);
    G.applySchedule(project, result);
  }

  function setProject(p) {
    project = normalize(p);
    if (!zoom) zoom = ZOOMS[project.view.zoom] ? project.view.zoom : 'week';
    const ids = new Set(project.tasks.map(t => t.id));
    selected = new Set([...selected].filter(id => ids.has(id)));
    recompute();
    renderAll();
  }

  async function load() {
    let r;
    try { r = await fetch(API); } catch (_) { status('error', 'Ingen anslutning'); return false; }
    if (r.status === 422) {
      status('error', 'Trasig fil');
      $('g-errors').textContent = 'Filen är inte giltig JSON och kan inte visas som tidsschema. Öppna den som JSON (eller i historiken) för att rätta den.';
      return false;
    }
    if (!r.ok) { status('error', 'Kunde inte läsa schemat'); return false; }
    version = r.headers.get('X-Doc-Version');
    setProject(await r.json());
    status('ok', CAN_EDIT ? 'Sparat' : 'Endast läsning');
    return true;
  }

  // ── Ändringar, ångra, sparning ───────────────────────────────────────────
  function change(fn) {
    if (!CAN_EDIT || !project) return false;
    const before = JSON.stringify(project);
    if (fn(project) === false) return false;
    G.normalizeLevels(project.tasks);
    cleanupLinks(project);
    recompute();
    if (JSON.stringify(project) === before) { renderAll(); return false; }
    undoStack.push(before);
    if (undoStack.length > 100) undoStack.shift();
    redoStack = [];
    markDirty();
    renderAll();
    return true;
  }

  function undo() {
    if (!CAN_EDIT || !undoStack.length) return;
    redoStack.push(JSON.stringify(project));
    project = JSON.parse(undoStack.pop());
    recompute(); markDirty(); renderAll();
  }
  function redo() {
    if (!CAN_EDIT || !redoStack.length) return;
    undoStack.push(JSON.stringify(project));
    project = JSON.parse(redoStack.pop());
    recompute(); markDirty(); renderAll();
  }

  function status(kind, text) {
    const s = $('g-status');
    if (!s) return;
    s.className = 'g-status' + (kind === 'saving' ? ' saving' : kind === 'error' ? ' error' : '');
    s.textContent = text;
  }

  function markDirty() {
    dirty = true;
    saveError = false;
    status('saving', 'Ej sparat…');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveNow(), 1000);
  }

  const saveNow = M.saveQueue(async () => {
    if (!dirty || !project) return;
    dirty = false;
    status('saving', 'Sparar…');
    let r;
    try {
      r = await fetch(API, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'X-If-Version': version || '' },
        body: JSON.stringify(project),
      });
    } catch (_) {
      dirty = true;
      status('error', 'Ej sparat – ingen anslutning');
      clearTimeout(saveTimer);
      saveTimer = setTimeout(() => saveNow(), 5000);
      return;
    }
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      version = j.version;
      if (!dirty) status('ok', 'Sparat');
      return;
    }
    if (r.status === 409) { await onConflict(j); return; }
    saveError = true;
    status('error', 'Kunde inte spara');
    M.toast('Kunde inte spara: ' + (j.error || r.status), 6000);
  });

  async function onConflict(j) {
    if (j.data == null) {
      await M.dialog('Schemat är borttaget', 'Någon annan har tagit bort eller flyttat schemat.', null, [{ label: 'OK', value: 'ok', primary: true }]);
      status('error', 'Borttaget');
      return;
    }
    const r = await M.dialog(
      'Ändrat av någon annan',
      'Någon annan har sparat schemat sedan du öppnade det.\n\nLadda om för att se den senaste versionen (dina senaste ändringar försvinner), eller skriv över med din version.',
      null,
      [{ label: 'Skriv över', value: 'overwrite', danger: true }, { label: 'Ladda om', value: 'reload', primary: true }]
    );
    version = j.version;
    if (r.value === 'overwrite') {
      dirty = true;
      saveNow();
    } else {
      undoStack = []; redoStack = [];
      setProject(j.data);
      status('ok', 'Sparat');
    }
  }

  // Hämta andras ändringar när man inte själv håller på med något.
  async function refreshIfChanged() {
    if (!project || dirty || saveNow.busy() || dragging || editing || saveError || document.querySelector('dialog[open]')) return;
    let r;
    try { r = await fetch(API); } catch (_) { return; }
    if (!r.ok) return;
    const v = r.headers.get('X-Doc-Version');
    if (!v || v === version) return;
    const data = await r.json();
    if (dirty || editing || dragging) return;
    version = v;
    setProject(data);
    M.toast('Schemat har uppdaterats av någon annan');
  }

  window.addEventListener('beforeunload', e => {
    if (dirty || saveNow.busy()) { e.preventDefault(); e.returnValue = ''; }
  });

  // ── Urval och struktur ───────────────────────────────────────────────────
  const idxOf = id => project.tasks.findIndex(t => t.id === id);
  function selIdx() { return project.tasks.map((t, i) => selected.has(t.id) ? i : -1).filter(i => i >= 0); }
  function subtreeEnd(i) {
    const l = project.tasks[i].level;
    let j = i + 1;
    while (j < project.tasks.length && project.tasks[j].level > l) j++;
    return j; // exklusivt
  }
  // Markerade rader som inte ligger inuti en annan markerad rad
  function selRoots() {
    const out = [];
    let end = -1;
    for (const i of selIdx()) {
      if (i < end) continue;
      out.push(i);
      end = subtreeEnd(i);
    }
    return out;
  }
  function select(id, mode) {
    if (!id) { selected.clear(); anchorId = null; return; }
    if (mode === 'toggle') {
      if (selected.has(id)) selected.delete(id); else selected.add(id);
      anchorId = id;
    } else if (mode === 'range' && anchorId) {
      const a = visible.indexOf(idxOf(anchorId)), b = visible.indexOf(idxOf(id));
      if (a < 0 || b < 0) { selected = new Set([id]); anchorId = id; return; }
      selected = new Set(visible.slice(Math.min(a, b), Math.max(a, b) + 1).map(i => project.tasks[i].id));
    } else {
      selected = new Set([id]);
      anchorId = id;
    }
  }

  function newTask(milestone) {
    const t = { id: G.newId(project.tasks), name: milestone ? 'Ny milstolpe' : 'Ny uppgift', level: 1, duration: milestone ? 0 : 1, percent: 0, mode: 'auto', predecessors: [] };
    if (milestone) t.milestone = true;
    return t;
  }

  function addTask(milestone, atEnd) {
    let t;
    change(p => {
      t = newTask(milestone);
      const sel = selIdx();
      if (!sel.length || atEnd) {
        p.tasks.push(t);
        return;
      }
      const i = sel[sel.length - 1];
      const cur = p.tasks[i];
      const isSum = i + 1 < p.tasks.length && p.tasks[i + 1].level > cur.level;
      // Under en (utfälld) sammanfattning blir den nya raden första deluppgiften
      if (isSum && !collapsed.has(cur.id)) {
        t.level = cur.level + 1;
        p.tasks.splice(i + 1, 0, t);
      } else {
        t.level = cur.level;
        p.tasks.splice(isSum ? subtreeEnd(i) : i + 1, 0, t);
      }
    });
    if (t) {
      select(t.id);
      renderAll();
      startEdit(idxOf(t.id), 'name');
    }
  }

  function deleteSelected() {
    const roots = selRoots();
    if (!roots.length) return;
    const withKids = roots.filter(i => subtreeEnd(i) > i + 1);
    const doIt = () => change(p => {
      const remove = new Set();
      for (const i of roots) for (let j = i; j < subtreeEnd(i); j++) remove.add(p.tasks[j].id);
      p.tasks = p.tasks.filter(t => !remove.has(t.id));
      for (const t of p.tasks) t.predecessors = t.predecessors.filter(x => !remove.has(x.id));
      selected.clear();
    });
    if (withKids.length) {
      const n = withKids.reduce((s, i) => s + subtreeEnd(i) - i - 1, 0);
      M.dialog('Ta bort', `De markerade sammanfattningarna tas bort tillsammans med sina ${n} deluppgifter.`, null,
        [{ label: 'Avbryt', value: null }, { label: 'Ta bort', value: 'ok', danger: true }])
        .then(r => { if (r.value === 'ok') doIt(); });
    } else doIt();
  }

  function indent(dir) {
    change(p => {
      let changed = false;
      for (const i of selRoots()) {
        const t = p.tasks[i];
        const end = subtreeEnd(i);
        if (dir > 0) {
          if (i === 0 || p.tasks[i - 1].level < t.level) continue;
        } else if (t.level <= 1) continue;
        for (let j = i; j < end; j++) p.tasks[j].level += dir;
        changed = true;
      }
      return changed;
    });
  }

  function moveRow(dir) {
    const roots = selRoots();
    if (roots.length !== 1) { M.toast('Markera en rad att flytta'); return; }
    change(p => {
      const i = roots[0], l = p.tasks[i].level, end = subtreeEnd(i);
      if (dir < 0) {
        let s = i - 1;
        while (s >= 0 && p.tasks[s].level > l) s--;
        if (s < 0 || p.tasks[s].level !== l) return false;
        const block = p.tasks.splice(i, end - i);
        p.tasks.splice(s, 0, ...block);
      } else {
        if (end >= p.tasks.length || p.tasks[end].level !== l) return false;
        const nEnd = subtreeEnd(end);
        const block = p.tasks.splice(i, end - i);
        p.tasks.splice(nEnd - block.length, 0, ...block);
      }
    });
  }

  function linkSelected() {
    const sel = selIdx();
    if (sel.length < 2) { M.toast('Markera minst två uppgifter (Ctrl-klicka eller Skift-klicka)'); return; }
    let refused = 0;
    change(p => {
      for (let k = 1; k < sel.length; k++) {
        const pred = p.tasks[sel[k - 1]], succ = p.tasks[sel[k]];
        if (succ.predecessors.some(x => x.id === pred.id)) continue;
        if (G.wouldCreateCycle(p, pred.id, succ.id)) { refused++; continue; }
        succ.predecessors.push({ id: pred.id, type: 'FS', lag: 0 });
      }
    });
    if (refused) M.toast('Vissa kopplingar hoppades över (cirkulärt beroende eller sammanfattning ↔ deluppgift)');
  }

  function unlinkSelected() {
    const ids = new Set(selIdx().map(i => project.tasks[i].id));
    if (!ids.size) return;
    change(p => {
      if (ids.size === 1) {
        const [id] = ids;
        for (const t of p.tasks) {
          if (t.id === id) t.predecessors = [];
          else t.predecessors = t.predecessors.filter(x => x.id !== id);
        }
      } else {
        for (const t of p.tasks) if (ids.has(t.id)) t.predecessors = t.predecessors.filter(x => !ids.has(x.id));
      }
    });
  }

  function toggleCollapse(id) {
    if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
    try { localStorage.setItem(lsKey('collapsed'), JSON.stringify([...collapsed])); } catch (_) { /* ignorera */ }
    renderAll();
  }

  // ── Rendering: gemensamt ─────────────────────────────────────────────────
  function computeVisible() {
    visible = [];
    const hiddenUnder = [];
    project.tasks.forEach((t, i) => {
      const r = result.tasks[i];
      while (hiddenUnder.length && hiddenUnder[hiddenUnder.length - 1] >= r.level) hiddenUnder.pop();
      if (hiddenUnder.length) return;
      visible.push(i);
      if (r.isSummary && collapsed.has(t.id)) hiddenUnder.push(r.level);
    });
  }

  function renderAll() {
    if (!project) return;
    computeVisible();
    const title = project.title || cfg.name || '';
    $('g-title').textContent = title;
    document.title = 'doc-harbor - ' + title;
    const errs = [...new Set(result.errors.map(e => e.msg))];
    $('g-errors').textContent = errs.length ? '⚠ ' + errs.join(' · ') : '';
    fillDatalists();
    renderTable();
    renderChart();
    updateToolbar();
    if (tab === 'calendar') renderCalendar();
    if (tab === 'resources') renderResources();
  }

  // Bara markeringen har ändrats: rita inte om tabellen (då fungerar dubbelklick).
  function refreshSelection() {
    tbody.querySelectorAll('.g-row[data-i]').forEach(r => r.classList.toggle('sel', selected.has(project.tasks[+r.dataset.i].id)));
    renderChart();
    updateToolbar();
  }

  function updateToolbar() {
    const tb = $('g-toolbar');
    const has = selected.size > 0;
    tb.querySelectorAll('[data-act]').forEach(b => {
      const a = b.dataset.act;
      if (['outdent', 'indent', 'up', 'down', 'delete', 'unlink', 'info'].includes(a)) b.disabled = !has;
      if (a === 'link') b.disabled = selected.size < 2;
      if (a === 'undo') b.disabled = !undoStack.length;
      if (a === 'redo') b.disabled = !redoStack.length;
    });
    tb.querySelectorAll('[data-zoom]').forEach(b => b.classList.toggle('active', b.dataset.zoom === zoom));
    tb.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    tb.querySelectorAll('[data-act=critical]').forEach(b => b.classList.toggle('active', showCritical));
    tb.querySelectorAll('[data-act=baseline]').forEach(b => {
      b.classList.toggle('active', !!project.baselineSavedAt && showBaseline);
      b.title = project.baselineSavedAt ? `Baslinje sparad ${project.baselineSavedAt.slice(0, 16).replace('T', ' ')}` : 'Spara en baslinje att jämföra med';
    });
  }

  // ── Tabellen ─────────────────────────────────────────────────────────────
  const COLS = [
    { key: 'id', cls: 'col-id num', head: '#' },
    { key: 'info', cls: 'col-info', head: 'ℹ' },
    { key: 'wbs', cls: 'col-wbs', head: 'WBS' },
    { key: 'name', cls: 'col-name', head: 'Namn', edit: () => true },
    { key: 'dur', cls: 'col-dur r', head: 'Varaktighet', edit: r => !r.isSummary },
    { key: 'start', cls: 'col-start r', head: 'Start', edit: r => !r.isSummary },
    { key: 'finish', cls: 'col-finish r', head: 'Slut', edit: r => !r.isSummary },
    { key: 'pred', cls: 'col-pred', head: 'Föregångare', edit: () => true },
    { key: 'pct', cls: 'col-pct r', head: '% klart', edit: r => !r.isSummary },
    { key: 'res', cls: 'col-res', head: 'Resurser', edit: r => !r.isSummary },
    { key: 'var', cls: 'col-var r', head: 'Avvikelse', show: () => !!project.baselineSavedAt },
  ];
  const cols = () => COLS.filter(c => !c.show || c.show());

  // Avvikelse mot baslinjen i arbetsdagar (positivt = senare än planerat)
  function variance(t, r) {
    const b = t.baseline && G.parseISO(t.baseline.finish);
    if (b === null || b === undefined || !b) return null;
    const cal = result.calendar;
    const f = G.parseISO(r.finish); // visat slutdatum (en milstolpe kan visas dagen före r.f)
    if (f === b) return 0;
    return f > b ? cal.workdaysBetween(b + 1, f + 1) : -cal.workdaysBetween(f + 1, b + 1);
  }

  const resName = id => { const r = project.resources.find(x => x.id === id); return r ? (r.name || r.id) : ''; };
  function formatAssignments(t) {
    return (t.assignments || []).map(a => {
      const n = resName(a.resource);
      if (!n) return null;
      const u = a.units === undefined ? 100 : a.units;
      return u === 100 ? n : `${n}[${u}%]`;
    }).filter(Boolean).join('; ');
  }
  // "Anna; Bo[50%]" → tilldelningar; okända namn blir nya resurser (som i MS Project)
  function parseAssignments(text, p) {
    const out = [];
    for (const part of String(text || '').split(/[;,]/).map(x => x.trim()).filter(Boolean)) {
      const m = /^(.+?)\s*(?:\[\s*(\d{1,4})\s*%?\s*\])?$/.exec(part);
      if (!m) continue;
      const name = m[1].trim().slice(0, 200);
      let r = p.resources.find(x => (x.name || '').toLowerCase() === name.toLowerCase());
      if (!r) {
        if (p.resources.length >= 200) continue;
        r = { id: 'r' + Math.random().toString(36).slice(2, 9), name, maxUnits: 100, color: RES_COLORS[p.resources.length % RES_COLORS.length], absences: [] };
        p.resources.push(r);
      }
      if (!out.some(a => a.resource === r.id)) out.push({ resource: r.id, units: m[2] ? Math.min(1000, +m[2]) : 100 });
    }
    return out;
  }

  function renderTable() {
    const hr = el('div', 'g-hrow');
    for (const c of cols()) hr.appendChild(el('div', 'g-c ' + c.cls, c.head));
    thead.replaceChildren(hr);
    const indexById = new Map(project.tasks.map((t, i) => [t.id, i]));
    const frag = document.createDocumentFragment();
    for (const i of visible) {
      const t = project.tasks[i], r = result.tasks[i];
      const row = el('div', 'g-row' + (selected.has(t.id) ? ' sel' : '') + (r.isSummary ? ' summary' : ''));
      row.dataset.i = i;
      for (const c of cols()) {
        const cell = el('div', 'g-c ' + c.cls);
        cell.dataset.col = c.key;
        if (CAN_EDIT && c.edit && c.edit(r)) cell.classList.add('edit-ok');
        switch (c.key) {
          case 'id': cell.textContent = String(i + 1); break;
          case 'info': {
            const icons = [];
            const tips = [];
            if (r.warnings.length) { icons.push('⚠'); tips.push(...r.warnings); }
            if (t.mode === 'manual') { icons.push('📌'); tips.push('Manuellt schemalagd'); }
            else if (t.constraint && t.constraint.type && t.constraint.type !== 'ASAP' && !r.isSummary) {
              icons.push('📅'); tips.push(`${CONSTRAINT_LABELS[t.constraint.type] || t.constraint.type} ${t.constraint.date || ''}`);
            }
            if (t.notes) { icons.push('📝'); tips.push(t.notes.length > 200 ? t.notes.slice(0, 200) + '…' : t.notes); }
            cell.textContent = icons.slice(0, 2).join('');
            if (tips.length) cell.title = tips.join('\n');
            break;
          }
          case 'wbs': cell.textContent = r.wbs; break;
          case 'name': {
            cell.style.paddingLeft = `${0.3 + (r.level - 1) * 1.05}rem`;
            const tog = el('span', 'g-tog', r.isSummary ? (collapsed.has(t.id) ? '▸' : '▾') : '');
            if (r.isSummary) tog.dataset.toggle = t.id;
            cell.appendChild(tog);
            cell.appendChild(el('span', 'txt', t.name || ''));
            if (r.isMilestone) cell.appendChild(el('span', 'g-ico', '◆'));
            cell.title = t.name || '';
            break;
          }
          case 'dur': cell.textContent = r.duration + ' d'; break;
          case 'start': cell.textContent = r.start; break;
          case 'finish': cell.textContent = r.finish; break;
          case 'pred': cell.textContent = G.formatPredecessors(t, indexById); cell.title = cell.textContent; break;
          case 'pct': cell.textContent = r.percent + ' %'; break;
          case 'res': cell.textContent = r.isSummary ? '' : formatAssignments(t); cell.title = cell.textContent; break;
          case 'var': {
            const v = variance(t, r);
            if (v !== null) {
              cell.textContent = (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v) + ' d';
              if (v > 0) cell.style.color = '#cf222e';
              else if (v < 0) cell.style.color = '#1a7f37';
            }
            break;
          }
        }
        row.appendChild(cell);
      }
      frag.appendChild(row);
    }
    if (CAN_EDIT) {
      const add = el('div', 'g-row');
      add.dataset.add = '1';
      const c = el('div', 'g-c', '＋ Ny uppgift…');
      c.style.cssText = 'color:var(--text-muted);cursor:pointer;padding-left:0.8rem;border-right:none;';
      add.appendChild(c);
      frag.appendChild(add);
    }
    const spacer = el('div');
    spacer.style.height = (ROW * 3) + 'px';
    frag.appendChild(spacer);
    const st = tbody.scrollTop, sl = tbody.scrollLeft;
    tbody.replaceChildren(frag);
    tbody.scrollTop = st; tbody.scrollLeft = sl;
  }

  // Redigering direkt i cellen
  function startEdit(i, key) {
    if (!CAN_EDIT || i < 0) return;
    const r = result.tasks[i], t = project.tasks[i];
    const col = cols().find(c => c.key === key);
    if (!col || !col.edit || !col.edit(r)) return;
    const row = tbody.querySelector(`.g-row[data-i="${i}"]`);
    const cell = row && row.querySelector(`[data-col="${key}"]`);
    if (!cell) return;
    const input = el('input');
    const indexById = new Map(project.tasks.map((x, k) => [x.id, k]));
    switch (key) {
      case 'name': input.type = 'text'; input.value = t.name || ''; input.maxLength = 500; break;
      case 'dur': input.type = 'text'; input.value = String(r.duration); break;
      case 'start': input.type = 'date'; input.value = r.start; break;
      case 'finish': input.type = 'date'; input.value = r.finish; break;
      case 'pred': input.type = 'text'; input.value = G.formatPredecessors(t, indexById); input.placeholder = 't.ex. 3; 5SS+2'; break;
      case 'pct': input.type = 'number'; input.min = 0; input.max = 100; input.step = 5; input.value = String(r.percent); break;
      case 'res': input.type = 'text'; input.value = formatAssignments(t); input.placeholder = 't.ex. Anna; Bo[50%]'; input.setAttribute('list', 'g-res-names'); break;
    }
    cell.replaceChildren(input);
    cell.style.paddingLeft = key === 'name' ? cell.style.paddingLeft : '';
    editing = { i, key, id: t.id };
    input.focus();
    if (input.select) try { input.select(); } catch (_) { /* datumfält */ }
    let done = false;
    const finish = (commit, move) => {
      if (done) return;
      done = true;
      editing = null;
      if (commit) commitEdit(t.id, key, input.value);
      else renderAll();
      if (move) {
        const ni = idxOf(t.id);
        if (move === 'next-col') {
          const editable = cols().filter(c => c.edit && c.edit(result.tasks[ni])).map(c => c.key);
          const k = editable[editable.indexOf(key) + 1];
          if (k) startEdit(ni, k);
        } else if (move === 'next-row') {
          const vi = visible.indexOf(ni);
          if (vi >= 0 && vi + 1 < visible.length) { select(project.tasks[visible[vi + 1]].id); renderAll(); }
        }
      }
      $('g-main').focus({ preventScroll: true });
    };
    input.addEventListener('keydown', e => {
      e.stopPropagation();
      if (e.key === 'Enter') { e.preventDefault(); finish(true, 'next-row'); }
      else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      else if (e.key === 'Tab') { e.preventDefault(); finish(true, e.shiftKey ? null : 'next-col'); }
    });
    input.addEventListener('blur', () => setTimeout(() => finish(true), 0));
  }

  function commitEdit(id, key, value) {
    const i = idxOf(id);
    if (i < 0) return;
    const r = result.tasks[i];
    value = String(value).trim();
    switch (key) {
      case 'name':
        change(p => { p.tasks[i].name = value.slice(0, 500); });
        return;
      case 'dur': {
        const d = G.parseDuration(value);
        if (d === null) { M.toast('Ange antal arbetsdagar, t.ex. 5, 5d eller 2v (veckor)'); renderAll(); return; }
        change(p => { p.tasks[i].duration = d; p.tasks[i].milestone = d === 0; });
        return;
      }
      case 'start': {
        if (!value || value === r.start) { renderAll(); return; }
        if (G.parseISO(value) === null) { M.toast('Ogiltigt datum'); renderAll(); return; }
        change(p => setStart(p.tasks[i], value));
        return;
      }
      case 'finish': {
        if (!value || value === r.finish) { renderAll(); return; }
        const day = G.parseISO(value);
        if (day === null) { M.toast('Ogiltigt datum'); renderAll(); return; }
        if (r.isMilestone) { change(p => setStart(p.tasks[i], value)); return; }
        if (day < r.s) { M.toast('Slutdatumet ligger före start'); renderAll(); return; }
        const d = result.calendar.workdaysBetween(r.s, day + 1);
        change(p => { p.tasks[i].duration = Math.max(1, d); });
        return;
      }
      case 'pred': {
        const { preds, errors } = G.parsePredecessors(value, project.tasks);
        if (errors.length) { M.toast(errors.join(' · '), 5000); renderAll(); return; }
        if (!applyPreds(i, preds)) renderAll();
        return;
      }
      case 'pct': {
        const n = Math.round(+value);
        if (!Number.isFinite(n)) { renderAll(); return; }
        change(p => { p.tasks[i].percent = Math.max(0, Math.min(100, n)); });
        return;
      }
      case 'res':
        change(p => {
          const a = parseAssignments(value, p);
          if (a.length) p.tasks[i].assignments = a; else delete p.tasks[i].assignments;
        });
    }
  }

  // Start i tabell/drag: en automatisk uppgift får "Starta tidigast" (som i MS Project),
  // en manuell uppgift får sitt startdatum.
  function setStart(t, iso) {
    if (t.mode === 'manual') t.start = iso;
    else t.constraint = { type: 'SNET', date: iso };
  }

  function applyPreds(i, preds) {
    const cand = JSON.parse(JSON.stringify(project));
    cand.tasks[i].predecessors = preds;
    const res = G.schedule(cand);
    if (res.errors.length > result.errors.length) {
      M.toast('Går inte: ' + res.errors[res.errors.length - 1].msg, 5000);
      return false;
    }
    return change(p => { p.tasks[i].predecessors = preds; }) || true;
  }

  // ── Diagrammet ───────────────────────────────────────────────────────────
  const X = d => (d - origin) * px;

  function renderChart() {
    px = ZOOMS[zoom] || 14;
    const cal = result.calendar;
    const today = G.todayDay();
    let min = result.minDay, max = result.maxDay;
    if (!project.tasks.length) { min = result.projectStart; max = min + 30; }
    // Början på en hel period, så att skalan börjar snyggt
    let o = min - PAD[zoom];
    if (zoom === 'day' || zoom === 'week') o -= (G.weekday(o) - 1);
    else { const d = new Date(o * 86400000); o = G.fromYMD(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); }
    const prevOrigin = origin;
    origin = o;
    const end = Math.max(max + PAD[zoom] * 2, origin + Math.ceil((cbody.clientWidth || 800) / px));
    const width = Math.ceil(X(end));
    const height = Math.max((visible.length + 4) * ROW, (cbody.clientHeight || 0) - 2);

    // Tidsskala
    const sc = sv('svg', { width, height: 44 });
    scale(sc, end, cal);
    chead.replaceChildren(sc);

    const svg = sv('svg', { width, height, id: 'g-svg' });
    const defs = sv('defs');
    const mk = sv('marker', { id: 'g-arrow', viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 7, markerHeight: 7, markerUnits: 'userSpaceOnUse', orient: 'auto-start-reverse' });
    mk.appendChild(sv('path', { d: 'M0,0 L8,4 L0,8 z', fill: '#6e7781' }));
    defs.appendChild(mk);
    const mk2 = mk.cloneNode(true);
    mk2.setAttribute('id', 'g-arrow-hl');
    mk2.firstChild.setAttribute('fill', getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#0969da');
    defs.appendChild(mk2);
    svg.appendChild(defs);

    // Markerade rader
    visible.forEach((i, vi) => {
      if (selected.has(project.tasks[i].id)) svg.appendChild(sv('rect', { class: 'g-rowsel', x: 0, y: vi * ROW, width, height: ROW }));
    });
    // Lediga dagar
    if (zoom !== 'quarter') {
      let runStart = null;
      for (let d = origin; d <= end; d++) {
        const off = !cal.isWorkday(d);
        if (off && runStart === null) runStart = d;
        if ((!off || d === end) && runStart !== null) {
          svg.appendChild(sv('rect', { class: 'g-off', x: X(runStart), y: 0, width: (d - runStart + (off ? 1 : 0)) * px, height }));
          runStart = null;
        }
      }
    }
    // Rutnät på periodgränser
    for (const b of periodBounds(origin, end, zoom === 'day' ? 'week' : zoom === 'week' ? 'week' : zoom === 'month' ? 'month' : 'quarter')) {
      svg.appendChild(sv('line', { class: 'g-grid', x1: X(b), x2: X(b), y1: 0, y2: height, 'stroke-opacity': 0.5 }));
    }
    // Idag
    if (today >= origin && today <= end) {
      svg.appendChild(sv('line', { class: 'g-today', x1: X(today + 0.5), x2: X(today + 0.5), y1: 0, y2: height }));
    }

    // Beroendepilar
    const rowOf = new Map(visible.map((i, vi) => [i, vi]));
    const depLayer = sv('g');
    project.tasks.forEach((t, i) => {
      if (!rowOf.has(i)) return;
      for (const pr of t.predecessors) {
        const pi = result.byId.get(pr.id);
        if (pi === undefined || !rowOf.has(pi)) continue;
        const hl = selected.has(t.id) || selected.has(pr.id)
          || (showCritical && result.tasks[i].critical && result.tasks[pi].critical);
        depLayer.appendChild(sv('path', {
          class: 'g-dep' + (hl ? ' hl' : ''), d: depPath(result.tasks[pi], rowOf.get(pi), result.tasks[i], rowOf.get(i), pr.type),
          'marker-end': `url(#${hl ? 'g-arrow-hl' : 'g-arrow'})`,
        }));
      }
    });
    svg.appendChild(depLayer);

    // Frånvaro för resurserna på den markerade uppgiften
    if (selected.size === 1) {
      const si = idxOf([...selected][0]);
      const rs = si >= 0 ? (result.tasks[si].resources || []) : [];
      for (const a of rs) {
        const res = result.resources.get(a.id);
        if (!res) continue;
        for (const d of res.absent.keys()) {
          if (d < origin || d > end || !cal.isWorkday(d)) continue;
          const rect = sv('rect', { x: X(d), y: 0, width: px, height, fill: 'rgba(245,158,11,0.18)' });
          rect.appendChild(sv('title', null, `${res.name}: ${res.absent.get(d)}`));
          svg.appendChild(rect);
        }
      }
    }

    // Baslinje (grå stapel under den aktuella)
    if (showBaseline && project.baselineSavedAt) {
      visible.forEach((i, vi) => {
        const b = project.tasks[i].baseline;
        const bs = b && G.parseISO(b.start), bf = b && G.parseISO(b.finish);
        if (bs === null || bf === null || bs === undefined || bf === undefined) return;
        const y = vi * ROW;
        const w = Math.max(X(bf + 1) - X(bs), 3);
        svg.appendChild(sv('rect', { class: 'g-base', x: X(bs), y: y + 22, width: (b.duration === 0 ? 6 : w), height: 4, rx: 1 }));
      });
    }

    // Staplar
    visible.forEach((i, vi) => {
      const t = project.tasks[i], r = result.tasks[i];
      const y = vi * ROW;
      const g = sv('g', { class: 'g-taskgrp', 'data-i': i });
      const x0 = X(r.x0), x1 = X(r.x1);
      let labelX;
      if (r.isSummary) {
        const w = Math.max(x1 - x0, 2);
        g.appendChild(sv('path', {
          class: 'g-sum' + (showCritical && r.critical ? ' crit' : ''),
          d: `M${x0},${y + 8} h${w} v8 l-5,5 l-5,-5 H${x0 + 10} l-5,5 l-5,-5 z`.replace(/H(\S+) l-5,5 l-5,-5 z/, (m, a) => (w < 12 ? 'z' : m)),
        }));
        labelX = x1 + 6;
      } else if (r.isMilestone) {
        const cx = x0, cy = y + ROW / 2;
        g.appendChild(sv('path', { class: 'g-ms' + (showCritical && r.critical ? ' crit' : ''), d: `M${cx},${cy - 7} L${cx + 7},${cy} L${cx},${cy + 7} L${cx - 7},${cy} z`, 'data-drag': 'move' }));
        labelX = cx + 11;
        if (CAN_EDIT) g.appendChild(sv('circle', { class: 'g-link', cx: cx + 13, cy, r: 4, 'data-drag': 'link' }));
        if (CAN_EDIT) labelX += 10;
      } else {
        const w = Math.max(x1 - x0, 3);
        const color = !showCritical && r.resources && r.resources.length === 1 ? (result.resources.get(r.resources[0].id) || {}).color : null;
        const bar = sv('rect', { class: 'g-bar' + (t.mode === 'manual' ? ' manual' : '') + (showCritical && r.critical ? ' crit' : ''), x: x0, y: y + 7, width: w, height: 14, rx: 3, 'data-drag': 'move' });
        if (color && /^#[0-9a-fA-F]{6}$/.test(color) && t.mode !== 'manual') bar.style.fill = color;
        g.appendChild(bar);
        if (r.percent > 0) g.appendChild(sv('rect', { class: 'g-bar-prog', x: x0, y: y + 11, width: w * r.percent / 100, height: 6, rx: 2 }));
        if (CAN_EDIT) {
          g.appendChild(sv('rect', { class: 'g-handle', x: x0 + w - 4, y: y + 5, width: 8, height: 18, 'data-drag': 'resize' }));
          g.appendChild(sv('circle', { class: 'g-link', cx: x0 + w + 10, cy: y + ROW / 2, r: 4, 'data-drag': 'link' }));
        }
        labelX = x0 + w + (CAN_EDIT ? 18 : 6);
      }
      if (r.warnings.length) g.appendChild(sv('circle', { class: 'g-warn', cx: x0 - 6, cy: y + ROW / 2, r: 3 }));
      const label = r.isMilestone ? `${t.name || ''}  ${r.start}` : (t.name || '');
      const txt = sv('text', { x: labelX, y: y + ROW / 2 + 4, 'pointer-events': 'none' }, label);
      if (!r.isSummary && r.resources && r.resources.length) {
        const ts = sv('tspan', { class: 'g-reslabel' }, '  ' + r.resources.map(a => a.units === 100 ? a.name : `${a.name}[${a.units}%]`).join(', '));
        txt.appendChild(ts);
      }
      g.appendChild(txt);
      svg.appendChild(g);
    });

    const st = cbody.scrollTop;
    let sl = cbody.scrollLeft;
    if (prevOrigin && prevOrigin !== origin) sl += (prevOrigin - origin) * px;
    cbody.replaceChildren(svg);
    cbody.scrollTop = st;
    cbody.scrollLeft = sl;
    chead.scrollLeft = cbody.scrollLeft;
  }

  function depPath(p, pRow, s, sRow, type) {
    const ay = pRow * ROW + ROW / 2, by = sRow * ROW + ROW / 2;
    const msA = p.isMilestone ? 7 : 0, msB = s.isMilestone ? 7 : 0;
    const fromEnd = type === 'FS' || type === 'FF';
    const toStart = type === 'FS' || type === 'SS';
    const ax = fromEnd ? X(p.x1) + msA : X(p.x0) - msA;
    const bx = toStart ? X(s.x0) - msB : X(s.x1) + msB;
    const aDir = fromEnd ? 1 : -1, bDir = toStart ? 1 : -1;
    const gap = 7;
    const a2 = ax + aDir * gap, b2 = bx - bDir * gap;
    const direct = bDir > 0 ? b2 >= a2 : b2 <= a2;
    if (direct && aDir === bDir) return `M${ax},${ay} H${a2} V${by} H${bx}`;
    if (direct) return `M${ax},${ay} H${aDir > 0 ? Math.max(a2, b2) : Math.min(a2, b2)} V${by} H${bx}`;
    const midY = ay + (by > ay ? 1 : -1) * ROW / 2;
    return `M${ax},${ay} H${a2} V${midY} H${b2} V${by} H${bx}`;
  }

  function periodBounds(from, to, unit) {
    const out = [];
    for (let d = from; d <= to; d++) {
      const dt = new Date(d * 86400000);
      const m = dt.getUTCMonth(), day = dt.getUTCDate();
      if (unit === 'week' && G.weekday(d) === 1) out.push(d);
      else if (unit === 'month' && day === 1) out.push(d);
      else if (unit === 'quarter' && day === 1 && m % 3 === 0) out.push(d);
      else if (unit === 'year' && day === 1 && m === 0) out.push(d);
      else if (unit === 'day') out.push(d);
    }
    return out;
  }

  function scale(svg, end, cal) {
    const tiers = {
      day: ['week', 'day'], week: ['month', 'week'], month: ['year', 'month'], quarter: ['year', 'quarter'],
    }[zoom];
    const label = (unit, d) => {
      const dt = new Date(d * 86400000);
      const y = dt.getUTCFullYear(), m = dt.getUTCMonth();
      switch (unit) {
        case 'day': return zoom === 'day' ? `${WD[G.weekday(d)]} ${dt.getUTCDate()}` : '';
        case 'week': return zoom === 'day' ? `v. ${G.isoWeek(d)} · ${dt.getUTCDate()} ${MON[m]} ${y}` : `v${G.isoWeek(d)}`;
        case 'month': return zoom === 'week' ? `${MONTHS[m]} ${y}` : (px * 30 > 60 ? MONTHS[m] : MON[m]);
        case 'quarter': return `K${Math.floor(m / 3) + 1}`;
        case 'year': return String(y);
      }
      return '';
    };
    tiers.forEach((unit, ti) => {
      const y0 = ti * 22;
      let bounds = periodBounds(origin, end, unit);
      const partialFirst = !bounds.length || bounds[0] > origin;
      if (partialFirst) bounds = [origin, ...bounds];
      bounds.forEach((b, k) => {
        const nb = bounds[k + 1] !== undefined ? bounds[k + 1] : end;
        if (unit === 'day' && !cal.isWorkday(b)) svg.appendChild(sv('rect', { class: 'g-off', x: X(b), y: y0, width: px, height: 22 }));
        svg.appendChild(sv('line', { class: 'g-grid', x1: X(b), x2: X(b), y1: y0, y2: y0 + 22 }));
        const w = X(nb) - X(b);
        const text = label(unit, b);
        // Texten får inte rinna in i nästa period (t.ex. en kort första period)
        const partial = (k === 0 && partialFirst) || k === bounds.length - 1;
        if (text && w > 14 && (!partial || w > text.length * 6.5 + 8)) {
          const t = sv('text', { x: X(b) + 4, y: y0 + 15, class: ti === 0 ? 'top' : '' }, text);
          svg.appendChild(t);
        }
      });
      svg.appendChild(sv('line', { class: 'g-grid', x1: 0, x2: X(end), y1: y0 + 22, y2: y0 + 22 }));
    });
  }

  // ── Dra i diagrammet ─────────────────────────────────────────────────────
  function rowAtY(clientY) {
    const rect = cbody.getBoundingClientRect();
    const vi = Math.floor((clientY - rect.top + cbody.scrollTop) / ROW);
    return visible[vi];
  }

  function showTip(e, text) {
    tip.textContent = text;
    tip.style.display = '';
    tip.style.left = Math.min(e.clientX + 14, window.innerWidth - 330) + 'px';
    tip.style.top = (e.clientY + 16) + 'px';
  }
  function hideTip() { tip.style.display = 'none'; }

  function taskTip(i) {
    const t = project.tasks[i], r = result.tasks[i];
    const lines = [t.name || '(namnlös)'];
    if (r.isMilestone) lines.push(`Milstolpe ${r.start}`);
    else lines.push(`${r.start} – ${r.finish} (${G.formatDuration(r.duration)})`, `${r.percent} % klart`);
    if (t.mode === 'manual') lines.push('Manuellt schemalagd');
    if (r.resources && r.resources.length) lines.push('Resurser: ' + r.resources.map(a => a.units === 100 ? a.name : `${a.name} ${a.units} %`).join(', '));
    if (r.float !== undefined && r.float !== null) lines.push(r.critical ? 'Kritisk (ingen marginal)' : `Marginal: ${G.formatDuration(r.float)}`);
    if (t.baseline && t.baseline.finish) {
      const v = variance(t, r);
      lines.push(`Baslinje: ${t.baseline.start} – ${t.baseline.finish}${v ? ` (${v > 0 ? '+' : ''}${v} d)` : ''}`);
    }
    lines.push(...r.warnings.map(w => '⚠ ' + w));
    return lines.join('\n');
  }

  cbody.addEventListener('pointermove', e => {
    if (dragging) return;
    const g = e.target.closest && e.target.closest('.g-taskgrp');
    if (g) showTip(e, taskTip(+g.dataset.i)); else hideTip();
  });
  cbody.addEventListener('pointerleave', () => { if (!dragging) hideTip(); });

  cbody.addEventListener('pointerdown', e => {
    if (e.button !== 0) return;
    const g = e.target.closest('.g-taskgrp');
    const kind = e.target.getAttribute && e.target.getAttribute('data-drag');
    if (g && kind && CAN_EDIT && !result.tasks[+g.dataset.i].isSummary) {
      const i = +g.dataset.i;
      e.preventDefault();
      cbody.setPointerCapture(e.pointerId);
      dragging = { kind, i, id: project.tasks[i].id, x: e.clientX, y: e.clientY, moved: false, ghost: null, extra: e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'range' : null };
      if (kind === 'link') g.classList.add('linking');
      return;
    }
    const i = g ? +g.dataset.i : rowAtY(e.clientY);
    if (i === undefined) { select(null); refreshSelection(); return; }
    select(project.tasks[i].id, e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'range' : null);
    refreshSelection();
  });

  cbody.addEventListener('pointermove', e => {
    if (!dragging) return;
    const dx = e.clientX - dragging.x;
    if (!dragging.moved && Math.abs(dx) < 4 && Math.abs(e.clientY - dragging.y) < 4) return;
    dragging.moved = true;
    const r = result.tasks[dragging.i];
    const vi = visible.indexOf(dragging.i);
    const y = vi * ROW;
    const svg = $('g-svg');
    if (!dragging.ghost) {
      dragging.ghost = sv(dragging.kind === 'link' ? 'line' : 'rect', { class: 'g-ghost' });
      svg.appendChild(dragging.ghost);
    }
    const days = Math.round(dx / px);
    const cal = result.calendar;
    if (dragging.kind === 'move') {
      const ns = cal.nextWorkday(r.s + days);
      const ne = r.isMilestone ? ns : cal.addWorkdays(ns, r.duration - 1) + 1;
      Object.assign(dragging, { newStart: ns });
      setAttrs(dragging.ghost, { x: X(ns) - (r.isMilestone ? 7 : 0), y: y + 5, width: Math.max(X(ne) - X(ns), 14), height: 18 });
      showTip(e, `Start: ${G.toISO(ns)}${r.isMilestone ? '' : `\nSlut: ${G.toISO(ne - 1)}`}`);
    } else if (dragging.kind === 'resize') {
      const lastDay = Math.max(r.s, r.x1 - 1 + days);
      const d = Math.max(1, cal.workdaysBetween(r.s, lastDay + 1));
      const ne = cal.addWorkdays(r.s, d - 1) + 1;
      dragging.newDuration = d;
      setAttrs(dragging.ghost, { x: X(r.s), y: y + 5, width: X(ne) - X(r.s), height: 18 });
      showTip(e, `Varaktighet: ${G.formatDuration(d)}\nSlut: ${G.toISO(ne - 1)}`);
    } else if (dragging.kind === 'link') {
      const rect = cbody.getBoundingClientRect();
      const sx = X(r.isMilestone ? r.x0 : r.x1) + (r.isMilestone ? 13 : 10);
      setAttrs(dragging.ghost, { x1: sx, y1: y + ROW / 2, x2: e.clientX - rect.left + cbody.scrollLeft, y2: e.clientY - rect.top + cbody.scrollTop });
      const target = rowAtY(e.clientY);
      const tt = target !== undefined && target !== dragging.i ? project.tasks[target] : null;
      showTip(e, tt ? `Koppla: ${project.tasks[dragging.i].name || ''} → ${tt.name || ''}` : 'Släpp på uppgiften som ska följa efter');
    }
  });

  function setAttrs(e, a) { for (const k in a) e.setAttribute(k, a[k]); }

  function endDrag(e, cancel) {
    if (!dragging) return;
    const d = dragging;
    dragging = null;
    hideTip();
    if (cancel || !d.moved) {
      if (!cancel) { select(d.id, d.extra); }
      refreshSelection();
      return;
    }
    const i = idxOf(d.id);
    if (d.kind === 'move' && d.newStart !== undefined) {
      if (d.newStart === result.tasks[i].s) { renderAll(); return; }
      change(p => setStart(p.tasks[i], G.toISO(d.newStart)));
    } else if (d.kind === 'resize' && d.newDuration) {
      change(p => { p.tasks[i].duration = d.newDuration; p.tasks[i].milestone = false; });
    } else if (d.kind === 'link') {
      const target = rowAtY(e.clientY);
      if (target === undefined || target === i) { renderAll(); return; }
      const succ = project.tasks[target];
      if (succ.predecessors.some(x => x.id === d.id)) { renderAll(); return; }
      if (G.wouldCreateCycle(project, d.id, succ.id)) { M.toast('Går inte: det skulle ge ett cirkulärt beroende'); renderAll(); return; }
      change(p => { p.tasks[target].predecessors.push({ id: d.id, type: 'FS', lag: 0 }); });
    } else renderAll();
  }
  cbody.addEventListener('pointerup', e => endDrag(e, false));
  cbody.addEventListener('pointercancel', e => endDrag(e, true));
  cbody.addEventListener('dblclick', e => {
    const g = e.target.closest('.g-taskgrp');
    const i = g ? +g.dataset.i : rowAtY(e.clientY);
    if (i !== undefined) openInfo(i);
  });

  // ── Tabellens mus/tangentbord ────────────────────────────────────────────
  let clickWasSelected = false;
  tbody.addEventListener('pointerdown', e => {
    if (editing || e.button !== 0) return;
    const row = e.target.closest('.g-row');
    if (!row) return;
    if (row.dataset.add) { addTask(false, true); return; }
    if (e.target.dataset.toggle) { toggleCollapse(e.target.dataset.toggle); return; }
    const i = +row.dataset.i;
    const id = project.tasks[i].id;
    clickWasSelected = selected.size === 1 && selected.has(id) && !e.ctrlKey && !e.metaKey && !e.shiftKey;
    select(id, e.ctrlKey || e.metaKey ? 'toggle' : e.shiftKey ? 'range' : null);
    refreshSelection();
  });
  tbody.addEventListener('click', e => {
    if (editing) return;
    const cell = e.target.closest('.g-c');
    const row = e.target.closest('.g-row');
    if (!cell || !row || row.dataset.add) return;
    if (clickWasSelected && cell.classList.contains('edit-ok')) startEdit(+row.dataset.i, cell.dataset.col);
  });
  tbody.addEventListener('dblclick', e => {
    const row = e.target.closest('.g-row');
    if (!row || row.dataset.add || editing) return;
    const cell = e.target.closest('.g-c');
    if (cell && cell.classList.contains('edit-ok')) startEdit(+row.dataset.i, cell.dataset.col);
    else openInfo(+row.dataset.i);
  });

  // Synkad rullning
  let syncing = false;
  tbody.addEventListener('scroll', () => {
    thead.scrollLeft = tbody.scrollLeft;
    if (syncing) { syncing = false; return; }
    if (Math.abs(cbody.scrollTop - tbody.scrollTop) > 1) { syncing = true; cbody.scrollTop = tbody.scrollTop; }
  });
  cbody.addEventListener('scroll', () => {
    chead.scrollLeft = cbody.scrollLeft;
    if (syncing) { syncing = false; return; }
    if (Math.abs(cbody.scrollTop - tbody.scrollTop) > 1) { syncing = true; tbody.scrollTop = cbody.scrollTop; }
  });

  document.addEventListener('keydown', e => {
    if (!project || editing || document.querySelector('dialog[open]')) return;
    const tag = (e.target.tagName || '').toLowerCase();
    if (['input', 'textarea', 'select'].includes(tag) || e.target.isContentEditable) return;
    if (tab !== 'gantt') return;
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key.toLowerCase() === 'z' && !e.shiftKey) { e.preventDefault(); undo(); return; }
    if (ctrl && (e.key.toLowerCase() === 'y' || (e.key.toLowerCase() === 'z' && e.shiftKey))) { e.preventDefault(); redo(); return; }
    if (e.altKey && e.shiftKey && e.key === 'ArrowRight') { e.preventDefault(); indent(1); return; }
    if (e.altKey && e.shiftKey && e.key === 'ArrowLeft') { e.preventDefault(); indent(-1); return; }
    if (e.altKey && e.key === 'ArrowUp') { e.preventDefault(); moveRow(-1); return; }
    if (e.altKey && e.key === 'ArrowDown') { e.preventDefault(); moveRow(1); return; }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (!visible.length) return;
      e.preventDefault();
      const cur = anchorId ? visible.indexOf(idxOf(anchorId)) : -1;
      const nv = Math.max(0, Math.min(visible.length - 1, cur + (e.key === 'ArrowUp' ? -1 : 1)));
      const id = project.tasks[visible[nv]].id;
      if (e.shiftKey && anchorId) {
        selected.add(id);
        anchorId = id;
      } else select(id);
      refreshSelection();
      const rowEl = tbody.querySelector(`.g-row[data-i="${visible[nv]}"]`);
      if (rowEl) rowEl.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (!CAN_EDIT) return;
    if (e.key === 'Insert') { e.preventDefault(); addTask(false); return; }
    if (e.key === 'Delete') { e.preventDefault(); deleteSelected(); return; }
    if ((e.key === 'F2' || e.key === 'Enter') && selected.size === 1) { e.preventDefault(); startEdit(idxOf([...selected][0]), 'name'); }
  });

  // ── Verktygsfältet ───────────────────────────────────────────────────────
  $('g-toolbar').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || b.disabled) return;
    if (b.dataset.zoom) {
      zoom = b.dataset.zoom;
      try { localStorage.setItem(lsKey('zoom'), zoom); } catch (_) { /* ignorera */ }
      origin = 0;
      renderAll();
      scrollToDay(result.minDay);
      return;
    }
    if (b.dataset.tab) { setTab(b.dataset.tab); return; }
    switch (b.dataset.act) {
      case 'add': addTask(false); break;
      case 'milestone': addTask(true); break;
      case 'indent': indent(1); break;
      case 'outdent': indent(-1); break;
      case 'up': moveRow(-1); break;
      case 'down': moveRow(1); break;
      case 'link': linkSelected(); break;
      case 'unlink': unlinkSelected(); break;
      case 'delete': deleteSelected(); break;
      case 'undo': undo(); break;
      case 'redo': redo(); break;
      case 'info': if (selected.size) openInfo(idxOf([...selected][0])); break;
      case 'today': scrollToDay(G.todayDay(), true); break;
      case 'critical':
        showCritical = !showCritical;
        try { localStorage.setItem('gantt_critical', showCritical ? '1' : '0'); } catch (_) { /* ignorera */ }
        renderAll();
        break;
      case 'baseline': baselineDialog(); break;
    }
  });

  function scrollToDay(day, center) {
    const x = X(day) - (center ? cbody.clientWidth / 3 : 20);
    cbody.scrollLeft = Math.max(0, x);
  }

  function setTab(t) {
    tab = t;
    $('g-main').style.display = t === 'gantt' ? '' : 'none';
    $('g-cal').style.display = t === 'calendar' ? '' : 'none';
    $('g-res').style.display = t === 'resources' ? '' : 'none';
    renderAll();
  }

  async function baselineDialog() {
    const has = !!project.baselineSavedAt;
    const buttons = [{ label: 'Avbryt', value: null }];
    if (has) buttons.push({ label: showBaseline ? 'Dölj' : 'Visa', value: 'toggle' });
    if (has && CAN_EDIT) buttons.push({ label: 'Ta bort', value: 'clear', danger: true });
    if (CAN_EDIT) buttons.push({ label: has ? 'Spara ny' : 'Spara baslinje', value: 'save', primary: true });
    if (!has && !CAN_EDIT) { M.toast('Schemat har ingen baslinje'); return; }
    const msg = has
      ? `Baslinjen sparades ${project.baselineSavedAt.slice(0, 16).replace('T', ' ')}. Den visas som en grå stapel under varje uppgift, och kolumnen Avvikelse visar hur många arbetsdagar senare (+) eller tidigare (−) uppgiften slutar.`
      : 'En baslinje är en ögonblicksbild av planen. Sedan ser du hur verkligheten avviker från den: en grå stapel under varje uppgift och kolumnen Avvikelse.';
    const r = await M.dialog('Baslinje', msg, null, buttons);
    if (r.value === 'toggle') {
      showBaseline = !showBaseline;
      try { localStorage.setItem('gantt_baseline', showBaseline ? '1' : '0'); } catch (_) { /* ignorera */ }
      renderAll();
    } else if (r.value === 'clear') {
      change(p => { p.tasks.forEach(t => delete t.baseline); p.baselineSavedAt = null; });
    } else if (r.value === 'save') {
      showBaseline = true;
      try { localStorage.setItem('gantt_baseline', '1'); } catch (_) { /* ignorera */ }
      change(p => {
        p.tasks.forEach((t, i) => {
          const x = result.tasks[i];
          t.baseline = { start: x.start, finish: x.finish, duration: x.duration };
        });
        p.baselineSavedAt = new Date().toISOString().slice(0, 19);
      });
    }
  }

  // Dragbar avdelare mellan tabell och diagram
  (function splitter() {
    const left = $('g-left'), split = $('g-split');
    const saved = +localStorage.getItem('gantt_split_width');
    if (saved > 100 && window.innerWidth > 760) left.style.width = saved + 'px';
    split.addEventListener('pointerdown', e => {
      e.preventDefault();
      split.setPointerCapture(e.pointerId);
      const startX = e.clientX, startW = left.getBoundingClientRect().width;
      const move = ev => { left.style.width = Math.max(120, startW + ev.clientX - startX) + 'px'; };
      const up = () => {
        split.removeEventListener('pointermove', move);
        split.removeEventListener('pointerup', up);
        try { localStorage.setItem('gantt_split_width', String(Math.round(left.getBoundingClientRect().width))); } catch (_) { /* ignorera */ }
      };
      split.addEventListener('pointermove', move);
      split.addEventListener('pointerup', up);
    });
  })();

  // ── Uppgiftsinformation ──────────────────────────────────────────────────
  async function openInfo(i) {
    if (i === undefined || i < 0 || !project.tasks[i]) return;
    select(project.tasks[i].id);
    refreshSelection();
    const t = project.tasks[i], r = result.tasks[i];
    const ro = !CAN_EDIT;
    const res = await M.dialog(`Uppgift ${i + 1}${r.isSummary ? ' (sammanfattning)' : ''}`, null, d => {
      d.classList.add('g-wide');
      enterSubmits(d);
      const f = el('div', 'g-form');
      const add = (label, input, full) => {
        const l = el('label', full ? 'full' : null, label);
        f.appendChild(l);
        if (input) f.appendChild(input);
        return input;
      };
      const inp = (type, value) => { const x = el('input'); x.type = type; x.value = value == null ? '' : value; x.disabled = ro; return x; };
      const selEl = (opts, value) => {
        const s = el('select');
        for (const [v, l] of opts) s.appendChild(new Option(l, v));
        s.value = value; s.disabled = ro; return s;
      };
      const ctx = {};
      ctx.name = add('Namn', inp('text', t.name));
      ctx.name.maxLength = 500;
      if (!r.isSummary) {
        ctx.dur = add('Varaktighet (dagar)', inp('number', r.duration));
        ctx.dur.min = 0;
        ctx.mode = add('Schemaläggning', selEl([['auto', 'Automatisk'], ['manual', 'Manuell (flyttas inte)']], t.mode === 'manual' ? 'manual' : 'auto'));
        ctx.start = add('Start (manuell)', inp('date', t.mode === 'manual' ? (t.start || r.start) : r.start));
        const c = t.constraint || { type: 'ASAP' };
        ctx.ctype = add('Begränsning', selEl(Object.entries(CONSTRAINT_LABELS), CONSTRAINT_LABELS[c.type] ? c.type : 'ASAP'));
        ctx.cdate = add('Begränsningsdatum', inp('date', c.date || ''));
        const sync = () => {
          ctx.start.disabled = ro || ctx.mode.value !== 'manual';
          ctx.ctype.disabled = ro || ctx.mode.value === 'manual';
          ctx.cdate.disabled = ro || ctx.mode.value === 'manual' || ctx.ctype.value === 'ASAP';
        };
        ctx.mode.onchange = sync; ctx.ctype.onchange = sync; sync();
        ctx.pct = add('% klart', inp('number', r.percent));
        ctx.pct.min = 0; ctx.pct.max = 100;
      } else {
        f.appendChild(el('span', null, 'Datum'));
        f.appendChild(el('span', null, `${r.start} – ${r.finish} (${G.formatDuration(r.duration)}), ${r.percent} % klart`));
      }
      // Föregångare
      f.appendChild(el('span', 'full', 'Föregångare'));
      const box = el('div', 'g-preds full');
      const others = project.tasks.map((x, k) => [x.id, `${k + 1}  ${x.name || ''}`]).filter(([id]) => id !== t.id);
      ctx.preds = [];
      const addPredRow = pr => {
        const row = el('div', 'g-pred');
        const s = selEl(others, pr.id);
        const ty = selEl(G.DEP_TYPES.map(x => [x, x]), pr.type || 'FS');
        ty.title = Object.values(DEP_LABELS).join('\n');
        const lag = inp('number', pr.lag || 0);
        lag.title = 'Fördröjning i arbetsdagar (negativt = överlapp)';
        const rm = el('button', 'btn', '✕');
        rm.type = 'button'; rm.disabled = ro;
        const entry = { s, ty, lag };
        rm.onclick = () => { row.remove(); ctx.preds.splice(ctx.preds.indexOf(entry), 1); };
        row.append(s, ty, lag, rm);
        box.appendChild(row);
        ctx.preds.push(entry);
      };
      t.predecessors.forEach(addPredRow);
      if (!ro && others.length) {
        const ab = el('button', 'btn', '＋ Lägg till föregångare');
        ab.type = 'button';
        ab.style.justifySelf = 'start';
        ab.onclick = () => { addPredRow({ id: others[Math.max(0, Math.min(i - 1, others.length - 1))][0], type: 'FS', lag: 0 }); box.appendChild(ab); };
        box.appendChild(ab);
      }
      f.appendChild(box);
      // Resurser
      ctx.assign = [];
      if (!r.isSummary) {
        f.appendChild(el('span', 'full', 'Resurser'));
        const rbox = el('div', 'g-preds full');
        const resOpts = project.resources.map(x => [x.id, x.name || x.id]);
        const addAssignRow = a => {
          const row = el('div', 'g-pred');
          row.style.gridTemplateColumns = '1fr 5rem 1.8rem';
          const s = selEl(resOpts, a.resource);
          const u = inp('number', a.units === undefined ? 100 : a.units);
          u.min = 0; u.max = 1000; u.title = 'Insats i %';
          const rm = el('button', 'btn', '✕');
          rm.type = 'button'; rm.disabled = ro;
          const entry = { s, u };
          rm.onclick = () => { row.remove(); ctx.assign.splice(ctx.assign.indexOf(entry), 1); };
          row.append(s, u, rm);
          rbox.appendChild(row);
          ctx.assign.push(entry);
        };
        (t.assignments || []).filter(a => resOpts.some(o => o[0] === a.resource)).forEach(addAssignRow);
        if (!ro) {
          if (resOpts.length) {
            const ab = el('button', 'btn', '＋ Tilldela resurs');
            ab.type = 'button';
            ab.style.justifySelf = 'start';
            ab.onclick = () => { addAssignRow({ resource: resOpts[0][0], units: 100 }); rbox.appendChild(ab); };
            rbox.appendChild(ab);
          } else {
            rbox.appendChild(el('span', 'hint', 'Lägg till resurser under fliken 👥 Resurser, eller skriv namn i kolumnen Resurser.'));
          }
        }
        f.appendChild(rbox);
      }
      if (r.float !== undefined && r.float !== null) {
        f.appendChild(el('span', null, 'Marginal'));
        f.appendChild(el('span', null, r.critical ? `${G.formatDuration(r.float)} – på kritiska linjen` : G.formatDuration(r.float)));
      }
      if (t.baseline && t.baseline.start) {
        const v = variance(t, r);
        f.appendChild(el('span', null, 'Baslinje'));
        f.appendChild(el('span', null, `${t.baseline.start} – ${t.baseline.finish}${v !== null ? ` (avvikelse ${v > 0 ? '+' : ''}${v} d)` : ''}`));
      }
      ctx.notes = add('Anteckningar', el('textarea'), true);
      ctx.notes.value = t.notes || '';
      ctx.notes.disabled = ro;
      ctx.notes.maxLength = 20000;
      f.appendChild(ctx.notes);
      if (r.warnings.length) {
        const w = el('div', 'g-warnbox full', r.warnings.map(x => '⚠ ' + x).join('\n'));
        w.style.whiteSpace = 'pre-line';
        f.appendChild(w);
      }
      d.appendChild(f);
      return ctx;
    }, ro ? [{ label: 'Stäng', value: null, primary: true }] : [{ label: 'Avbryt', value: null }, { label: 'Spara', value: 'ok', primary: true }]);
    if (res.value !== 'ok') return;
    const c = res.ctx;
    const id = t.id;
    const preds = [];
    for (const p of c.preds) {
      if (preds.some(x => x.id === p.s.value)) continue;
      preds.push({ id: p.s.value, type: p.ty.value, lag: Math.round(+p.lag.value || 0) });
    }
    const k = idxOf(id);
    if (k < 0) return;
    const cand = JSON.parse(JSON.stringify(project));
    cand.tasks[k].predecessors = preds;
    const test = G.schedule(cand);
    if (test.errors.length > result.errors.length) { M.toast('Går inte: ' + test.errors[test.errors.length - 1].msg, 5000); return; }
    if (c.ctype && c.ctype.value !== 'ASAP' && c.mode.value !== 'manual' && G.parseISO(c.cdate.value) === null) {
      M.toast('Begränsningen behöver ett datum'); return;
    }
    change(p => {
      const x = p.tasks[k];
      x.name = c.name.value.trim().slice(0, 500);
      x.predecessors = preds;
      const notes = c.notes.value;
      if (notes) x.notes = notes; else delete x.notes;
      if (c.dur) {
        const d = Math.max(0, Math.round(+c.dur.value || 0));
        x.duration = d; x.milestone = d === 0;
        x.mode = c.mode.value;
        if (x.mode === 'manual') {
          if (G.parseISO(c.start.value) !== null) x.start = c.start.value;
        } else if (c.ctype.value === 'ASAP') {
          delete x.constraint;
        } else {
          x.constraint = { type: c.ctype.value, date: c.cdate.value };
        }
        x.percent = Math.max(0, Math.min(100, Math.round(+c.pct.value || 0)));
        const assign = [];
        for (const a of c.assign) {
          if (assign.some(y => y.resource === a.s.value)) continue;
          assign.push({ resource: a.s.value, units: Math.max(0, Math.min(1000, Math.round(+a.u.value || 0))) });
        }
        if (assign.length) x.assignments = assign; else delete x.assignments;
      }
    });
  }

  // ── Resurser ─────────────────────────────────────────────────────────────
  async function loadMembers() {
    if (members) return members;
    members = [cfg.user];
    if (cfg.rel.startsWith('Groups/')) {
      try {
        const r = await fetch('/api/groups/' + encodeURIComponent(cfg.rel.split('/')[1]) + '/members');
        if (r.ok) members = (await r.json()).map(m => m.username);
      } catch (_) { /* bara förslag */ }
    }
    return members;
  }

  function fillDatalists() {
    let dl = $('g-res-names');
    if (!dl) { dl = el('datalist'); dl.id = 'g-res-names'; document.body.appendChild(dl); }
    dl.replaceChildren(...project.resources.map(r => new Option(r.name || r.id)));
    let du = $('g-users');
    if (!du) { du = el('datalist'); du.id = 'g-users'; document.body.appendChild(du); }
    du.replaceChildren(...(members || []).map(u => new Option(u)));
  }

  async function editAbsences(id) {
    const r0 = project.resources.find(x => x.id === id);
    if (!r0) return;
    const list = (r0.absences || []).map(a => ({ ...a }));
    const ro = !CAN_EDIT;
    const res = await M.dialog(`Frånvaro: ${r0.name || r0.id}`, 'Semester och annan ledighet. Uppgifter där alla tilldelade är lediga förlängs; är bara någon ledig visas en varning.', d => {
      d.classList.add('g-wide');
      const tb = el('table', 'g-abs');
      const draw = () => {
        tb.replaceChildren();
        list.forEach((a, k) => {
          const tr = el('tr');
          tr.append(el('td', null, a.from), el('td', null, a.to || a.from), el('td', null, a.name || ''));
          const td = el('td');
          if (!ro) {
            const rm = el('button', 'btn', '🗑'); rm.type = 'button';
            rm.onclick = () => { list.splice(k, 1); draw(); };
            td.appendChild(rm);
          }
          tr.appendChild(td);
          tb.appendChild(tr);
        });
        if (!list.length) { const tr = el('tr'); const td = el('td', null, 'Ingen frånvaro'); td.colSpan = 4; tr.appendChild(td); tb.appendChild(tr); }
      };
      draw();
      d.appendChild(tb);
      if (!ro) {
        const row = el('div', 'g-absadd');
        const from = el('input'); from.type = 'date';
        const to = el('input'); to.type = 'date';
        const name = el('input'); name.type = 'text'; name.placeholder = 'Semester'; name.maxLength = 200;
        const addB = el('button', 'btn', 'Lägg till'); addB.type = 'button';
        addB.onclick = () => {
          if (G.parseISO(from.value) === null) { M.toast('Ange ett från-datum'); return; }
          const toV = G.parseISO(to.value) === null ? from.value : to.value;
          if (toV < from.value) { M.toast('Till-datumet ligger före från-datumet'); return; }
          list.push({ from: from.value, to: toV, name: name.value.trim() || 'Semester' });
          list.sort((a, b) => a.from < b.from ? -1 : 1);
          from.value = to.value = name.value = '';
          draw();
        };
        row.append(from, to, name, addB);
        d.appendChild(row);
      }
    }, ro ? [{ label: 'Stäng', value: null, primary: true }] : [{ label: 'Avbryt', value: null }, { label: 'Spara', value: 'ok', primary: true }]);
    if (res.value !== 'ok') return;
    change(p => { const x = p.resources.find(y => y.id === id); if (x) x.absences = list; });
  }

  function renderResources() {
    const box = $('g-res');
    const ro = !CAN_EDIT;
    box.replaceChildren();
    loadMembers().then(fillDatalists);
    fillDatalists();

    // Egen notisinställning
    const nbox = el('div', 'g-notify');
    const ncb = el('input'); ncb.type = 'checkbox'; ncb.disabled = true;
    const nl = el('label'); nl.append(ncb, document.createTextNode(' 📧 Mejla mig när jag tilldelas en uppgift'));
    const nh = el('span', 'hint');
    nbox.append(nl, nh);
    box.appendChild(nbox);
    fetch('/api/me/settings').then(r => r.json()).then(j => {
      ncb.checked = j.notify_email; ncb.disabled = false;
      if (!j.has_email) nh.textContent = ' (ditt konto har ingen e-postadress – be admin lägga till en)';
      ncb.onchange = () => fetch('/api/me/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ notify_email: ncb.checked }) })
        .then(() => M.toast(ncb.checked ? 'Du får mejl när du tilldelas uppgifter' : 'Notiserna är avstängda'));
    }).catch(() => {});

    box.appendChild(el('h3', null, 'Resurser'));
    box.appendChild(el('p', 'hint', 'Personer eller annat som utför uppgifterna. Koppla en resurs till ett konto så får personen ett mejl när hen tilldelas en uppgift (om hen kan öppna schemat).'));
    const tb = el('table');
    const hr = el('tr');
    ['Namn', 'Konto', 'Max %', 'Färg', 'Frånvaro', 'Uppgifter', ''].forEach(x => hr.appendChild(el('th', null, x)));
    tb.appendChild(hr);
    const counts = new Map();
    project.tasks.forEach(t => (t.assignments || []).forEach(a => counts.set(a.resource, (counts.get(a.resource) || 0) + 1)));
    project.resources.forEach(r => {
      const tr = el('tr');
      const inp = (type, value, w) => { const x = el('input'); x.type = type; x.value = value == null ? '' : value; x.disabled = ro; if (w) x.style.width = w; return x; };
      const name = inp('text', r.name, '11rem'); name.maxLength = 200;
      name.onchange = () => change(p => { const x = p.resources.find(y => y.id === r.id); if (x) x.name = name.value.trim() || x.name; });
      const user = inp('text', r.user || '', '11rem'); user.setAttribute('list', 'g-users'); user.placeholder = '(inget konto)'; user.maxLength = 200;
      user.onchange = () => change(p => { const x = p.resources.find(y => y.id === r.id); if (!x) return; const v = user.value.trim(); if (v) x.user = v; else delete x.user; });
      const max = inp('number', r.maxUnits === undefined ? 100 : r.maxUnits, '5rem'); max.min = 1; max.max = 10000;
      max.onchange = () => change(p => { const x = p.resources.find(y => y.id === r.id); if (x) x.maxUnits = Math.max(1, Math.min(10000, Math.round(+max.value || 100))); });
      const color = inp('color', /^#[0-9a-fA-F]{6}$/.test(r.color || '') ? r.color : '#4f8ff7');
      color.onchange = () => change(p => { const x = p.resources.find(y => y.id === r.id); if (x) x.color = color.value; });
      const abs = el('button', 'btn', `${(r.absences || []).length} perioder…`); abs.type = 'button';
      abs.onclick = () => editAbsences(r.id);
      const del = el('button', 'btn', '🗑'); del.type = 'button'; del.disabled = ro;
      del.onclick = () => change(p => {
        p.resources = p.resources.filter(y => y.id !== r.id);
        p.tasks.forEach(t => { if (t.assignments) { t.assignments = t.assignments.filter(a => a.resource !== r.id); if (!t.assignments.length) delete t.assignments; } });
      });
      [name, user, max, color, abs, el('span', null, String(counts.get(r.id) || 0)), del].forEach(x => { const td = el('td'); td.appendChild(x); tr.appendChild(td); });
      tb.appendChild(tr);
    });
    if (!ro) {
      const tr = el('tr');
      const name = el('input'); name.type = 'text'; name.placeholder = 'Namn'; name.maxLength = 200; name.style.width = '11rem';
      const user = el('input'); user.type = 'text'; user.placeholder = '(inget konto)'; user.setAttribute('list', 'g-users'); user.style.width = '11rem';
      const addB = el('button', 'btn btn-primary', 'Lägg till'); addB.type = 'button';
      addB.onclick = () => {
        const n = name.value.trim();
        if (!n) { M.toast('Ange ett namn'); return; }
        if (project.resources.some(x => (x.name || '').toLowerCase() === n.toLowerCase())) { M.toast('Det finns redan en resurs med det namnet'); return; }
        change(p => {
          const r = { id: 'r' + Math.random().toString(36).slice(2, 9), name: n, maxUnits: 100, color: RES_COLORS[p.resources.length % RES_COLORS.length], absences: [] };
          if (user.value.trim()) r.user = user.value.trim();
          p.resources.push(r);
        });
      };
      const tds = [name, user];
      tds.forEach(x => { const td = el('td'); td.appendChild(x); tr.appendChild(td); });
      const td = el('td'); td.colSpan = 5; td.appendChild(addB); tr.appendChild(td);
      tb.appendChild(tr);
    }
    box.appendChild(tb);

    // Beläggning per vecka
    box.appendChild(el('h3', null, 'Beläggning per vecka'));
    if (!project.resources.length) { box.appendChild(el('p', 'hint', 'Inga resurser ännu.')); return; }
    box.appendChild(el('p', 'hint', 'Högsta beläggningen en dag i veckan, i procent av resursens max. Rött = överbelagd, 🏖 = frånvaro. Resursutjämning görs inte automatiskt.'));
    const usage = G.resourceUsage(project, result);
    let w0 = result.minDay - (G.weekday(result.minDay) - 1);
    const weeks = [];
    for (let w = w0; w <= result.maxDay && weeks.length < 104; w += 7) weeks.push(w);
    const wrap = el('div', 'g-usage-wrap');
    const ut = el('table', 'g-usage');
    const h = el('tr');
    h.appendChild(el('th', null, ''));
    weeks.forEach(w => { const th = el('th', null, `v${G.isoWeek(w)}`); th.title = G.toISO(w); h.appendChild(th); });
    ut.appendChild(h);
    for (const r of project.resources) {
      const info = result.resources.get(r.id);
      const m = usage.get(r.id) || new Map();
      const tr = el('tr');
      tr.appendChild(el('th', null, r.name || r.id));
      weeks.forEach(w => {
        let peak = 0, away = 0;
        const tasks = new Set();
        for (let d = w; d < w + 7; d++) {
          const u = m.get(d);
          if (u) { peak = Math.max(peak, u.units); u.tasks.forEach(i => tasks.add(i)); }
          if (info && info.absent.has(d) && result.calendar.isWorkday(d)) away++;
        }
        const td = el('td');
        const max = info ? info.maxUnits : 100;
        if (peak) {
          td.textContent = Math.round(peak / max * 100) + '%';
          td.className = peak > max ? 'over' : 'ok';
        }
        if (away) td.textContent = (td.textContent ? td.textContent + ' ' : '') + '🏖';
        const tips = [...tasks].map(i => `${i + 1} ${project.tasks[i].name || ''}`);
        if (away) tips.push(`Ledig ${away} ${away === 1 ? 'dag' : 'dagar'}`);
        if (tips.length) td.title = tips.join('\n');
        tr.appendChild(td);
      });
      ut.appendChild(tr);
    }
    wrap.appendChild(ut);
    box.appendChild(wrap);
  }

  // ── Projekt och kalender ─────────────────────────────────────────────────
  function renderCalendar() {
    const box = $('g-cal');
    const ro = !CAN_EDIT;
    const cal = project.calendar;
    box.replaceChildren();
    const h = t => box.appendChild(el('h3', null, t));
    const field = (label, input) => { const l = el('label', null, label); l.appendChild(input); box.appendChild(l); return input; };

    h('Projekt');
    const title = el('input'); title.type = 'text'; title.value = project.title || ''; title.maxLength = 300; title.disabled = ro;
    title.style.width = 'min(26rem, 80vw)';
    field('Titel', title).onchange = () => change(p => { p.title = title.value.trim(); });
    box.appendChild(el('br'));
    const start = el('input'); start.type = 'date'; start.value = project.projectStart; start.disabled = ro;
    start.style.marginTop = '0.5rem';
    field('Projektet startar', start).onchange = () => {
      if (G.parseISO(start.value) === null) return;
      change(p => { p.projectStart = start.value; });
    };
    box.appendChild(el('p', 'hint', 'Uppgifter utan föregångare eller begränsning startar på projektets startdag.'));

    h('Arbetsdagar');
    ['Måndag', 'Tisdag', 'Onsdag', 'Torsdag', 'Fredag', 'Lördag', 'Söndag'].forEach((name, k) => {
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = cal.workdays.includes(k + 1); cb.disabled = ro;
      const l = el('label'); l.append(cb, document.createTextNode(name)); box.appendChild(l);
      cb.onchange = () => change(p => {
        const set = new Set(p.calendar.workdays);
        if (cb.checked) set.add(k + 1); else set.delete(k + 1);
        if (!set.size) { M.toast('Minst en arbetsdag behövs'); return false; }
        p.calendar.workdays = [...set].sort();
      });
    });

    h('Helgdagar');
    const se = el('input'); se.type = 'checkbox'; se.checked = cal.holidays === 'SE'; se.disabled = ro;
    const sel = el('label'); sel.append(se, document.createTextNode('Svenska helgdagar och aftnar är lediga')); box.appendChild(sel);
    se.onchange = () => change(p => { p.calendar.holidays = se.checked ? 'SE' : ''; });
    if (cal.holidays === 'SE') {
      const y0 = new Date(result.minDay * 86400000).getUTCFullYear();
      const y1 = Math.min(new Date(result.maxDay * 86400000).getUTCFullYear(), y0 + 4);
      const det = el('details');
      det.appendChild(el('summary', null, `Visa helgdagarna ${y0}${y1 > y0 ? '–' + y1 : ''}`));
      const tb = el('table');
      for (let y = y0; y <= y1; y++) {
        for (const [d, n] of G.swedishHolidays(y)) {
          if (G.weekday(d) > 5) continue;
          const tr = el('tr'); tr.append(el('td', null, G.toISO(d)), el('td', null, n)); tb.appendChild(tr);
        }
      }
      det.appendChild(tb);
      det.style.marginTop = '0.4rem';
      box.appendChild(det);
    }

    h('Undantag');
    box.appendChild(el('p', 'hint', 'Perioder då hela projektet står still (t.ex. sommaruppehåll), eller lediga dagar som ska vara arbetsdagar. Semester per person kommer med resurserna i nästa version.'));
    const tb = el('table');
    const hr = el('tr');
    ['Från', 'Till', 'Namn', 'Arbetsdag', ''].forEach(x => hr.appendChild(el('th', null, x)));
    tb.appendChild(hr);
    cal.exceptions.forEach((x, k) => {
      const tr = el('tr');
      tr.append(el('td', null, x.from), el('td', null, x.to || x.from), el('td', null, x.name || ''), el('td', null, x.working ? 'Ja' : 'Nej'));
      const td = el('td');
      if (!ro) {
        const rm = el('button', 'btn', '🗑'); rm.type = 'button';
        rm.onclick = () => change(p => { p.calendar.exceptions.splice(k, 1); });
        td.appendChild(rm);
      }
      tr.appendChild(td);
      tb.appendChild(tr);
    });
    if (!ro) {
      const tr = el('tr');
      const from = el('input'); from.type = 'date';
      const to = el('input'); to.type = 'date';
      const name = el('input'); name.type = 'text'; name.placeholder = 't.ex. Sommaruppehåll'; name.maxLength = 200;
      const working = el('input'); working.type = 'checkbox';
      const addB = el('button', 'btn btn-primary', 'Lägg till'); addB.type = 'button';
      addB.onclick = () => {
        if (G.parseISO(from.value) === null) { M.toast('Ange ett från-datum'); return; }
        const toV = G.parseISO(to.value) === null ? from.value : to.value;
        if (toV < from.value) { M.toast('Till-datumet ligger före från-datumet'); return; }
        change(p => { p.calendar.exceptions.push({ from: from.value, to: toV, working: working.checked, name: name.value.trim() }); });
      };
      [from, to, name, working, addB].forEach(x => { const td = el('td'); td.appendChild(x); tr.appendChild(td); });
      tb.appendChild(tr);
    }
    box.appendChild(tb);
  }

  // ── Start ────────────────────────────────────────────────────────────────
  (async function init() {
    if (cfg.rel.startsWith('Groups/')) {
      const gid = cfg.rel.split('/')[1];
      fetch('/api/groups').then(r => r.ok ? r.json() : []).then(list => {
        const g = list.find(x => x.id === gid);
        if (g) $('g-place').replaceChildren(el('span', 'dhm-badge', '👥 ' + g.name));
      }).catch(() => {});
    }
    const ok = await load();
    if (ok) {
      scrollToDay(result.minDay);
      M.poll(refreshIfChanged, 15000);
    }
  })();
})();
