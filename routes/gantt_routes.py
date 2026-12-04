"""Tidsschema (Gantt): filer ``*.gantt.json`` var som helst i trädet.

Behörigheten följer filträdet (``safe_path``), så ett schema i en gruppmapp
delas med gruppen. Sparning kräver ``X-If-Version`` (konfliktkontroll som i
Kanban/Att-göra) och validerar innehållet; datumen räknas fram av motorn i
webben (``static/gantt-engine.js``) och sparas i filen så att appen och
agenter kan läsa schemat utan egen motor.
"""
import json
import logging
import os
import re
from urllib.parse import quote
from datetime import date, timedelta
from pathlib import Path

from flask import Blueprint, abort, jsonify, render_template, request

import gantt_engine
import notify
from auth import requires_auth
from db import get_db
from config import ROOT
from helpers import get_accessible_paths, make_breadcrumbs, safe_path
from routes.module_store import (
    IF_VERSION_HEADER, VERSION_HEADER, file_version, locked, member_groups, module_dir, write_item,
)

bp = Blueprint("gantt", __name__)

EXT = ".gantt.json"
FOLDER = "Tidsscheman"          # standardmapp när ett schema skapas från /gantt
FORMAT = "doc-harbor-gantt"
MAX_BYTES = 5 * 1024 * 1024
MAX_TASKS = 5000
MAX_RESOURCES = 200
MAX_EXCEPTIONS = 1000
LIST_MAX = 500
LIST_DEPTH = 6
SKIP_DIRS = {".versions", ".git", "node_modules", "__pycache__"}

_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,64}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_BAD_NAME_CHARS = set('/\\<>:"|?*\x00')
DEP_TYPES = {"FS", "SS", "FF", "SF"}
CONSTRAINTS = {"ASAP", "SNET", "FNET", "MSO"}
ZOOMS = {"day", "week", "month", "quarter"}


# ── Hjälp ────────────────────────────────────────────────────────────────────

def _is_gantt(rel: str) -> bool:
    return rel.lower().endswith(EXT)


def _rel(path: Path) -> str:
    return str(path.relative_to(ROOT.resolve()))


def _display_name(filename: str) -> str:
    return filename[: -len(EXT)] if filename.lower().endswith(EXT) else filename


def _gantt_path(rel: str) -> Path:
    if not _is_gantt(rel):
        abort(400)
    return safe_path(rel)


def _read(path: Path):
    try:
        return json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except (OSError, ValueError):
        return None


# ── Validering ───────────────────────────────────────────────────────────────

class Invalid(Exception):
    pass


def _date(v, what, required=False):
    if v is None or v == "":
        if required:
            raise Invalid(f"{what} saknas")
        return
    if not isinstance(v, str) or not _DATE_RE.match(v):
        raise Invalid(f"{what} måste vara ett datum (ÅÅÅÅ-MM-DD)")
    try:
        date.fromisoformat(v)
    except ValueError:
        raise Invalid(f"{what} är inte ett giltigt datum")


def _str(v, what, maxlen):
    if v is None:
        return
    if not isinstance(v, str):
        raise Invalid(f"{what} måste vara text")
    if len(v) > maxlen:
        raise Invalid(f"{what} är för lång (max {maxlen} tecken)")


def _num(v, what, lo, hi, integer=False):
    if v is None:
        return
    if isinstance(v, bool) or not isinstance(v, (int, float)) or (integer and not float(v).is_integer()):
        raise Invalid(f"{what} måste vara ett {'heltal' if integer else 'tal'}")
    if not lo <= v <= hi:
        raise Invalid(f"{what} måste vara mellan {lo} och {hi}")


def _list(v, what, maxlen):
    if v is None:
        return []
    if not isinstance(v, list):
        raise Invalid(f"{what} måste vara en lista")
    if len(v) > maxlen:
        raise Invalid(f"{what}: högst {maxlen} st")
    return v


def _obj(v, what):
    if not isinstance(v, dict):
        raise Invalid(f"{what} måste vara ett objekt")
    return v


