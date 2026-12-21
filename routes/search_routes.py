"""Sök-API (/api/search och admin-omindexering /api/search/reindex)."""
from flask import Blueprint, jsonify, request

import search_index
from auth import requires_auth
from config import ROOT

bp = Blueprint("search", __name__)


@bp.route("/api/search", methods=["GET"])
@requires_auth
def api_search():
    q = (request.args.get("q") or "").strip()
    kind = (request.args.get("kind") or "").strip().lower()
    if kind not in ("", "file", "kanban", "todo", "gantt"):
        kind = ""
    try:
        limit = max(1, min(int(request.args.get("limit", "25")), 100))
    except ValueError:
        limit = 25

    if not q:
        return jsonify({"query": "", "results": []})

    results = search_index.search(q, request.username, request.user_role, limit=limit, kind_filter=kind)
    return jsonify({"query": q, "results": results})


@bp.route("/api/search/reindex", methods=["POST"])
@requires_auth
def api_reindex():
    if request.user_role != "admin":
        return jsonify({"error": "Endast admin kan starta full omindexering."}), 403
    count = search_index.reindex_path(ROOT)
    return jsonify({"success": True, "indexed": count})
