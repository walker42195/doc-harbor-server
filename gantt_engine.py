"""Tidsschemats schemaläggningsmotor i Python (servern).

En direkt port av ``static/gantt-engine.js`` som webben använder. Servern räknar
med den när appen ändrar uppgifter (``PUT /api/gantt/<sökväg>?schedule=1``) och
när ett nytt schema skapas. ``tests/test_gantt_engine_parity.py`` kontrollerar att
båda motorerna ger samma resultat.

Modell: en uppgift med start S och varaktighet d arbetsdagar upptar arbetsdagarna
[S, E). Datum är heltal: dagar sedan 1970-01-01.
"""
import math
import re
from datetime import date, timedelta

DEP_TYPES = ("FS", "SS", "FF", "SF")
DEP_ALIASES = {"AS": "FS", "SS": "SS", "AA": "FF", "SA": "SF", "FS": "FS", "FF": "FF", "SF": "SF"}
MAX_STEPS = 20000
_EPOCH = date(1970, 1, 1)
_ISO_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")


# ── Datum ────────────────────────────────────────────────────────────────────

def parse_iso(s):
    if not isinstance(s, str):
        return None
    m = _ISO_RE.match(s)
    if not m:
        return None
    try:
        return (date(int(m[1]), int(m[2]), int(m[3])) - _EPOCH).days
    except ValueError:
        return None


def to_iso(day: int) -> str:
    return (_EPOCH + timedelta(days=day)).isoformat()


def from_ymd(y, m, d) -> int:
    return (date(y, m, d) - _EPOCH).days


def weekday(day: int) -> int:
    """ISO-veckodag: 1 = måndag … 7 = söndag."""
    return (day + 3) % 7 + 1


def year_of(day: int) -> int:
    return (_EPOCH + timedelta(days=day)).year


def today_day() -> int:
    return (date.today() - _EPOCH).days


def _js_round(x: float) -> int:
    return math.floor(x + 0.5)


def _num(v):
    """Som JavaScripts unära + för de värden som kan förekomma i filen."""
    if isinstance(v, bool):
        return float(v)
    if isinstance(v, (int, float)):
        return float(v)
    if v is None:
        return 0.0
    if isinstance(v, str):
        try:
            return float(v.strip()) if v.strip() else 0.0
        except ValueError:
            return math.nan
    return math.nan


def _is_int(v) -> bool:
    return not isinstance(v, bool) and (isinstance(v, int) or (isinstance(v, float) and v.is_integer()))


# ── Svenska helgdagar ────────────────────────────────────────────────────────