def validate(data) -> None:
    """Kastar Invalid med ett begripligt meddelande om något är fel."""
    _obj(data, "Schemat")
    if data.get("format") != FORMAT:
        raise Invalid(f'"format" måste vara "{FORMAT}"')
    if data.get("version") != 1:
        raise Invalid("Okänd version (bara 1 stöds)")
    _str(data.get("title"), "Titeln", 300)
    _date(data.get("projectStart"), "Projektets start", required=True)

    cal = data.get("calendar")
    if cal is not None:
        _obj(cal, "Kalendern")
        wd = _list(cal.get("workdays"), "Arbetsdagar", 7)
        if cal.get("workdays") is not None and (not wd or any(isinstance(x, bool) or x not in range(1, 8) for x in wd)):
            raise Invalid("Arbetsdagar måste vara 1–7 (måndag–söndag), minst en")
        if cal.get("holidays") not in (None, "", "SE"):
            raise Invalid('Helgdagar måste vara "SE" eller tomt')
        for i, x in enumerate(_list(cal.get("exceptions"), "Undantag", MAX_EXCEPTIONS)):
            _obj(x, f"Undantag {i + 1}")
            _date(x.get("from"), f"Undantag {i + 1}: från", required=True)
            _date(x.get("to"), f"Undantag {i + 1}: till")
            if x.get("to") and x["to"] < x["from"]:
                raise Invalid(f"Undantag {i + 1}: slutar före start")
            _str(x.get("name"), f"Undantag {i + 1}: namn", 200)

    res_ids = set()
    for i, r in enumerate(_list(data.get("resources"), "Resurser", MAX_RESOURCES)):
        _obj(r, f"Resurs {i + 1}")
        rid = r.get("id")
        if not isinstance(rid, str) or not _ID_RE.match(rid):
            raise Invalid(f"Resurs {i + 1}: ogiltigt id")
        if rid in res_ids:
            raise Invalid(f"Resurs {i + 1}: id:t {rid} används två gånger")
        res_ids.add(rid)
        _str(r.get("name"), f"Resurs {i + 1}: namn", 200)
        _str(r.get("user"), f"Resurs {i + 1}: konto", 200)
        _num(r.get("maxUnits"), f"Resurs {i + 1}: max insats", 0, 10000)
        if r.get("color") is not None and not (isinstance(r["color"], str) and _COLOR_RE.match(r["color"])):
            raise Invalid(f"Resurs {i + 1}: färgen måste vara #rrggbb")
        for j, a in enumerate(_list(r.get("absences"), f"Resurs {i + 1}: frånvaro", MAX_EXCEPTIONS)):
            _obj(a, f"Resurs {i + 1}: frånvaro {j + 1}")
            _date(a.get("from"), f"Resurs {i + 1}: frånvaro {j + 1} från", required=True)
            _date(a.get("to"), f"Resurs {i + 1}: frånvaro {j + 1} till")
            _str(a.get("name"), f"Resurs {i + 1}: frånvaro {j + 1} namn", 200)

    tasks = _list(data.get("tasks"), "Uppgifter", MAX_TASKS)
    task_ids = []
    for i, t in enumerate(tasks):
        what = f"Uppgift {i + 1}"
        _obj(t, what)
        tid = t.get("id")
        if not isinstance(tid, str) or not _ID_RE.match(tid):
            raise Invalid(f"{what}: ogiltigt id")
        task_ids.append(tid)
    if len(set(task_ids)) != len(task_ids):
        raise Invalid("Två uppgifter har samma id")
    known = set(task_ids)

    for i, t in enumerate(tasks):
        what = f"Uppgift {i + 1}"
        _str(t.get("name"), f"{what}: namn", 500)
        _num(t.get("level"), f"{what}: nivå", 1, 50, integer=True)
        _num(t.get("duration"), f"{what}: varaktighet", 0, 100000)
        _num(t.get("percent"), f"{what}: % klart", 0, 100)
        _date(t.get("start"), f"{what}: start")
        _date(t.get("finish"), f"{what}: slut")
        _str(t.get("notes"), f"{what}: anteckningar", 20000)
        _num(t.get("float"), f"{what}: marginal", -1000000, 1000000)
        for flag in ("milestone", "summary", "critical"):
            if t.get(flag) is not None and not isinstance(t[flag], bool):
                raise Invalid(f"{what}: {flag} måste vara true/false")
        if t.get("mode") not in (None, "auto", "manual"):
            raise Invalid(f'{what}: läget måste vara "auto" eller "manual"')
        c = t.get("constraint")
        if c is not None:
            _obj(c, f"{what}: begränsning")
            if c.get("type", "ASAP") not in CONSTRAINTS:
                raise Invalid(f"{what}: okänd begränsning")
            _date(c.get("date"), f"{what}: begränsningens datum", required=c.get("type", "ASAP") != "ASAP")
        for p in _list(t.get("predecessors"), f"{what}: föregångare", 200):
            _obj(p, f"{what}: föregångare")
            if p.get("id") not in known:
                raise Invalid(f"{what}: föregångaren finns inte")
            if p.get("id") == t["id"]:
                raise Invalid(f"{what}: kan inte vara sin egen föregångare")
            if p.get("type", "FS") not in DEP_TYPES:
                raise Invalid(f"{what}: beroendetypen måste vara FS, SS, FF eller SF")
            _num(p.get("lag", 0), f"{what}: fördröjning", -100000, 100000, integer=True)
        for a in _list(t.get("assignments"), f"{what}: resurser", MAX_RESOURCES):
            _obj(a, f"{what}: resurs")
            if a.get("resource") not in res_ids:
                raise Invalid(f"{what}: resursen finns inte")
            _num(a.get("units", 100), f"{what}: insats", 0, 10000)
        b = t.get("baseline")
        if b is not None:
            _obj(b, f"{what}: baslinje")
            _date(b.get("start"), f"{what}: baslinjens start")
            _date(b.get("finish"), f"{what}: baslinjens slut")
            _num(b.get("duration"), f"{what}: baslinjens varaktighet", 0, 100000)

    if data.get("baselineSavedAt") is not None:
        _str(data["baselineSavedAt"], "baselineSavedAt", 40)
    view = data.get("view")
    if view is not None:
        _obj(view, "Vyn")
        if view.get("zoom") not in (None, *ZOOMS):
            raise Invalid("Okänd zoomnivå")
        cols = _list(view.get("columns"), "Kolumner", 30)
        if any(not isinstance(c, str) or len(c) > 30 for c in cols):
            raise Invalid("Ogiltig kolumn")


