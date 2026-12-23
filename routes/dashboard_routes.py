"""Hem-översikt (/home), fästa favoriter (/api/pins) och samlad dashboard (/api/dashboard)."""
import json
import os
import time
from datetime import date, timedelta
from pathlib import Path
from urllib.parse import quote

from flask import Blueprint, jsonify, render_template, request

from auth import requires_auth
from config import ROOT, public_shares_enabled
from db import get_db
from helpers import fmt_size, get_accessible_paths, safe_path
from routes.module_store import member_groups

bp = Blueprint("dashboard", __name__)

SKIP_DIRS = {
    ".versions", ".git", "node_modules", ".dart_tool", "build",
    "dist", "__pycache__", ".gradle", ".idea", ".vscode", ".pub-cache",
}
RECENT_MAX_DEPTH = 5
RECENT_MAX_SCAN = 3000
RECENT_LIMIT = 10
VALID_PIN_KINDS = {"file", "dir", "kanban", "todo", "gantt"}


def _pin_url(kind: str, rel: str) -> str:
    if kind in ("file", "dir"):
        return "/browse/" + quote(rel, safe="/")
    if kind == "gantt":
        return "/gantt?rel=" + quote(rel, safe="")
    if kind == "kanban":
        if "::" in rel:
            grp, name = rel.split("::", 1)
            return f"/kanban?board={quote(name, safe='')}&group={quote(grp, safe='')}"
        return f"/kanban?board={quote(rel, safe='')}"
    if kind == "todo":
        if "::" in rel:
            grp, name = rel.split("::", 1)
            return f"/todo?list={quote(name, safe='')}&group={quote(grp, safe='')}"
        return f"/todo?list={quote(rel, safe='')}"
    return "/"


def _pin_exists(kind: str, rel: str) -> bool:
    if kind in ("file", "dir", "gantt"):
        try:
            p = safe_path(rel)
            return p.is_dir() if kind == "dir" else p.is_file()
        except Exception:
            return False
    return True


def _default_dir_label(rel: str, fallback: str) -> str:
    parts = [p for p in rel.split("/") if p]
    if len(parts) == 2 and parts[0] == "Groups":
        conn = get_db()
        try:
            row = conn.execute("SELECT name FROM groups WHERE id = ?", (parts[1],)).fetchone()
            if row and row["name"]:
                return row["name"]
        finally:
            conn.close()
    return fallback


def _collect_recent_files(username: str, role: str) -> list[dict]:
    root_resolved = ROOT.resolve()
    roots = get_accessible_paths(username, role)
    found = []
    scanned = 0
    seen = set()

    for base in roots:
        if not base.is_dir():
            continue
        base_depth = len(base.parts)
        for cur, dirs, files in os.walk(base):
            cur_path = Path(cur)
            depth = len(cur_path.parts) - base_depth
            dirs[:] = [d for d in dirs if not d.startswith(".") and d not in SKIP_DIRS]
            if depth >= RECENT_MAX_DEPTH:
                dirs[:] = []
            for fname in files:
                if fname.startswith("."):
                    continue
                scanned += 1
                if scanned > RECENT_MAX_SCAN:
                    break
                fpath = cur_path / fname
                try:
                    rel = str(fpath.relative_to(root_resolved))
                    if rel in seen:
                        continue
                    seen.add(rel)
                    st = fpath.stat()
                    found.append({
                        "name": fname,
                        "rel": rel,
                        "folder": rel.rsplit("/", 1)[0] if "/" in rel else "",
                        "size": st.st_size,
                        "size_fmt": fmt_size(st.st_size),
                        "mtime": st.st_mtime,
                        "url": "/browse/" + quote(rel, safe="/"),
                    })
                except (OSError, ValueError):
                    continue
            if scanned > RECENT_MAX_SCAN:
                break
        if scanned > RECENT_MAX_SCAN:
            break

    found.sort(key=lambda x: x["mtime"], reverse=True)
    return found[:RECENT_LIMIT]


