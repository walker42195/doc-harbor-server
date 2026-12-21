"""Papperskorg: webbvy (/trash) och REST-API (/api/trash)."""
from flask import Blueprint, jsonify, render_template, request

import trash
from auth import requires_auth

bp = Blueprint("trash", __name__)


@bp.route("/trash")
@requires_auth
def trash_page():
    return render_template("trash.html")


@bp.route("/api/trash", methods=["GET"])
@requires_auth
def api_list_trash():
    return jsonify({"items": trash.list_trash(request.username, request.user_role)})


@bp.route("/api/trash/<trash_id>/restore", methods=["POST"])
@requires_auth
def api_restore_trash(trash_id: str):
    try:
        res = trash.restore_item(trash_id, request.username, request.user_role)
        return jsonify(res)
    except PermissionError as e:
        return jsonify({"error": str(e)}), 403
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@bp.route("/api/trash/<trash_id>", methods=["DELETE"])
@requires_auth
def api_delete_trash_item(trash_id: str):
    try:
        trash.permanent_delete(trash_id, request.username, request.user_role)
        return jsonify({"success": True})
    except PermissionError as e:
        return jsonify({"error": str(e)}), 403
    except FileNotFoundError as e:
        return jsonify({"error": str(e)}), 404


@bp.route("/api/trash/empty", methods=["POST"])
@requires_auth
def api_empty_trash():
    try:
        removed = trash.empty_trash(request.username, request.user_role)
        return jsonify({"success": True, "removed": removed})
    except PermissionError as e:
        return jsonify({"error": str(e)}), 403
