from datetime import date
import json
import os
import re
from urllib.parse import quote
from flask import Blueprint, render_template, request, jsonify
from auth import requires_auth
from db import get_db
import notify

from routes.module_store import (
    VERSION_HEADER, file_version, item_path, list_names, locked, module_dir, move_item,
    personal_dir, requested_group, safe_name, shared_listing, version_conflict, write_item,
)

bp = Blueprint("kanban", __name__)

FOLDER = "Kanban"
EXT = ".json"


def _empty_board(title: str) -> dict:
    return {
        "title": title,
        "columns": [
            {"id": "todo", "title": "Att göra", "cards": []},
            {"id": "in_progress", "title": "Pågår", "cards": []},
            {"id": "done", "title": "Klart", "cards": []},
        ],
    }


def _ensure_default_board(kanban_dir):
    """Exempeltavla som en ny användare får (bara första gången)."""
    default_data = {
        "title": "Projekt",
        "columns": [
            {"id": "todo", "title": "Att göra", "cards": [
                {"id": "card-1", "title": "Välkommen till Kanban!", "description": "Dra och släpp kort mellan kolumner med musen eller fingret."}
            ]},
            {"id": "in_progress", "title": "Pågår", "cards": [
                {"id": "card-2", "title": "Pågående uppgift", "description": "Här samlas det som håller på att bearbetas."}
            ]},
            {"id": "done", "title": "Klart", "cards": [
                {"id": "card-3", "title": "Slutförd uppgift", "description": "Färdiga moment hamnar här."}
            ]},
        ],
    }
    (kanban_dir / f"Projekt{EXT}").write_text(json.dumps(default_data, ensure_ascii=False, indent=2), encoding="utf-8")


_ID_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,100}$")
_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")


def _validate_board(board: dict) -> str | None:
    """Validerar kolumn-/kort-id:n samt nya kortfält (labels, due, assignee, links).

    Returnerar felmeddelande som sträng, eller None om tavlan är giltig.
    """
    cols = board.get("columns", [])
    if not isinstance(cols, list):
        return "Ogiltig kolumnlista"
    for col in cols:
        if not isinstance(col, dict) or not _ID_RE.match(str(col.get("id", ""))):
            return "Ogiltigt id på en kolumn"
        cards = col.get("cards", [])
        if not isinstance(cards, list):
            return "Ogiltig kortlista"
        for card in cards:
            if not isinstance(card, dict) or not _ID_RE.match(str(card.get("id", ""))):
                return "Ogiltigt id på ett kort"
            due = card.get("due")
            if due is not None and due != "":
                if not isinstance(due, str) or not _DATE_RE.match(due):
                    return "Ogiltigt förfallodatum (använd ÅÅÅÅ-MM-DD)"
                try:
                    date.fromisoformat(due)
                except ValueError:
                    return "Ogiltigt förfallodatum"
            assignee = card.get("assignee")
            if assignee is not None and (not isinstance(assignee, str) or len(assignee) > 200):
                return "Ogiltig tilldelad användare"
            labels = card.get("labels")
            if labels is not None:
                if not isinstance(labels, list) or len(labels) > 10:
                    return "Högst 10 etiketter per kort"
                for lb in labels:
                    if not isinstance(lb, dict):
                        return "Ogiltig etikett"
                    lname = lb.get("name", "")
                    lcolor = lb.get("color", "#0969da")
                    if not isinstance(lname, str) or not lname.strip() or len(lname) > 40:
                        return "Etikettnamn måste vara 1–40 tecken"
                    if not isinstance(lcolor, str) or not _COLOR_RE.match(lcolor):
                        return "Etikettfärg måste vara #rrggbb"
            links = card.get("links")
            if links is not None:
                if not isinstance(links, list) or len(links) > 10:
                    return "Högst 10 fillänkar per kort"
                for lk in links:
                    if not isinstance(lk, dict):
                        return "Ogiltig fillänk"
                    lrel = lk.get("rel", "")
                    llabel = lk.get("label", "")
                    if not isinstance(lrel, str) or not lrel.strip() or len(lrel) > 500 or ".." in lrel:
                        return "Ogiltig sökväg i fillänk"
                    if llabel is not None and (not isinstance(llabel, str) or len(llabel) > 120):
                        return "Ogiltig etikett i fillänk"
    return None


