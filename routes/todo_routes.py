from flask import Blueprint, render_template, request, jsonify, Response
from auth import requires_auth

from routes.module_store import (
    VERSION_HEADER, file_version, item_path, list_names, locked, module_dir, move_item,
    personal_dir, requested_group, safe_name, shared_listing, version_conflict, write_item,
)

bp = Blueprint("todo", __name__)

FOLDER = "Todos"
EXT = ".txt"


def _ensure_default_list(todo_dir):
    """Exempellista som en ny användare får (bara första gången)."""
    (todo_dir / f"todo{EXT}").write_text(
        "[ ] Välkommen till doc-harbor Todo!\n"
        "[ ] Skapa en ny uppgift genom att skriva nedan.\n"
        "[x] Detta är en avklarad uppgift.",
        encoding="utf-8",
    )


def _read_only():
    return jsonify({"error": "Forbidden: Read-only access"}), 403


@bp.route("/todo")
@requires_auth
def todo_view():
    personal_dir(FOLDER, _ensure_default_list)
    return render_template("todo.html", username=request.username)


@bp.route("/api/todo", methods=["GET"])
@requires_auth
def api_list_todos():
    personal = personal_dir(FOLDER, _ensure_default_list)
    return jsonify({
        "lists": list_names(personal, EXT),
        "shared": shared_listing(FOLDER, EXT, "lists"),
    })


@bp.route("/api/todo/<name>", methods=["GET"])
@requires_auth
def api_get_todo(name):
    d = module_dir(FOLDER, requested_group())
    path = item_path(d, name, EXT)
    if not path.is_file():
        return jsonify({"error": "Todo list not found"}), 404
    resp = Response(path.read_text(encoding="utf-8", errors="replace"), mimetype="text/plain")
    resp.headers[VERSION_HEADER] = file_version(path)
    return resp


@bp.route("/api/todo/<name>", methods=["POST"])
@requires_auth
def api_save_todo(name):
    if request.user_role == "read-only":
        return _read_only()
    group = requested_group()
    d = module_dir(FOLDER, group)
    path = item_path(d, name, EXT)
    if request.is_json:
        content = (request.get_json(silent=True) or {}).get("content", "")
    else:
        content = request.get_data().decode("utf-8")
    with locked(d):
        current = version_conflict(path)
        if current is not None:
            return jsonify({
                "error": "conflict",
                "version": current,
                "content": path.read_text(encoding="utf-8", errors="replace") if path.is_file() else None,
            }), 409
        version = write_item(path, content, keep_history=bool(group))
    resp = jsonify({"success": True, "version": version})
    resp.headers[VERSION_HEADER] = version
    return resp


@bp.route("/api/todo/create", methods=["POST"])
@requires_auth
def api_create_todo():
    if request.user_role == "read-only":
        return _read_only()
    data = request.get_json(silent=True) if request.is_json else None
    name = ((data or {}).get("name") or request.form.get("name") or "").strip()
    if not name:
        return jsonify({"error": "Name required"}), 400
    group = requested_group(data)
    d = module_dir(FOLDER, group)
    path = item_path(d, name, EXT)
    with locked(d):
        if path.is_file():
            return jsonify({"error": "Todo list already exists"}), 400
        write_item(path, "", keep_history=False)
    return jsonify({"success": True, "name": safe_name(name), "group": group})


@bp.route("/api/todo/<name>", methods=["DELETE"])
@requires_auth
def api_delete_todo(name):
    if request.user_role == "read-only":
        return _read_only()
    d = module_dir(FOLDER, requested_group())
    path = item_path(d, name, EXT)
    if path.is_file():
        path.unlink()
    return jsonify({"success": True})


@bp.route("/api/todo/<name>/rename", methods=["POST"])
@requires_auth
def api_rename_todo(name):
    if request.user_role == "read-only":
        return _read_only()
    d = module_dir(FOLDER, requested_group())
    old_path = item_path(d, name, EXT)
    if not old_path.is_file():
        return jsonify({"error": "Todo list not found"}), 404
    data = request.get_json(silent=True) or {}
    new_name = (data.get("new_name") or "").strip()
    if not new_name:
        return jsonify({"error": "New name required"}), 400
    new_path = item_path(d, new_name, EXT)
    with locked(d):
        if new_path.is_file() and new_path != old_path:
            return jsonify({"error": "Target list already exists"}), 400
        if new_path != old_path:
            move_item(old_path, new_path)
    return jsonify({"success": True, "name": safe_name(new_name)})


@bp.route("/api/todo/<name>/move", methods=["POST"])
@requires_auth
def api_move_todo(name):
    """Flyttar en lista mellan den personliga mappen och en grupp (``to_group: null`` = personlig)."""
    if request.user_role == "read-only":
        return _read_only()
    src_dir = module_dir(FOLDER, requested_group())
    src = item_path(src_dir, name, EXT)
    if not src.is_file():
        return jsonify({"error": "Todo list not found"}), 404
    data = request.get_json(silent=True) or {}
    to_group = (data.get("to_group") or "").strip() or None
    dst_dir = module_dir(FOLDER, to_group)
    dst = item_path(dst_dir, name, EXT)
    if dst == src:
        return jsonify({"success": True, "name": safe_name(name), "group": to_group})
    if dst.exists():
        return jsonify({"error": "Det finns redan en lista med samma namn där"}), 400
    move_item(src, dst)
    return jsonify({"success": True, "name": safe_name(name), "group": to_group})