def _collect_kanban_tasks(username: str) -> list[dict]:
    """Hämtar Kanban-kort som är tilldelade användaren eller har kommande/försenad deadline."""
    today = date.today()
    soon_str = (today + timedelta(days=7)).isoformat()
    today_str = today.isoformat()
    items = []

    dirs_to_scan = []
    import re
    safe_user = re.sub(r"[^a-zA-Z0-9_@.+-]", "_", username)
    personal_kb = (ROOT / "Users" / safe_user / "Kanban").resolve()
    if personal_kb.is_dir():
        dirs_to_scan.append((personal_kb, None, "Mina"))

    for g in member_groups(username):
        g_kb = (ROOT / "Groups" / g["id"] / "Kanban").resolve()
        if g_kb.is_dir():
            dirs_to_scan.append((g_kb, g["id"], g["name"]))

    for folder, group_id, group_name in dirs_to_scan:
        try:
            files = sorted(folder.glob("*.json"))
        except OSError:
            continue
        for f in files:
            if f.name.startswith("."):
                continue
            try:
                board = json.loads(f.read_text(encoding="utf-8", errors="replace"))
            except Exception:
                continue
            board_name = f.stem
            cols = board.get("columns") if isinstance(board, dict) else None
            if not isinstance(cols, list):
                continue
            for col in cols:
                if not isinstance(col, dict):
                    continue
                col_title = str(col.get("title") or "")
                # Hoppa över kort i kolumner som ser avslutade ut om inte försenade? Visa ändå om tilldelade och ej "Klart"/"Done".
                is_done_col = col_title.strip().lower() in ("klart", "done", "färdigt", "avklarat")
                if is_done_col:
                    continue
                for card in col.get("cards") or []:
                    if not isinstance(card, dict):
                        continue
                    assignee = (card.get("assignee") or "").strip()
                    due = (card.get("due") or "").strip()
                    is_mine = assignee.lower() == username.lower()
                    is_due_soon = bool(due and due <= soon_str)
                    if not is_mine and not is_due_soon:
                        continue
                    qs = f"?board={quote(board_name, safe='')}" + (f"&group={quote(group_id, safe='')}" if group_id else "")
                    items.append({
                        "source": "kanban",
                        "title": str(card.get("title") or ""),
                        "board": board_name,
                        "group_id": group_id,
                        "group_name": group_name,
                        "column": col_title,
                        "assignee": assignee or None,
                        "due": due or None,
                        "overdue": bool(due and due < today_str),
                        "labels": card.get("labels") if isinstance(card.get("labels"), list) else [],
                        "url": "/kanban" + qs,
                    })

    items.sort(key=lambda x: (0 if x["overdue"] else 1, x["due"] or "9999-99-99", x["title"].lower()))
    return items[:20]


def _collect_gantt_tasks(username: str, role: str) -> list[dict]:
    """Hämtar ej avklarade Gantt-uppgifter tilldelade en resurs kopplad till användaren."""
    root_resolved = ROOT.resolve()
    roots = get_accessible_paths(username, role)
    today_str = date.today().isoformat()
    items = []
    seen = set()

    for base in roots:
        if not base.is_dir():
            continue
        base_depth = len(base.parts)
        for cur, dirs, files in os.walk(base):
            cur_path = Path(cur)
            dirs[:] = [d for d in dirs if not d.startswith(".") and d not in SKIP_DIRS]
            if len(cur_path.parts) - base_depth >= 5:
                dirs[:] = []
            for fname in files:
                if not fname.lower().endswith(".gantt.json"):
                    continue
                fpath = cur_path / fname
                try:
                    rel = str(fpath.relative_to(root_resolved))
                    if rel in seen:
                        continue
                    seen.add(rel)
                    data = json.loads(fpath.read_text(encoding="utf-8", errors="replace"))
                except Exception:
                    continue
                if not isinstance(data, dict):
                    continue
                my_res_ids = {
                    r.get("id")
                    for r in (data.get("resources") or [])
                    if isinstance(r, dict) and str(r.get("user") or "").lower() == username.lower()
                }
                if not my_res_ids:
                    continue
                sched_title = data.get("title") or fname[:-len(".gantt.json")]
                for t in (data.get("tasks") or []):
                    if not isinstance(t, dict) or t.get("summary"):
                        continue
                    if (t.get("percent") or 0) >= 100:
                        continue
                    assigned = {
                        a.get("resourceId")
                        for a in (t.get("assignments") or [])
                        if isinstance(a, dict)
                    }
                    if not (assigned & my_res_ids):
                        continue
                    finish = t.get("finish") or t.get("start") or ""
                    items.append({
                        "source": "gantt",
                        "title": str(t.get("name") or ""),
                        "schedule": sched_title,
                        "rel": rel,
                        "start": t.get("start") or None,
                        "due": finish or None,
                        "percent": t.get("percent") or 0,
                        "overdue": bool(finish and finish < today_str),
                        "url": "/gantt?rel=" + quote(rel, safe=""),
                    })

    items.sort(key=lambda x: (0 if x["overdue"] else 1, x["due"] or "9999-99-99", x["title"].lower()))
    return items[:20]


