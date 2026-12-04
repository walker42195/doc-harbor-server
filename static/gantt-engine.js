// Doc-Harbor tidsschema: schemaläggningsmotor (rena funktioner, inga DOM-beroenden).
//
// Fungerar både i webbläsaren (window.GanttEngine) och i node (module.exports),
// så att den kan testas för sig (tests/gantt_engine.test.js).
//
// Modell: en uppgift med start S (en arbetsdag) och varaktighet d arbetsdagar
// upptar arbetsdagarna [S, E), där E = S + d arbetsdagar. Slutdatum = sista
// arbetsdagen (E − 1 arbetsdag). En milstolpe har d = 0, och då är E = S.
// Datum hanteras som heltal: dagar sedan 1970-01-01 (UTC), så tidszoner spelar ingen roll.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GanttEngine = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEP_TYPES = ['FS', 'SS', 'FF', 'SF'];
  // Svenska förkortningar i MS Project: AS = avslut–start osv.
  const DEP_ALIASES = { AS: 'FS', SS: 'SS', AA: 'FF', SA: 'SF', FS: 'FS', FF: 'FF', SF: 'SF' };
  const CONSTRAINTS = ['ASAP', 'SNET', 'FNET', 'MSO'];
  const MAX_STEPS = 20000; // skydd mot oändliga loopar i kalendern (≈ 55 år)

  // ── Datum ────────────────────────────────────────────────────────────────
  const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

  function parseISO(s) {
    if (typeof s !== 'string') return null;
    const m = ISO_RE.exec(s);
    if (!m) return null;
    const y = +m[1], mo = +m[2], d = +m[3];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    const t = Date.UTC(y, mo - 1, d);
    const back = new Date(t);
    if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
    return Math.round(t / 86400000);
  }

  function toISO(day) {
    const dt = new Date(day * 86400000);
    const y = dt.getUTCFullYear(), m = dt.getUTCMonth() + 1, d = dt.getUTCDate();
    return `${y}-${m < 10 ? '0' : ''}${m}-${d < 10 ? '0' : ''}${d}`;
  }

  function fromYMD(y, m, d) { return Math.round(Date.UTC(y, m - 1, d) / 86400000); }

  // ISO-veckodag: 1 = måndag … 7 = söndag. 1970-01-01 var en torsdag.
  function weekday(day) { return (((day + 3) % 7) + 7) % 7 + 1; }

  function yearOf(day) { return new Date(day * 86400000).getUTCFullYear(); }

  function todayDay() {
    const n = new Date();
    return fromYMD(n.getFullYear(), n.getMonth() + 1, n.getDate());
  }

  // ISO-veckonummer
  function isoWeek(day) {
    const thursday = day - weekday(day) + 4;
    const y = yearOf(thursday);
    return Math.floor((thursday - fromYMD(y, 1, 1)) / 7) + 1;
  }

  // ── Svenska helgdagar ────────────────────────────────────────────────────
  function easter(y) {
    // Anonym gregoriansk algoritm (Meeus/Jones/Butcher)
    const a = y % 19, b = Math.floor(y / 100), c = y % 100;
    const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
    const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
    const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7;
    const m = Math.floor((a + 11 * h + 22 * l) / 451);
    const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
    return fromYMD(y, month, day);
  }

  // Lediga dagar i Sverige ett visst år (helgdagar + de aftnar som brukar vara lediga).
  function swedishHolidays(y) {
    const e = easter(y);
    const firstOnOrAfter = (m, d, wd) => { let x = fromYMD(y, m, d); while (weekday(x) !== wd) x++; return x; };
    const list = [
      [fromYMD(y, 1, 1), 'Nyårsdagen'],
      [fromYMD(y, 1, 6), 'Trettondedag jul'],
      [e - 2, 'Långfredagen'],
      [e - 1, 'Påskafton'],
      [e, 'Påskdagen'],
      [e + 1, 'Annandag påsk'],
      [fromYMD(y, 5, 1), 'Första maj'],
      [e + 39, 'Kristi himmelsfärdsdag'],
      [e + 49, 'Pingstdagen'],
      [fromYMD(y, 6, 6), 'Sveriges nationaldag'],
      [firstOnOrAfter(6, 19, 5), 'Midsommarafton'],
      [firstOnOrAfter(6, 20, 6), 'Midsommardagen'],
      [firstOnOrAfter(10, 31, 6), 'Alla helgons dag'],
      [fromYMD(y, 12, 24), 'Julafton'],
      [fromYMD(y, 12, 25), 'Juldagen'],
      [fromYMD(y, 12, 26), 'Annandag jul'],
      [fromYMD(y, 12, 31), 'Nyårsafton'],
    ];
    const map = new Map();
    for (const [d, name] of list) if (!map.has(d)) map.set(d, name);
    return map;
  }

  // ── Kalender ─────────────────────────────────────────────────────────────
  function makeCalendar(cal) {
    cal = cal || {};
    let wd = Array.isArray(cal.workdays) ? cal.workdays.filter(x => Number.isInteger(x) && x >= 1 && x <= 7) : [1, 2, 3, 4, 5];
    if (!wd.length) wd = [1, 2, 3, 4, 5];
    const workdays = new Set(wd);
    const useSE = (cal.holidays === undefined ? 'SE' : cal.holidays) === 'SE';
    const exc = new Map(); // dag → {working, name}; senare undantag vinner
    for (const x of Array.isArray(cal.exceptions) ? cal.exceptions : []) {
      const a = parseISO(x && x.from), b = parseISO(x && (x.to || x.from));
      if (a === null || b === null || b < a || b - a > 3700) continue;
      for (let d = a; d <= b; d++) exc.set(d, { working: !!x.working, name: String(x.name || '') });
    }
    const holidayYears = new Map();
    const cache = new Map();

    function holiday(day) {
      if (!useSE) return null;
      const y = yearOf(day);
      if (!holidayYears.has(y)) holidayYears.set(y, swedishHolidays(y));
      return holidayYears.get(y).get(day) || null;
    }
    function isWorkday(day) {
      let v = cache.get(day);
      if (v !== undefined) return v;
      const ex = exc.get(day);
      if (ex) v = ex.working;
      else v = workdays.has(weekday(day)) && !holiday(day);
      cache.set(day, v);
      return v;
    }
    // Varför en dag är ledig (för verktygstips i diagrammet); null om det är en arbetsdag.
    function offReason(day) {
      if (isWorkday(day)) return null;
      const ex = exc.get(day);
      if (ex) return ex.name || 'Ledig';
      return holiday(day) || (workdays.has(weekday(day)) ? 'Ledig' : 'Helg');
    }
    return Object.assign(calendarFrom(isWorkday), { offReason, holiday });
  }

  // Räknefunktionerna för en kalender, givet vilka dagar som är arbetsdagar.
  function calendarFrom(isWorkday) {
    function nextWorkday(day) {
      for (let i = 0; i < MAX_STEPS && !isWorkday(day); i++) day++;
      return day;
    }
    function prevWorkday(day) {
      for (let i = 0; i < MAX_STEPS && !isWorkday(day); i++) day--;
      return day;
    }
    // Flytta n arbetsdagar från en arbetsdag (n kan vara negativt).
    function addWorkdays(day, n) {
      day = nextWorkday(day);
      let steps = 0;
      while (n > 0 && steps < MAX_STEPS) { day++; steps++; if (isWorkday(day)) n--; }
      while (n < 0 && steps < MAX_STEPS) { day--; steps++; if (isWorkday(day)) n++; }
      return day;
    }
    // Antal arbetsdagar i [a, b) (b exklusiv).
    function workdaysBetween(a, b) {
      let n = 0;
      if (b - a > MAX_STEPS) b = a + MAX_STEPS;
      for (let d = a; d < b; d++) if (isWorkday(d)) n++;
      return n;
    }
    return { isWorkday, nextWorkday, prevWorkday, addWorkdays, workdaysBetween };
  }

  // ── Resurser ─────────────────────────────────────────────────────────────
  // Frånvaro per resurs (dag → namn) och en kalender per uppgift: en uppgift med
  // resurser arbetas de projektdagar då minst en av dem är på plats (som i MS Project).
  function resourceInfo(project, cal) {
    const res = new Map();
    for (const r of Array.isArray(project.resources) ? project.resources : []) {
      if (!r || typeof r.id !== 'string') continue;
      const absent = new Map();
      for (const a of Array.isArray(r.absences) ? r.absences : []) {
        const from = parseISO(a && a.from), to = parseISO(a && (a.to || a.from));
        if (from === null || to === null || to < from || to - from > 3700) continue;
        for (let d = from; d <= to; d++) absent.set(d, String(a.name || 'Ledig'));
      }
      const max = Number.isFinite(+r.maxUnits) && +r.maxUnits > 0 ? +r.maxUnits : 100;
      res.set(r.id, { id: r.id, name: String(r.name || r.id), user: r.user || null, color: r.color || null, maxUnits: max, absent });
    }
    const calCache = new Map();
    function taskResources(t) {
      const out = [];
      for (const a of Array.isArray(t && t.assignments) ? t.assignments : []) {
        const r = res.get(a && a.resource);
        if (r && !out.some(x => x.res === r)) out.push({ res: r, units: Number.isFinite(+a.units) ? Math.max(0, +a.units) : 100 });
      }
      return out;
    }
    function taskCalendar(t) {
      const rs = taskResources(t).filter(x => x.res.absent.size);
      if (!rs.length || rs.length < taskResources(t).length) return cal; // någon är alltid på plats
      const key = rs.map(x => x.res.id).sort().join('|');
      if (!calCache.has(key)) {
        const tc = calendarFrom(d => cal.isWorkday(d) && rs.some(x => !x.res.absent.has(d)));
        calCache.set(key, tc);
      }
      return calCache.get(key);
    }
    return { res, taskResources, taskCalendar };
  }

  // ── Struktur (disposition) ───────────────────────────────────────────────
  // Nivåerna rättas till som i MS Project: första raden är nivå 1, och en rad kan
  // vara högst en nivå djupare än raden ovanför.
  function normalizeLevels(tasks) {
    let prev = 0;
    for (const t of tasks) {
      let l = Number.isInteger(t.level) ? t.level : 1;
      if (l < 1) l = 1;
      if (l > prev + 1) l = prev + 1;
      t.level = l;
      prev = l;
    }
    return tasks;
  }

  // parent, sammanfattningsflagga, WBS och lövättlingar för varje rad.
  function outline(tasks) {
    const n = tasks.length;
    const levels = [];
    let prev = 0;
    for (let i = 0; i < n; i++) {
      let l = Number.isInteger(tasks[i].level) ? tasks[i].level : 1;
      l = Math.max(1, Math.min(l, prev + 1));
      levels.push(l);
      prev = l;
    }
    const parent = new Array(n).fill(-1);
    const isSummary = new Array(n).fill(false);
    const wbs = new Array(n);
    const stack = []; // index per nivå
    const counters = [];
    for (let i = 0; i < n; i++) {
      const l = levels[i];
      stack.length = l - 1;
      parent[i] = l > 1 ? stack[l - 2] : -1;
      stack[l - 1] = i;
      counters.length = l;
      counters[l - 1] = (counters[l - 1] || 0) + 1;
      wbs[i] = counters.join('.');
      if (i + 1 < n) {
        const nl = Math.max(1, Math.min(Number.isInteger(tasks[i + 1].level) ? tasks[i + 1].level : 1, l + 1));
        isSummary[i] = nl > l;
      }
    }
    const children = Array.from({ length: n }, () => []);
    for (let i = 0; i < n; i++) if (parent[i] >= 0) children[parent[i]].push(i);
    return { levels, parent, isSummary, wbs, children };
  }

  function leafDescendants(i, ol) {
    const out = [];
    const walk = j => { if (!ol.isSummary[j]) out.push(j); else ol.children[j].forEach(walk); };
    walk(i);
    return out;
  }

  function isAncestor(a, b, ol) { // a förälder (i flera led) till b?
    for (let p = ol.parent[b]; p >= 0; p = ol.parent[p]) if (p === a) return true;
    return false;
  }

  // ── Graf + topologisk ordning ────────────────────────────────────────────
  // Kanter: föregångare → lövuppgift (ett beroende på en sammanfattning gäller alla
  // dess lövuppgifter) och barn → sammanfattning (sammanfattningen beräknas ur barnen).
  function buildGraph(tasks, ol, extraEdge) {
    const n = tasks.length;
    const idx = new Map();
    tasks.forEach((t, i) => { if (t && t.id != null) idx.set(String(t.id), i); });
    const incoming = Array.from({ length: n }, () => []); // dependency-kanter till löv
    const succ = Array.from({ length: n }, () => []);
    const indeg = new Array(n).fill(0);
    const errors = [];
    const addEdge = (from, to) => { succ[from].push(to); indeg[to]++; };

    const deps = [];
    tasks.forEach((t, i) => {
      for (const p of Array.isArray(t.predecessors) ? t.predecessors : []) {
        deps.push({ from: idx.get(String(p && p.id)), to: i, type: DEP_ALIASES[String(p && p.type || 'FS').toUpperCase()] || 'FS', lag: Number.isFinite(+(p && p.lag)) ? Math.round(+p.lag) : 0 });
      }
    });
    if (extraEdge) deps.push(extraEdge);
    for (const d of deps) {
      if (d.from === undefined || d.from === null) continue;
      if (d.from === d.to || isAncestor(d.from, d.to, ol) || isAncestor(d.to, d.from, ol)) {
        errors.push({ task: tasks[d.to].id, msg: 'Beroende mellan en sammanfattning och dess egen deluppgift ignoreras' });
        continue;
      }
      const targets = ol.isSummary[d.to] ? leafDescendants(d.to, ol) : [d.to];
      for (const t of targets) {
        incoming[t].push({ from: d.from, type: d.type, lag: d.lag, via: d.to });
        addEdge(d.from, t);
      }
    }
    for (let i = 0; i < n; i++) if (ol.parent[i] >= 0) addEdge(i, ol.parent[i]);

    // Kahn; noder i cykler blir kvar
    const order = [];
    const deg = indeg.slice();
    const queue = [];
    for (let i = 0; i < n; i++) if (deg[i] === 0) queue.push(i);
    while (queue.length) {
      // lägst index först, så att ordningen blir stabil
      queue.sort((a, b) => a - b);
      const i = queue.shift();
      order.push(i);
      for (const j of succ[i]) if (--deg[j] === 0) queue.push(j);
    }
    const cyclic = [];
    if (order.length < n) {
      for (let i = 0; i < n; i++) if (deg[i] > 0) cyclic.push(i);
    }
    return { idx, incoming, order, cyclic, inCycle: order.length < n ? cycleMembers(cyclic, succ) : [], errors };
  }

  // Raderna som faktiskt ingår i en cykel (starkt sammanhängande komponenter, Tarjan),
  // inte de som bara ligger efter en cykel.
  function cycleMembers(nodes, succ) {
    const inSet = new Set(nodes);
    const index = new Map(), low = new Map(), onStack = new Set(), stack = [], out = [];
    let counter = 0;
    for (const start of nodes) {
      if (index.has(start)) continue;
      const work = [[start, 0]];
      index.set(start, counter); low.set(start, counter); counter++;
      stack.push(start); onStack.add(start);
      while (work.length) {
        const top = work[work.length - 1];
        const v = top[0];
        const next = succ[v];
        if (top[1] < next.length) {
          const w = next[top[1]++];
          if (!inSet.has(w)) continue;
          if (!index.has(w)) {
            index.set(w, counter); low.set(w, counter); counter++;
            stack.push(w); onStack.add(w);
            work.push([w, 0]);
          } else if (onStack.has(w)) low.set(v, Math.min(low.get(v), index.get(w)));
        } else {
          work.pop();
          if (work.length) { const u = work[work.length - 1][0]; low.set(u, Math.min(low.get(u), low.get(v))); }
          if (low.get(v) === index.get(v)) {
            const comp = [];
            let w;
            do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
            if (comp.length > 1 || succ[v].includes(v)) out.push(...comp);
          }
        }
      }
    }
    return out.sort((a, b) => a - b);
  }

  // Skulle kopplingen pred → succ skapa en cykel (eller koppla en sammanfattning till sin deluppgift)?
  function wouldCreateCycle(project, predId, succId) {
    const tasks = project.tasks || [];
    const ol = outline(tasks);
    const ids = tasks.map(t => String(t.id));
    const from = ids.indexOf(String(predId)), to = ids.indexOf(String(succId));
    if (from < 0 || to < 0 || from === to) return true;
    if (isAncestor(from, to, ol) || isAncestor(to, from, ol)) return true;
    const g = buildGraph(tasks, ol, { from, to, type: 'FS', lag: 0 });
    return g.cyclic.length > 0;
  }

  // ── Schemaläggning ───────────────────────────────────────────────────────
  // Returnerar beräknade värden per rad (samma ordning som project.tasks).
  function schedule(project) {
    const tasks = Array.isArray(project.tasks) ? project.tasks : [];
    const cal = makeCalendar(project.calendar);
    const ol = outline(tasks);
    const g = buildGraph(tasks, ol);
    const ri = resourceInfo(project, cal);
    const n = tasks.length;
    let projStart = parseISO(project.projectStart);
    if (projStart === null) projStart = todayDay();
    projStart = cal.nextWorkday(projStart);

    const out = tasks.map((t, i) => ({
      id: t.id, index: i, wbs: ol.wbs[i], level: ol.levels[i], parent: ol.parent[i],
      isSummary: ol.isSummary[i], isMilestone: false, s: null, e: null, f: null,
      duration: 0, percent: 0, warnings: [],
    }));
    const errors = g.errors.slice();
    if (g.cyclic.length) {
      const members = g.inCycle.length ? g.inCycle : g.cyclic;
      // Sammanfattningar ingår i grafen via sina barn; visa helst bara uppgifterna själva.
      const shown = members.filter(i => !ol.isSummary[i]);
      errors.push({ task: null, msg: 'Cirkulärt beroende mellan rad ' + (shown.length ? shown : members).map(i => i + 1).join(', ') });
      (shown.length ? shown : members).forEach(i => out[i].warnings.push('Ingår i ett cirkulärt beroende'));
    }
    const order = g.order.concat(g.cyclic); // cykliska rader beräknas sist med det som finns

    const durOf = t => {
      const d = Math.round(+t.duration);
      return Number.isFinite(d) && d > 0 ? Math.min(d, 100000) : 0;
    };

    for (const i of order) {
      const t = tasks[i], r = out[i];
      if (ol.isSummary[i]) {
        let s = Infinity, e = -Infinity, first = null, last = null;
        for (const c of ol.children[i]) {
          const rc = out[c];
          if (rc.s === null) continue;
          s = Math.min(s, rc.s); e = Math.max(e, rc.e);
          if (!first || rc.x0 < first.x0) first = rc;
          if (!last || rc.x1 > last.x1) last = rc;
        }
        if (!first) { s = e = projStart; first = last = { x0: s, x1: s, start: toISO(s), finish: toISO(s), f: s }; }
        r.s = s; r.e = e; r.x0 = first.x0; r.x1 = last.x1;
        r.f = last.f;
        r.start = first.start;
        r.finish = last.finish;
        r.duration = cal.workdaysBetween(r.x0, r.x1);
        // %-klart: viktat med lövuppgifternas varaktighet
        let w = 0, sum = 0, cnt = 0, plain = 0;
        for (const leaf of leafDescendants(i, ol)) {
          const p = clampPct(tasks[leaf].percent);
          const d = out[leaf].duration;
          w += d; sum += p * d; cnt++; plain += p;
        }
        r.percent = w > 0 ? Math.round(sum / w) : (cnt ? Math.round(plain / cnt) : 0);
        continue;
      }

      const d = durOf(t);
      r.duration = d;
      r.isMilestone = d === 0;
      r.percent = clampPct(t.percent);
      const tcal = d > 0 ? ri.taskCalendar(t) : cal;
      // Senaste start som ger slut på eller efter X (X = arbetsdagen efter sista dagen)
      const startForEnd = X => (d > 0 ? tcal.addWorkdays(tcal.prevWorkday(X - 1), -(d - 1)) : X);
      let S;
      const manual = t.mode === 'manual';
      const manualStart = parseISO(t.start);
      if (manual && manualStart !== null) {
        S = cal.nextWorkday(manualStart);
      } else {
        let lower = projStart, fromEnd = false;
        for (const inc of g.incoming[i]) {
          const p = out[inc.from];
          if (p.s === null) continue;
          let bound;
          switch (inc.type) {
            case 'SS': bound = cal.addWorkdays(p.s, inc.lag); break;
            case 'FF': bound = startForEnd(cal.addWorkdays(p.e, inc.lag)); break;
            case 'SF': bound = startForEnd(cal.addWorkdays(p.s, inc.lag)); break;
            default: bound = cal.addWorkdays(p.e, inc.lag);
          }
          const endBased = inc.type === 'FS' || inc.type === 'FF';
          if (bound > lower) { lower = bound; fromEnd = endBased; }
          else if (bound === lower && endBased) fromEnd = true;
        }
        const c = t.constraint || {};
        const cDate = parseISO(c.date);
        S = lower;
        // En milstolpe som styrs av en föregångares slut visas på den dagen (som i
        // MS Project), inte på nästa arbetsdag.
        r.atEnd = d === 0 && fromEnd;
        if (cDate !== null) {
          if (c.type === 'SNET') {
            if (tcal.nextWorkday(cDate) > S) r.atEnd = false;
            S = Math.max(S, tcal.nextWorkday(cDate));
          } else if (c.type === 'FNET') {
            const minS = d > 0 ? tcal.addWorkdays(tcal.nextWorkday(cDate), -(d - 1)) : cal.nextWorkday(cDate);
            if (minS > S) r.atEnd = false;
            S = Math.max(S, minS);
          } else if (c.type === 'MSO') {
            S = tcal.nextWorkday(cDate);
            r.atEnd = false;
            if (lower > S) r.warnings.push('Måste starta ' + toISO(S) + ', men beroendena kräver ' + toISO(lower));
          }
        }
        S = tcal.nextWorkday(S);
      }
      r.s = S;
      r.f = d > 0 ? tcal.addWorkdays(S, d - 1) : S;
      r.e = d > 0 ? cal.nextWorkday(r.f + 1) : S;
      r.resources = ri.taskResources(t).map(x => ({ id: x.res.id, name: x.res.name, units: x.units }));
      if (d > 0 && r.resources.length) {
        // Förlängd av frånvaro, eller någon av flera resurser är ledig
        const span = cal.workdaysBetween(S, r.f + 1);
        if (span > d) r.warnings.push(`Förlängd med ${span - d} ${span - d === 1 ? 'dag' : 'dagar'} på grund av frånvaro`);
        const away = ri.taskResources(t).filter(x => {
          for (let day = S; day <= r.f; day++) if (cal.isWorkday(day) && x.res.absent.has(day)) return true;
          return false;
        });
        if (away.length && away.length < r.resources.length) r.warnings.push('Ledig under uppgiften: ' + away.map(x => x.res.name).join(', '));
      }
      if (manual) {
        // Visa en varning om en manuell uppgift ligger före det beroendena kräver
        let need = -Infinity;
        for (const inc of g.incoming[i]) {
          const p = out[inc.from];
          if (p.s === null) continue;
          if (inc.type === 'FS') need = Math.max(need, cal.addWorkdays(p.e, inc.lag));
          if (inc.type === 'SS') need = Math.max(need, cal.addWorkdays(p.s, inc.lag));
        }
        if (need > S) r.warnings.push('Manuell uppgift startar före sin föregångare');
      }
      // Visningsdatum och ritposition: staplar från början av startdagen till slutet
      // av slutdagen; en milstolpe är en punkt (x0 = x1).
      if (r.isMilestone && r.atEnd && S > projStart) {
        const shown = cal.prevWorkday(S - 1);
        r.start = r.finish = toISO(shown);
        r.x0 = r.x1 = shown + 1;
      } else {
        r.start = toISO(S);
        r.finish = toISO(r.f);
        r.x0 = S;
        r.x1 = r.isMilestone ? S : r.f + 1;
      }
    }

    criticalPath(tasks, ol, g, out, cal);

    let minDay = Infinity, maxDay = -Infinity;
    for (const r of out) { minDay = Math.min(minDay, r.x0); maxDay = Math.max(maxDay, r.x1); }
    if (minDay === Infinity) { minDay = projStart; maxDay = projStart + 30; }
    return { tasks: out, errors, calendar: cal, projectStart: projStart, minDay, maxDay, byId: g.idx, resources: ri.res, taskCalendar: ri.taskCalendar };
  }

  // Bakåtpass: senaste slut per lövuppgift, total marginal (arbetsdagar) och kritisk linje
  // (marginal ≤ 0). Räknas i projektkalendern. Uppgifter i cykler får ingen marginal.
  function criticalPath(tasks, ol, g, out, cal) {
    const n = tasks.length;
    const cyclic = new Set(g.cyclic);
    const outs = Array.from({ length: n }, () => []);
    for (let to = 0; to < n; to++) {
      for (const inc of g.incoming[to]) {
        const froms = ol.isSummary[inc.from] ? leafDescendants(inc.from, ol) : [inc.from];
        for (const f of froms) outs[f].push({ to, type: inc.type, lag: inc.lag });
      }
    }
    let end = -Infinity;
    for (let i = 0; i < n; i++) if (!ol.isSummary[i] && out[i].e !== null) end = Math.max(end, out[i].e);
    if (end === -Infinity) return;
    const LE = new Array(n).fill(end);
    const order = g.order.slice().reverse();
    for (const i of order) {
      if (ol.isSummary[i]) continue;
      const di = out[i].duration;
      for (const o of outs[i]) {
        if (cyclic.has(o.to)) continue;
        const dj = out[o.to].duration;
        const LSj = cal.addWorkdays(LE[o.to], -dj);
        let cand;
        switch (o.type) {
          case 'SS': cand = cal.addWorkdays(cal.addWorkdays(LSj, -o.lag), di); break;
          case 'FF': cand = cal.addWorkdays(LE[o.to], -o.lag); break;
          case 'SF': cand = cal.addWorkdays(cal.addWorkdays(LE[o.to], -o.lag), di); break;
          default: cand = cal.addWorkdays(LSj, -o.lag);
        }
        if (cand < LE[i]) LE[i] = cand;
      }
    }
    for (let i = 0; i < n; i++) {
      if (ol.isSummary[i] || cyclic.has(i)) continue;
      const r = out[i];
      r.float = LE[i] >= r.e ? cal.workdaysBetween(r.e, LE[i]) : -cal.workdaysBetween(LE[i], r.e);
      r.critical = r.float <= 0;
    }
    // Sammanfattningar: minsta marginalen bland deluppgifterna
    for (let i = n - 1; i >= 0; i--) {
      if (!ol.isSummary[i]) continue;
      let f = null;
      for (const leaf of leafDescendants(i, ol)) if (out[leaf].float != null) f = f === null ? out[leaf].float : Math.min(f, out[leaf].float);
      out[i].float = f;
      out[i].critical = f !== null && f <= 0;
    }
  }

  // Beläggning per resurs och dag (summa av insats i %), för resursvyn.
  function resourceUsage(project, result) {
    const usage = new Map(); // resurs-id → Map(dag → {units, tasks:[index]})
    for (const id of result.resources.keys()) usage.set(id, new Map());
    (project.tasks || []).forEach((t, i) => {
      const r = result.tasks[i];
      if (!r || r.isSummary || r.isMilestone || !r.resources || !r.resources.length) return;
      for (let d = r.s; d <= r.f; d++) {
        if (!result.calendar.isWorkday(d)) continue;
        for (const a of r.resources) {
          const res = result.resources.get(a.id);
          if (!res || res.absent.has(d)) continue;
          const m = usage.get(a.id);
          const cur = m.get(d) || { units: 0, tasks: [] };
          cur.units += a.units;
          cur.tasks.push(i);
          m.set(d, cur);
        }
      }
    });
    return usage;
  }

  function clampPct(p) {
    p = Math.round(+p);
    return Number.isFinite(p) ? Math.max(0, Math.min(100, p)) : 0;
  }

  // Skriver de beräknade värdena tillbaka i projektet (start/slut för alla, varaktighet
  // och % för sammanfattningar), så att appen och agenter kan läsa filen utan egen motor.
  function applySchedule(project, result) {
    (project.tasks || []).forEach((t, i) => {
      const r = result.tasks[i];
      if (!r) return;
      t.level = r.level;
      t.start = r.start;
      t.finish = r.finish;
      if (r.critical !== undefined) t.critical = !!r.critical; else delete t.critical;
      if (r.float !== undefined && r.float !== null) t.float = r.float; else delete t.float;
      if (r.isSummary) {
        t.summary = true;
        t.duration = r.duration;
        t.percent = r.percent;
        t.milestone = false;
      } else {
        delete t.summary;
        t.duration = r.duration;
        t.milestone = r.isMilestone;
      }
    });
    return project;
  }

  // ── Föregångare som text ("3FS+2; 5SS") ──────────────────────────────────
  // Siffran är radnumret (1-baserat) som i MS Project.
  function formatPredecessors(task, indexById) {
    return (Array.isArray(task.predecessors) ? task.predecessors : []).map(p => {
      const i = indexById.get(String(p.id));
      if (i === undefined) return null;
      const type = DEP_ALIASES[String(p.type || 'FS').toUpperCase()] || 'FS';
      const lag = Math.round(+p.lag || 0);
      if (type === 'FS' && !lag) return String(i + 1);
      return `${i + 1}${type}${lag ? (lag > 0 ? '+' : '') + lag : ''}`;
    }).filter(Boolean).join('; ');
  }

  function parsePredecessors(text, tasks) {
    const preds = [], errors = [];
    const parts = String(text || '').split(/[;,]/).map(s => s.trim()).filter(Boolean);
    for (const part of parts) {
      const m = /^(\d+)\s*([A-Za-z]{2})?\s*(?:([+-])\s*(\d+)\s*(?:d|dag|dagar|ad)?)?$/i.exec(part);
      if (!m) { errors.push(`Förstår inte "${part}"`); continue; }
      const row = +m[1];
      const t = tasks[row - 1];
      if (!t) { errors.push(`Rad ${row} finns inte`); continue; }
      const type = m[2] ? DEP_ALIASES[m[2].toUpperCase()] : 'FS';
      if (!type) { errors.push(`Okänd typ "${m[2]}" (använd FS, SS, FF eller SF)`); continue; }
      const lag = m[3] ? (m[3] === '-' ? -1 : 1) * +m[4] : 0;
      if (preds.some(p => p.id === t.id)) continue;
      preds.push({ id: t.id, type, lag });
    }
    return { preds, errors };
  }

  // ── Varaktighet som text ("5", "5d", "0" = milstolpe) ─────────────────────
  function parseDuration(text) {
    const m = /^\s*(\d{1,6})\s*(d|dag|dagar|ad|v|veckor|vecka|w)?\s*$/i.exec(String(text || ''));
    if (!m) return null;
    let n = +m[1];
    if (m[2] && /^(v|w|vecka|veckor)$/i.test(m[2])) n *= 5;
    return n;
  }

  function formatDuration(d) { return d === 1 ? '1 dag' : `${d} dagar`; }

  // ── Id:n ─────────────────────────────────────────────────────────────────
  function newId(tasks) {
    const used = new Set((tasks || []).map(t => String(t.id)));
    let id;
    do { id = 't' + Math.random().toString(36).slice(2, 10); } while (used.has(id));
    return id;
  }

  return {
    DEP_TYPES, CONSTRAINTS,
    parseISO, toISO, fromYMD, weekday, isoWeek, todayDay, easter, swedishHolidays,
    makeCalendar, normalizeLevels, outline, schedule, applySchedule, wouldCreateCycle, resourceUsage,
    formatPredecessors, parsePredecessors, parseDuration, formatDuration, newId,
  };
});