# ── Mall för nya scheman ─────────────────────────────────────────────────────

def template(title: str, start: date | None = None) -> dict:
    """Ett nytt schema med några exempeluppgifter, beroenden och en milstolpe.
    Datumen räknas fram av serverns motor, så de stämmer även om schemat aldrig
    öppnas i webben."""
    if start is None:
        start = date.today()
        start += timedelta(days=(7 - start.weekday()) % 7)  # närmaste måndag
    rows = [  # (id, namn, nivå, varaktighet, föregångare)
        ("t1", "Förstudie", 1, None, None),
        ("t2", "Behovsanalys", 2, 3, None),
        ("t3", "Kravspecifikation", 2, 4, "t2"),
        ("t4", "Genomförande", 1, None, None),
        ("t5", "Utveckling", 2, 10, "t3"),
        ("t6", "Test", 2, 5, "t5"),
        ("t7", "Leverans", 1, 0, "t6"),
    ]
    tasks = []
    for tid, name, level, dur, pred in rows:
        t = {"id": tid, "name": name, "level": level, "percent": 0,
             "predecessors": [{"id": pred, "type": "FS", "lag": 0}] if pred else []}
        if dur is not None:
            t["duration"] = dur
        tasks.append(t)
    data = {
        "format": FORMAT, "version": 1, "title": title, "projectStart": start.isoformat(),
        "calendar": {"workdays": [1, 2, 3, 4, 5], "holidays": "SE", "exceptions": []},
        "resources": [], "tasks": tasks, "baselineSavedAt": None,
        "view": {"zoom": "week"},
    }
    return gantt_engine.apply_schedule(data, gantt_engine.schedule(data))


# ── Listning ─────────────────────────────────────────────────────────────────

def _find(base: Path, limit: int) -> list[Path]:
    found = []
    base_depth = len(base.parts)
    for dirpath, dirs, files in os.walk(base):
        depth = len(Path(dirpath).parts) - base_depth
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and d not in SKIP_DIRS) if depth < LIST_DEPTH else []
        for f in sorted(files, key=str.lower):
            if f.lower().endswith(EXT) and not f.startswith("."):
                found.append(Path(dirpath) / f)
                if len(found) >= limit:
                    return found
    return found


def _item(path: Path, base: Path) -> dict:
    folder = str(path.parent.relative_to(base)) if path.parent != base else ""
    return {"name": _display_name(path.name), "rel": _rel(path), "folder": "" if folder == "." else folder}


# ── Sidor ────────────────────────────────────────────────────────────────────

@bp.route("/gantt")
@requires_auth
def gantt_index():
    return render_template("gantt.html", rel=None, name=None, crumbs=[("doc-harbor", "/"), ("Tidsscheman", "/gantt")],
                           can_edit=request.user_role != "read-only")