def _card_assignees(board: dict) -> dict[str, tuple[str, str, str]]:
    """Returnerar {card_id: (assignee, title, due)} för alla kort med tilldelad användare."""
    out = {}
    if not isinstance(board, dict):
        return out
    for col in board.get("columns") or []:
        if not isinstance(col, dict):
            continue
        for card in col.get("cards") or []:
            if not isinstance(card, dict):
                continue
            cid = str(card.get("id") or "")
            who = str(card.get("assignee") or "").strip()
            if cid and who:
                out[cid] = (who, str(card.get("title") or ""), str(card.get("due") or ""))
    return out


def _notify_kanban_assignments(old_board: dict | None, new_board: dict, board_name: str, group_id: str | None) -> None:
    if not group_id:
        return
    old_map = _card_assignees(old_board or {})
    new_map = _card_assignees(new_board)
    added = []
    for cid, (who, title, due) in new_map.items():
        if who.lower() == (request.username or "").lower():
            continue
        prev = old_map.get(cid)
        if prev and prev[0].lower() == who.lower():
            continue
        added.append((cid, who, title, due))
    if not added:
        return

    base = (os.environ.get("PUBLIC_URL") or "").strip().rstrip("/") or request.url_root.rstrip("/")
    link = f"{base}/kanban?board={quote(board_name, safe='')}&group={quote(group_id, safe='')}"
    conn = get_db()
    rows = conn.execute(
        "SELECT u.username, u.email, u.notify_email FROM users u "
        "JOIN group_members gm ON gm.username = u.username "
        "WHERE gm.group_id = ?",
        (group_id,),
    ).fetchall()
    conn.close()
    by_user = {r["username"].lower(): r for r in rows}

    for cid, who, title, due in added:
        u = by_user.get(who.lower())
        if not u or not u["email"] or not u["notify_email"]:
            continue
        notify.enqueue(u["username"], u["email"], {
            "kind": "kanban",
            "task_id": cid,
            "actor": request.username,
            "task": title or "(namnlöst kort)",
            "schedule": board_name,
            "due": due,
            "link": link,
        })