@bp.route("/home")
@requires_auth
def home_view():
    return render_template("home.html")


@bp.route("/api/pins", methods=["GET"])
@requires_auth
def api_list_pins():
    conn = get_db()
    rows = conn.execute(
        "SELECT id, rel, kind, label, created_at FROM pinned_items WHERE username = ? ORDER BY created_at DESC",
        (request.username,),
    ).fetchall()
    conn.close()
    pins = []
    for r in rows:
        if not _pin_exists(r["kind"], r["rel"]):
            continue
        pins.append({
            "id": r["id"],
            "rel": r["rel"],
            "kind": r["kind"],
            "label": r["label"] or r["rel"].rsplit("/", 1)[-1],
            "created_at": r["created_at"],
            "url": _pin_url(r["kind"], r["rel"]),
        })
    return jsonify({"pins": pins})


@bp.route("/api/pins", methods=["POST"])
@requires_auth
def api_add_pin():
    data = request.get_json(silent=True) or {}
    rel = str(data.get("rel") or "").strip("/")
    kind = str(data.get("kind") or "file").strip().lower()
    label = str(data.get("label") or "").strip()[:200]
    if not rel or kind not in VALID_PIN_KINDS:
        return jsonify({"error": "Ogiltigt objekt att fästa."}), 400
    if kind in ("file", "dir", "gantt"):
        target = safe_path(rel)
        if not target.exists():
            return jsonify({"error": "Objektet hittades inte."}), 404
        if kind == "dir" and not target.is_dir():
            return jsonify({"error": "Objektet är inte en mapp."}), 400
        if kind in ("file", "gantt") and not target.is_file():
            return jsonify({"error": "Objektet är inte en fil."}), 400
        rel = str(target.relative_to(ROOT.resolve()))
        if not label:
            label = _default_dir_label(rel, target.name) if kind == "dir" else target.name

    conn = get_db()
    conn.execute(
        """INSERT INTO pinned_items (username, rel, kind, label, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(username, rel, kind) DO UPDATE SET label = excluded.label, created_at = excluded.created_at""",
        (request.username, rel, kind, label, time.time()),
    )
    conn.commit()
    conn.close()
    return jsonify({"success": True, "rel": rel, "kind": kind, "label": label})


@bp.route("/api/pins", methods=["DELETE"])
@requires_auth
def api_remove_pin():
    data = request.get_json(silent=True) or {}
    rel = str(data.get("rel") or "").strip("/")
    kind = str(data.get("kind") or "").strip().lower()
    pin_id = data.get("id")
    conn = get_db()
    if pin_id is not None:
        conn.execute("DELETE FROM pinned_items WHERE id = ? AND username = ?", (pin_id, request.username))
    elif rel and kind:
        conn.execute("DELETE FROM pinned_items WHERE username = ? AND rel = ? AND kind = ?", (request.username, rel, kind))
    elif rel:
        conn.execute("DELETE FROM pinned_items WHERE username = ? AND rel = ?", (request.username, rel))
    conn.commit()
    conn.close()
    return jsonify({"success": True})


@bp.route("/api/dashboard", methods=["GET"])
@requires_auth
def api_dashboard():
    conn = get_db()
    pin_rows = conn.execute(
        "SELECT id, rel, kind, label, created_at FROM pinned_items WHERE username = ? ORDER BY created_at DESC",
        (request.username,),
    ).fetchall()
    now = time.time()
    active_shares = 0
    if public_shares_enabled():
        row = conn.execute(
            """SELECT COUNT(*) AS cnt FROM share_links
               WHERE created_by = ?
                 AND (expires_at IS NULL OR expires_at > ?)
                 AND (max_views IS NULL OR view_count < max_views)""",
            (request.username, now),
        ).fetchone()
        active_shares = row["cnt"] if row else 0
    conn.close()

    pins = []
    for r in pin_rows:
        if not _pin_exists(r["kind"], r["rel"]):
            continue
        pins.append({
            "id": r["id"],
            "rel": r["rel"],
            "kind": r["kind"],
            "label": r["label"] or r["rel"].rsplit("/", 1)[-1],
            "created_at": r["created_at"],
            "url": _pin_url(r["kind"], r["rel"]),
        })

    return jsonify({
        "username": request.username,
        "pins": pins,
        "recent_files": _collect_recent_files(request.username, request.user_role),
        "assigned_kanban": _collect_kanban_tasks(request.username),
        "assigned_gantt": _collect_gantt_tasks(request.username, request.user_role),
        "active_shares_count": active_shares,
        "public_shares_enabled": public_shares_enabled(),
    })