@bp.route("/gantt/<path:rel>")
@requires_auth
def gantt_view(rel):
    path = _gantt_path(rel)
    if not path.is_file():
        abort(404)
    rel = _rel(path)
    return render_template("gantt.html", rel=rel, name=_display_name(path.name), crumbs=make_breadcrumbs(rel),
                           can_edit=request.user_role != "read-only")


# ── API ──────────────────────────────────────────────────────────────────────

@bp.route("/api/gantt", methods=["GET"])
@requires_auth
def api_list():
    """Scheman i användarens egen mapp och i grupperna hen är med i (även för admin)."""
    user_base = None
    for p in get_accessible_paths(request.username, "read-write"):
        if p.parent.name == "Users":
            user_base = p
    remaining = LIST_MAX
    personal = []
    if user_base and user_base.is_dir():
        personal = [_item(p, user_base) for p in _find(user_base, remaining)]
        remaining -= len(personal)
    groups = []
    for g in member_groups(request.username):
        base = (ROOT / "Groups" / g["id"]).resolve()
        items = [_item(p, base) for p in _find(base, remaining)] if base.is_dir() and remaining > 0 else []
        remaining -= len(items)
        groups.append({"group_id": g["id"], "group_name": g["name"], "items": items})
    return jsonify({"personal": personal, "groups": groups, "truncated": remaining <= 0})


@bp.route("/api/gantt/<path:rel>", methods=["GET"])
@requires_auth
def api_get(rel):
    path = _gantt_path(rel)
    if not path.is_file():
        return jsonify({"error": "Schemat finns inte"}), 404
    try:
        empty = path.stat().st_size == 0 or not path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        empty = False
    if empty:
        # En tom fil (t.ex. skapad med "Ny fil") öppnas som ett tomt schema.
        data = template(_display_name(path.name))
        data["tasks"] = []
    else:
        data = _read(path)
    if data is None:
        return jsonify({"error": "Filen är inte giltig JSON", "version": file_version(path)}), 422
    resp = jsonify(data)
    resp.headers[VERSION_HEADER] = file_version(path)
    return resp


@bp.route("/api/gantt/<path:rel>", methods=["PUT", "POST"])
@requires_auth
def api_save(rel):
    if request.user_role == "read-only":
        return jsonify({"error": "Forbidden: Read-only access"}), 403
    path = _gantt_path(rel)
    if not path.is_file():
        return jsonify({"error": "Schemat finns inte"}), 404
    if (request.content_length or 0) > MAX_BYTES:
        return jsonify({"error": "Schemat är för stort (max 5 MB)"}), 413
    data = request.get_json(silent=True)
    if request.args.get("schedule") == "1" and isinstance(data, dict) and isinstance(data.get("tasks"), list):
        # Appen saknar egen motor: servern räknar fram datumen innan filen sparas.
        try:
            tasks = data["tasks"]
            if all(isinstance(t, dict) for t in tasks):
                gantt_engine.normalize_levels(tasks)
                gantt_engine.cleanup_links(data)
                gantt_engine.apply_schedule(data, gantt_engine.schedule(data))
        except (TypeError, ValueError, KeyError, AttributeError):
            pass  # valideringen nedan ger ett begripligt fel
    try:
        validate(data)
    except Invalid as e:
        return jsonify({"error": str(e)}), 400
    content = json.dumps(data, ensure_ascii=False, indent=1)
    if len(content.encode("utf-8")) > MAX_BYTES:
        return jsonify({"error": "Schemat är för stort (max 5 MB)"}), 413
    base = request.headers.get(IF_VERSION_HEADER)
    with locked(path.parent):
        current = file_version(path)
        if base is None:
            # Sparning utan version skulle kunna skriva över någon annans ändringar.
            return jsonify({"error": "X-If-Version krävs", "version": current}), 428
        if base != current:
            return jsonify({"error": "conflict", "version": current, "data": _read(path)}), 409
        old = _read(path)
        version = write_item(path, content, keep_history=True)
    try:
        _notify_assignments(old if isinstance(old, dict) else None, data, path)
    except Exception:  # en notis får aldrig stoppa sparningen
        logging.getLogger(__name__).exception("Tilldelningsnotis misslyckades")
    resp = jsonify({"success": True, "version": version})
    if request.args.get("schedule") == "1":
        resp = jsonify({"success": True, "version": version, "data": data})
    resp.headers[VERSION_HEADER] = version
    return resp