def _read_board(path, fallback_title):
    try:
        return json.loads(path.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        return {"title": fallback_title, "columns": []}


def _read_only():
    return jsonify({"error": "Forbidden: Read-only access"}), 403


@bp.route("/kanban")
@requires_auth
def kanban_view():
    personal_dir(FOLDER, _ensure_default_board)
    return render_template("kanban.html", username=request.username)


@bp.route("/api/kanban", methods=["GET"])
@requires_auth
def api_list_kanban():
    personal = personal_dir(FOLDER, _ensure_default_board)
    return jsonify({
        "boards": list_names(personal, EXT),
        "shared": shared_listing(FOLDER, EXT, "boards"),
    })


@bp.route("/api/kanban/<name>", methods=["GET"])
@requires_auth
def api_get_kanban(name):
    d = module_dir(FOLDER, requested_group())
    path = item_path(d, name, EXT)
    if not path.is_file():
        return jsonify({"error": "Kanban board not found"}), 404
    resp = jsonify(_read_board(path, safe_name(name)))
    resp.headers[VERSION_HEADER] = file_version(path)
    return resp


@bp.route("/api/kanban/<name>", methods=["POST"])
@requires_auth
def api_save_kanban(name):
    if request.user_role == "read-only":
        return _read_only()
    group = requested_group()
    d = module_dir(FOLDER, group)
    path = item_path(d, name, EXT)
    data = request.get_json(silent=True)
    if not isinstance(data, dict):
        return jsonify({"error": "Invalid JSON"}), 400
    err = _validate_board(data)
    if err:
        return jsonify({"error": err}), 400
    old_board = None
    with locked(d):
        current = version_conflict(path)
        if current is not None:
            return jsonify({
                "error": "conflict",
                "version": current,
                "data": _read_board(path, safe_name(name)) if path.is_file() else None,
            }), 409
        if group and path.is_file():
            old_board = _read_board(path, safe_name(name))
        version = write_item(path, json.dumps(data, ensure_ascii=False, indent=2), keep_history=bool(group))
    _notify_kanban_assignments(old_board, data, safe_name(name), group)
    resp = jsonify({"success": True, "version": version})
    resp.headers[VERSION_HEADER] = version
    return resp


@bp.route("/api/kanban/create", methods=["POST"])
@requires_auth
def api_create_kanban():
    if request.user_role == "read-only":
        return _read_only()
    data = request.get_json(silent=True) or {}
    name = (data.get("name") or request.form.get("name") or "").strip()
    if not name:
        return jsonify({"error": "Name required"}), 400
    group = requested_group(data)
    d = module_dir(FOLDER, group)
    path = item_path(d, name, EXT)
    with locked(d):
        if path.is_file():
            return jsonify({"error": "Kanban board already exists"}), 400
        write_item(path, json.dumps(_empty_board(safe_name(name)), ensure_ascii=False, indent=2), keep_history=False)
    return jsonify({"success": True, "name": safe_name(name), "group": group})


@bp.route("/api/kanban/<name>/rename", methods=["POST"])
@requires_auth
def api_rename_kanban(name):
    if request.user_role == "read-only":
        return _read_only()
    d = module_dir(FOLDER, requested_group())
    old_path = item_path(d, name, EXT)
    if not old_path.is_file():
        return jsonify({"error": "Board not found"}), 404
    data = request.get_json(silent=True) or {}
    new_name = (data.get("new_name") or "").strip()
    if not new_name:
        return jsonify({"error": "New name required"}), 400
    new_path = item_path(d, new_name, EXT)
    with locked(d):
        if new_path.is_file() and new_path != old_path:
            return jsonify({"error": "Target board already exists"}), 400
        board = _read_board(old_path, safe_name(new_name))
        board["title"] = safe_name(new_name)
        if new_path != old_path:
            move_item(old_path, new_path)
        write_item(new_path, json.dumps(board, ensure_ascii=False, indent=2), keep_history=False)
    return jsonify({"success": True, "name": safe_name(new_name)})


@bp.route("/api/kanban/<name>/move", methods=["POST"])
@requires_auth
def api_move_kanban(name):
    """Flyttar en tavla mellan den personliga mappen och en grupp (``to_group: null`` = personlig)."""
    if request.user_role == "read-only":
        return _read_only()
    src_dir = module_dir(FOLDER, requested_group())
    src = item_path(src_dir, name, EXT)
    if not src.is_file():
        return jsonify({"error": "Board not found"}), 404
    data = request.get_json(silent=True) or {}
    to_group = (data.get("to_group") or "").strip() or None
    dst_dir = module_dir(FOLDER, to_group)
    dst = item_path(dst_dir, name, EXT)
    if dst == src:
        return jsonify({"success": True, "name": safe_name(name), "group": to_group})
    if dst.exists():
        return jsonify({"error": "Det finns redan en tavla med samma namn där"}), 400
    move_item(src, dst)
    return jsonify({"success": True, "name": safe_name(name), "group": to_group})


@bp.route("/api/kanban/<name>", methods=["DELETE"])
@requires_auth
def api_delete_kanban(name):
    if request.user_role == "read-only":
        return _read_only()
    d = module_dir(FOLDER, requested_group())
    path = item_path(d, name, EXT)
    if path.is_file():
        path.unlink()
    return jsonify({"success": True})