def easter(y: int) -> int:
    a, b, c = y % 19, y // 100, y % 100
    d, e, f = b // 4, b % 4, (b + 8) // 25
    g = (b - f + 1) // 3
    h = (19 * a + b - d - g + 15) % 30
    i, k = c // 4, c % 4
    l_ = (32 + 2 * e + 2 * i - h - k) % 7
    m = (a + 11 * h + 22 * l_) // 451
    return from_ymd(y, (h + l_ - 7 * m + 114) // 31, (h + l_ - 7 * m + 114) % 31 + 1)


def swedish_holidays(y: int) -> dict:
    e = easter(y)

    def first(m, d, wd):
        x = from_ymd(y, m, d)
        while weekday(x) != wd:
            x += 1
        return x

    items = [
        (from_ymd(y, 1, 1), "Nyårsdagen"), (from_ymd(y, 1, 6), "Trettondedag jul"),
        (e - 2, "Långfredagen"), (e - 1, "Påskafton"), (e, "Påskdagen"), (e + 1, "Annandag påsk"),
        (from_ymd(y, 5, 1), "Första maj"), (e + 39, "Kristi himmelsfärdsdag"), (e + 49, "Pingstdagen"),
        (from_ymd(y, 6, 6), "Sveriges nationaldag"), (first(6, 19, 5), "Midsommarafton"),
        (first(6, 20, 6), "Midsommardagen"), (first(10, 31, 6), "Alla helgons dag"),
        (from_ymd(y, 12, 24), "Julafton"), (from_ymd(y, 12, 25), "Juldagen"),
        (from_ymd(y, 12, 26), "Annandag jul"), (from_ymd(y, 12, 31), "Nyårsafton"),
    ]
    out = {}
    for d, name in items:
        out.setdefault(d, name)
    return out


# ── Kalender ─────────────────────────────────────────────────────────────────

class Calendar:
    def __init__(self, is_workday):
        self.is_workday = is_workday

    def next_workday(self, day):
        i = 0
        while i < MAX_STEPS and not self.is_workday(day):
            day += 1
            i += 1
        return day

    def prev_workday(self, day):
        i = 0
        while i < MAX_STEPS and not self.is_workday(day):
            day -= 1
            i += 1
        return day

    def add_workdays(self, day, n):
        day = self.next_workday(day)
        steps = 0
        while n > 0 and steps < MAX_STEPS:
            day += 1
            steps += 1
            if self.is_workday(day):
                n -= 1
        while n < 0 and steps < MAX_STEPS:
            day -= 1
            steps += 1
            if self.is_workday(day):
                n += 1
        return day

    def workdays_between(self, a, b):
        if b - a > MAX_STEPS:
            b = a + MAX_STEPS
        return sum(1 for d in range(a, b) if self.is_workday(d))


def make_calendar(cal) -> Calendar:
    cal = cal if isinstance(cal, dict) else {}
    wd = cal.get("workdays")
    wd = [x for x in wd if _is_int(x) and 1 <= x <= 7] if isinstance(wd, list) else [1, 2, 3, 4, 5]
    workdays = set(int(x) for x in wd) or {1, 2, 3, 4, 5}
    use_se = (cal.get("holidays", "SE") if "holidays" in cal else "SE") == "SE"
    exc = {}
    for x in cal.get("exceptions") if isinstance(cal.get("exceptions"), list) else []:
        if not isinstance(x, dict):
            continue
        a, b = parse_iso(x.get("from")), parse_iso(x.get("to") or x.get("from"))
        if a is None or b is None or b < a or b - a > 3700:
            continue
        for d in range(a, b + 1):
            exc[d] = bool(x.get("working"))
    years, cache = {}, {}

    def is_workday(day):
        v = cache.get(day)
        if v is not None:
            return v
        if day in exc:
            v = exc[day]
        else:
            v = weekday(day) in workdays
            if v and use_se:
                y = year_of(day)
                if y not in years:
                    years[y] = swedish_holidays(y)
                v = day not in years[y]
        cache[day] = v
        return v

    return Calendar(is_workday)


# ── Resurser ─────────────────────────────────────────────────────────────────

class _Resources:
    def __init__(self, project, cal):
        self.cal = cal
        self.res = {}
        for r in project.get("resources") if isinstance(project.get("resources"), list) else []:
            if not isinstance(r, dict) or not isinstance(r.get("id"), str):
                continue
            absent = {}
            for a in r.get("absences") if isinstance(r.get("absences"), list) else []:
                if not isinstance(a, dict):
                    continue
                f, t = parse_iso(a.get("from")), parse_iso(a.get("to") or a.get("from"))
                if f is None or t is None or t < f or t - f > 3700:
                    continue
                for d in range(f, t + 1):
                    absent[d] = str(a.get("name") or "Ledig")
            mu = _num(r.get("maxUnits"))
            self.res[r["id"]] = {
                "id": r["id"], "name": str(r.get("name") or r["id"]), "user": r.get("user") or None,
                "maxUnits": mu if math.isfinite(mu) and mu > 0 else 100, "absent": absent,
            }
        self._cals = {}

    def task_resources(self, t):
        out = []
        for a in t.get("assignments") if isinstance(t.get("assignments"), list) else []:
            if not isinstance(a, dict):
                continue
            r = self.res.get(a.get("resource"))
            if r and not any(x[0] is r for x in out):
                u = _num(a.get("units", 100))
                out.append((r, max(0.0, u) if math.isfinite(u) else 100.0))
        return out

    def task_calendar(self, t):
        all_r = self.task_resources(t)
        rs = [x for x in all_r if x[0]["absent"]]
        if not rs or len(rs) < len(all_r):
            return self.cal
        key = "|".join(sorted(x[0]["id"] for x in rs))
        if key not in self._cals:
            cal = self.cal
            self._cals[key] = Calendar(lambda d, rs=rs: cal.is_workday(d) and any(d not in x[0]["absent"] for x in rs))
        return self._cals[key]


# ── Struktur ─────────────────────────────────────────────────────────────────

def normalize_levels(tasks):
    prev = 0
    for t in tasks:
        lv = int(t["level"]) if _is_int(t.get("level")) else 1
        lv = max(1, min(lv, prev + 1))
        t["level"] = lv
        prev = lv
    return tasks


def outline(tasks):
    n = len(tasks)
    levels, prev = [], 0
    for t in tasks:
        lv = int(t["level"]) if _is_int(t.get("level")) else 1
        lv = max(1, min(lv, prev + 1))
        levels.append(lv)
        prev = lv
    parent, is_summary, wbs = [-1] * n, [False] * n, [""] * n
    stack, counters = [], []
    for i in range(n):
        lv = levels[i]
        del stack[lv - 1:]
        parent[i] = stack[lv - 2] if lv > 1 else -1
        stack.append(i)
        del counters[lv:]
        while len(counters) < lv:
            counters.append(0)
        counters[lv - 1] += 1
        wbs[i] = ".".join(str(c) for c in counters)
        if i + 1 < n:
            nl = int(tasks[i + 1]["level"]) if _is_int(tasks[i + 1].get("level")) else 1
            is_summary[i] = max(1, min(nl, lv + 1)) > lv
    children = [[] for _ in range(n)]
    for i in range(n):
        if parent[i] >= 0:
            children[parent[i]].append(i)
    return {"levels": levels, "parent": parent, "is_summary": is_summary, "wbs": wbs, "children": children}


def _leaves(i, ol):
    out = []
    stack = [i]
    while stack:
        j = stack.pop()
        if not ol["is_summary"][j]:
            out.append(j)
        else:
            stack.extend(reversed(ol["children"][j]))
    return out


def _is_ancestor(a, b, ol):
    p = ol["parent"][b]
    while p >= 0:
        if p == a:
            return True
        p = ol["parent"][p]
    return False


def _lag(p):
    v = _num(p.get("lag", 0)) if isinstance(p, dict) else 0
    return _js_round(v) if math.isfinite(v) else 0


def _build_graph(tasks, ol, extra=None):
    n = len(tasks)
    idx = {str(t.get("id")): i for i, t in enumerate(tasks) if t.get("id") is not None}
    incoming = [[] for _ in range(n)]
    succ = [[] for _ in range(n)]
    indeg = [0] * n
    errors = []
    deps = []
    for i, t in enumerate(tasks):
        for p in t.get("predecessors") if isinstance(t.get("predecessors"), list) else []:
            if not isinstance(p, dict):
                continue
            deps.append({"from": idx.get(str(p.get("id"))), "to": i,
                         "type": DEP_ALIASES.get(str(p.get("type") or "FS").upper(), "FS"), "lag": _lag(p)})
    if extra:
        deps.append(extra)
    for d in deps:
        if d["from"] is None:
            continue
        if d["from"] == d["to"] or _is_ancestor(d["from"], d["to"], ol) or _is_ancestor(d["to"], d["from"], ol):
            errors.append({"task": tasks[d["to"]].get("id"), "msg": "Beroende mellan en sammanfattning och dess egen deluppgift ignoreras"})
            continue
        targets = _leaves(d["to"], ol) if ol["is_summary"][d["to"]] else [d["to"]]
        for t in targets:
            incoming[t].append({"from": d["from"], "type": d["type"], "lag": d["lag"]})
            succ[d["from"]].append(t)
            indeg[t] += 1
    for i in range(n):
        if ol["parent"][i] >= 0:
            succ[i].append(ol["parent"][i])
            indeg[ol["parent"][i]] += 1
    import heapq
    deg = indeg[:]
    heap = [i for i in range(n) if deg[i] == 0]
    heapq.heapify(heap)
    order = []
    while heap:
        i = heapq.heappop(heap)
        order.append(i)
        for j in succ[i]:
            deg[j] -= 1
            if deg[j] == 0:
                heapq.heappush(heap, j)
    cyclic = [i for i in range(n) if deg[i] > 0] if len(order) < n else []
    return {"idx": idx, "incoming": incoming, "order": order, "cyclic": cyclic,
            "in_cycle": _cycle_members(cyclic, succ) if cyclic else [], "errors": errors}


def _cycle_members(nodes, succ):
    in_set = set(nodes)
    index, low, on_stack, stack, out = {}, {}, set(), [], []
    counter = 0
    for start in nodes:
        if start in index:
            continue
        work = [[start, 0]]
        index[start] = low[start] = counter
        counter += 1
        stack.append(start)
        on_stack.add(start)
        while work:
            top = work[-1]
            v = top[0]
            nxt = succ[v]
            if top[1] < len(nxt):
                w = nxt[top[1]]
                top[1] += 1
                if w not in in_set:
                    continue
                if w not in index:
                    index[w] = low[w] = counter
                    counter += 1
                    stack.append(w)
                    on_stack.add(w)
                    work.append([w, 0])
                elif w in on_stack:
                    low[v] = min(low[v], index[w])
            else:
                work.pop()
                if work:
                    u = work[-1][0]
                    low[u] = min(low[u], low[v])
                if low[v] == index[v]:
                    comp = []
                    while True:
                        w = stack.pop()
                        on_stack.discard(w)
                        comp.append(w)
                        if w == v:
                            break
                    if len(comp) > 1 or v in succ[v]:
                        out.extend(comp)
    return sorted(out)


def would_create_cycle(project, pred_id, succ_id) -> bool:
    tasks = project.get("tasks") or []
    ol = outline(tasks)
    ids = [str(t.get("id")) for t in tasks]
    try:
        f, t = ids.index(str(pred_id)), ids.index(str(succ_id))
    except ValueError:
        return True
    if f == t or _is_ancestor(f, t, ol) or _is_ancestor(t, f, ol):
        return True
    return bool(_build_graph(tasks, ol, {"from": f, "to": t, "type": "FS", "lag": 0})["cyclic"])


def _clamp_pct(p):
    v = _num(p)
    return max(0, min(100, _js_round(v))) if math.isfinite(v) else 0


# ── Schemaläggning ───────────────────────────────────────────────────────────

def schedule(project) -> dict:
    tasks = project.get("tasks") if isinstance(project.get("tasks"), list) else []
    cal = make_calendar(project.get("calendar"))
    ol = outline(tasks)
    g = _build_graph(tasks, ol)
    ri = _Resources(project, cal)
    n = len(tasks)
    ps = parse_iso(project.get("projectStart"))
    proj_start = cal.next_workday(today_day() if ps is None else ps)

    out = [{"id": t.get("id"), "index": i, "wbs": ol["wbs"][i], "level": ol["levels"][i], "parent": ol["parent"][i],
            "isSummary": ol["is_summary"][i], "isMilestone": False, "s": None, "e": None, "f": None,
            "duration": 0, "percent": 0, "warnings": [], "atEnd": False} for i, t in enumerate(tasks)]
    errors = list(g["errors"])
    if g["cyclic"]:
        members = g["in_cycle"] or g["cyclic"]
        shown = [i for i in members if not ol["is_summary"][i]] or members
        errors.append({"task": None, "msg": "Cirkulärt beroende mellan rad " + ", ".join(str(i + 1) for i in shown)})
        for i in shown:
            out[i]["warnings"].append("Ingår i ett cirkulärt beroende")
    order = g["order"] + g["cyclic"]

    def dur_of(t):
        v = _num(t.get("duration"))
        if not math.isfinite(v):
            return 0
        d = _js_round(v)
        return min(d, 100000) if d > 0 else 0

    for i in order:
        t, r = tasks[i], out[i]
        if ol["is_summary"][i]:
            s, e, first, last = math.inf, -math.inf, None, None
            for c in ol["children"][i]:
                rc = out[c]
                if rc["s"] is None:
                    continue
                s, e = min(s, rc["s"]), max(e, rc["e"])
                if first is None or rc["x0"] < first["x0"]:
                    first = rc
                if last is None or rc["x1"] > last["x1"]:
                    last = rc
            if first is None:
                s = e = proj_start
                first = last = {"x0": s, "x1": s, "start": to_iso(s), "finish": to_iso(s), "f": s}
            r.update(s=s, e=e, x0=first["x0"], x1=last["x1"], f=last["f"], start=first["start"], finish=last["finish"])
            r["duration"] = cal.workdays_between(r["x0"], r["x1"])
            w = sm = cnt = plain = 0
            for leaf in _leaves(i, ol):
                p = _clamp_pct(tasks[leaf].get("percent"))
                d = out[leaf]["duration"]
                w += d
                sm += p * d
                cnt += 1
                plain += p
            r["percent"] = _js_round(sm / w) if w > 0 else (_js_round(plain / cnt) if cnt else 0)
            continue

        d = dur_of(t)
        r["duration"], r["isMilestone"], r["percent"] = d, d == 0, _clamp_pct(t.get("percent"))
        tcal = ri.task_calendar(t) if d > 0 else cal

        def start_for_end(x, d=d, tcal=tcal):
            return tcal.add_workdays(tcal.prev_workday(x - 1), -(d - 1)) if d > 0 else x

        manual = t.get("mode") == "manual"
        manual_start = parse_iso(t.get("start"))
        if manual and manual_start is not None:
            S = cal.next_workday(manual_start)
        else:
            lower, from_end = proj_start, False
            for inc in g["incoming"][i]:
                p = out[inc["from"]]
                if p["s"] is None:
                    continue
                typ, lag = inc["type"], inc["lag"]
                if typ == "SS":
                    bound = cal.add_workdays(p["s"], lag)
                elif typ == "FF":
                    bound = start_for_end(cal.add_workdays(p["e"], lag))
                elif typ == "SF":
                    bound = start_for_end(cal.add_workdays(p["s"], lag))
                else:
                    bound = cal.add_workdays(p["e"], lag)
                end_based = typ in ("FS", "FF")
                if bound > lower:
                    lower, from_end = bound, end_based
                elif bound == lower and end_based:
                    from_end = True
            c = t.get("constraint") if isinstance(t.get("constraint"), dict) else {}
            c_date = parse_iso(c.get("date"))
            S = lower
            r["atEnd"] = d == 0 and from_end
            if c_date is not None:
                ctype = c.get("type")
                if ctype == "SNET":
                    if tcal.next_workday(c_date) > S:
                        r["atEnd"] = False
                    S = max(S, tcal.next_workday(c_date))
                elif ctype == "FNET":
                    min_s = tcal.add_workdays(tcal.next_workday(c_date), -(d - 1)) if d > 0 else cal.next_workday(c_date)
                    if min_s > S:
                        r["atEnd"] = False
                    S = max(S, min_s)
                elif ctype == "MSO":
                    S = tcal.next_workday(c_date)
                    r["atEnd"] = False
                    if lower > S:
                        r["warnings"].append(f"Måste starta {to_iso(S)}, men beroendena kräver {to_iso(lower)}")
            S = tcal.next_workday(S)
        r["s"] = S
        r["f"] = tcal.add_workdays(S, d - 1) if d > 0 else S
        r["e"] = cal.next_workday(r["f"] + 1) if d > 0 else S
        tres = ri.task_resources(t)
        r["resources"] = [{"id": x[0]["id"], "name": x[0]["name"], "units": x[1]} for x in tres]
        if d > 0 and tres:
            span = cal.workdays_between(S, r["f"] + 1)
            if span > d:
                k = span - d
                r["warnings"].append(f"Förlängd med {k} {'dag' if k == 1 else 'dagar'} på grund av frånvaro")
            away = [x for x in tres if any(cal.is_workday(day) and day in x[0]["absent"] for day in range(S, r["f"] + 1))]
            if away and len(away) < len(tres):
                r["warnings"].append("Ledig under uppgiften: " + ", ".join(x[0]["name"] for x in away))
        if manual:
            need = -math.inf
            for inc in g["incoming"][i]:
                p = out[inc["from"]]
                if p["s"] is None:
                    continue
                if inc["type"] == "FS":
                    need = max(need, cal.add_workdays(p["e"], inc["lag"]))
                if inc["type"] == "SS":
                    need = max(need, cal.add_workdays(p["s"], inc["lag"]))
            if need > S:
                r["warnings"].append("Manuell uppgift startar före sin föregångare")
        if r["isMilestone"] and r["atEnd"] and S > proj_start:
            shown = cal.prev_workday(S - 1)
            r["start"] = r["finish"] = to_iso(shown)
            r["x0"] = r["x1"] = shown + 1
        else:
            r["start"], r["finish"] = to_iso(S), to_iso(r["f"])
            r["x0"] = S
            r["x1"] = S if r["isMilestone"] else r["f"] + 1

    _critical_path(tasks, ol, g, out, cal)
    return {"tasks": out, "errors": errors, "projectStart": proj_start}


def _critical_path(tasks, ol, g, out, cal):
    n = len(tasks)
    cyclic = set(g["cyclic"])
    outs = [[] for _ in range(n)]
    for to in range(n):
        for inc in g["incoming"][to]:
            froms = _leaves(inc["from"], ol) if ol["is_summary"][inc["from"]] else [inc["from"]]
            for f in froms:
                outs[f].append((to, inc["type"], inc["lag"]))
    ends = [out[i]["e"] for i in range(n) if not ol["is_summary"][i] and out[i]["e"] is not None]
    if not ends:
        return
    end = max(ends)
    LE = [end] * n
    for i in reversed(g["order"]):
        if ol["is_summary"][i]:
            continue
        di = out[i]["duration"]
        for to, typ, lag in outs[i]:
            if to in cyclic:
                continue
            dj = out[to]["duration"]
            ls_j = cal.add_workdays(LE[to], -dj)
            if typ == "SS":
                cand = cal.add_workdays(cal.add_workdays(ls_j, -lag), di)
            elif typ == "FF":
                cand = cal.add_workdays(LE[to], -lag)
            elif typ == "SF":
                cand = cal.add_workdays(cal.add_workdays(LE[to], -lag), di)
            else:
                cand = cal.add_workdays(ls_j, -lag)
            if cand < LE[i]:
                LE[i] = cand
    for i in range(n):
        if ol["is_summary"][i] or i in cyclic:
            continue
        r = out[i]
        r["float"] = cal.workdays_between(r["e"], LE[i]) if LE[i] >= r["e"] else -cal.workdays_between(LE[i], r["e"])
        r["critical"] = r["float"] <= 0
    for i in range(n - 1, -1, -1):
        if not ol["is_summary"][i]:
            continue
        fl = [out[leaf]["float"] for leaf in _leaves(i, ol) if out[leaf].get("float") is not None]
        out[i]["float"] = min(fl) if fl else None
        out[i]["critical"] = bool(fl) and min(fl) <= 0


def apply_schedule(project, result):
    """Skriver de beräknade värdena tillbaka i projektet (samma fält som webbens motor)."""
    for i, t in enumerate(project.get("tasks") or []):
        r = result["tasks"][i]
        t["level"] = r["level"]
        t["start"] = r["start"]
        t["finish"] = r["finish"]
        if "critical" in r:
            t["critical"] = bool(r["critical"])
        else:
            t.pop("critical", None)
        if r.get("float") is not None:
            t["float"] = r["float"]
        else:
            t.pop("float", None)
        if r["isSummary"]:
            t["summary"] = True
            t["duration"] = r["duration"]
            t["percent"] = r["percent"]
            t["milestone"] = False
        else:
            t.pop("summary", None)
            t["duration"] = r["duration"]
            t["milestone"] = r["isMilestone"]
    return project


def cleanup_links(project):
    """Tar bort kopplingar till uppgifter som saknas och mellan en sammanfattning och dess deluppgifter."""
    tasks = project.get("tasks") or []
    ol = outline(tasks)
    idx = {t.get("id"): i for i, t in enumerate(tasks)}
    for i, t in enumerate(tasks):
        preds = t.get("predecessors") if isinstance(t.get("predecessors"), list) else []
        t["predecessors"] = [
            p for p in preds
            if isinstance(p, dict) and p.get("id") in idx and idx[p["id"]] != i
            and not _is_ancestor(idx[p["id"]], i, ol) and not _is_ancestor(i, idx[p["id"]], ol)
        ]
    return project