@bp.route("/api/gantt/create", methods=["POST"])
@requires_auth
def api_create():
    """``{name, dir}`` skapar ``<dir>/<name>.gantt.json``; utan ``dir`` hamnar det i
    ``Tidsscheman/`` i den egna mappen eller i gruppen ``group``."""
    if request.user_role == "read-only":
        return jsonify({"error": "Forbidden: Read-only access"}), 403
    body = request.get_json(silent=True) or {}
    name = str(body.get("name") or "").strip()
    if name.lower().endswith(EXT):
        name = name[: -len(EXT)].strip()
    if not name or len(name) > 120 or name.startswith(".") or any(c in _BAD_NAME_CHARS or ord(c) < 32 for c in name):
        return jsonify({"error": "Ogiltigt namn"}), 400
    dir_rel = str(body.get("dir") or "").strip("/")
    if dir_rel:
        directory = safe_path(dir_rel)
        if not directory.is_dir():
            return jsonify({"error": "Mappen finns inte"}), 404
    else:
        group = str(body.get("group") or "").strip() or None
        directory = module_dir(FOLDER, group)
    path = (directory / f"{name}{EXT}").resolve()
    if path.parent != directory.resolve():
        abort(403)
    safe_path(_rel(path))  # samma behörighetskontroll som filträdet
    with locked(directory):
        if path.exists():
            return jsonify({"error": "Det finns redan ett schema med det namnet där"}), 400
        version = write_item(path, json.dumps(template(name), ensure_ascii=False, indent=1), keep_history=False)
    return jsonify({"success": True, "rel": _rel(path), "name": name, "version": version})


# ── Notiser vid tilldelning ──────────────────────────────────────────────────

def _assignments(data) -> dict:
    """{(uppgifts-id, användarnamn): uppgift} för resurser som är kopplade till ett konto."""
    if not isinstance(data, dict):
        return {}
    users = {r.get("id"): r.get("user") for r in data.get("resources") or [] if isinstance(r, dict) and r.get("user")}
    out = {}
    for t in data.get("tasks") or []:
        if not isinstance(t, dict):
            continue
        for a in t.get("assignments") or []:
            u = users.get(a.get("resource")) if isinstance(a, dict) else None
            if u:
                out[(t.get("id"), u)] = t
    return out


def _base_url() -> str:
    base = os.environ.get("PUBLIC_URL", "").strip().rstrip("/")
    if base:
        return base
    proto = request.headers.get("X-Forwarded-Proto", request.scheme).split(",")[0].strip() or "https"
    host = request.headers.get("X-Forwarded-Host", request.host).split(",")[0].strip()
    return f"{proto}://{host}"


def _notify_assignments(old, new, path: Path) -> None:
    before = set(_assignments(old)) if old else set()
    added = [(tid, u, t) for (tid, u), t in _assignments(new).items() if (tid, u) not in before and u != request.username]
    if not added:
        return
    rel = _rel(path)
    link = f"{_base_url()}/gantt/{quote(rel)}"
    title = new.get("title") or _display_name(path.name)
    conn = get_db()
    try:
        for tid, username, t in added:
            row = conn.execute("SELECT email, role, notify_email FROM users WHERE username = ?", (username,)).fetchone()
            if not row or not row["email"] or not row["notify_email"]:
                continue
            # Bara den som själv kan öppna schemat får ett mejl om det.
            accessible = get_accessible_paths(username, row["role"])
            if not any(path == a or str(path).startswith(str(a) + "/") for a in accessible):
                continue
            notify.enqueue(username, row["email"], {
                "actor": request.username, "task": t.get("name") or "(namnlös)", "task_id": tid,
                "schedule": title, "start": t.get("start") or "", "finish": t.get("finish") or t.get("start") or "",
                "link": link,
            })
    finally:
        conn.close()


@bp.route("/api/me/settings", methods=["GET", "POST"])
@requires_auth
def api_my_settings():
    """Egna inställningar: ``notify_email`` (mejl när man tilldelas en uppgift)."""
    conn = get_db()
    try:
        if request.method == "POST":
            body = request.get_json(silent=True) or {}
            if "notify_email" in body:
                conn.execute("UPDATE users SET notify_email = ? WHERE username = ?",
                             (1 if body["notify_email"] else 0, request.username))
                conn.commit()
        row = conn.execute("SELECT email, notify_email FROM users WHERE username = ?", (request.username,)).fetchone()
    finally:
        conn.close()
    return jsonify({"notify_email": bool(row["notify_email"]) if row else False, "has_email": bool(row and row["email"])})
