"""Publika delningslänkar (/s/<token>) med utgångstid, lösenord och max_views.

Länkarna är skrivskyddade (read-only) som standard, men skaparen kan välja att
tillåta uppladdning i en delad mapp (allow_upload) och/eller redigering av
befintliga textfiler (allow_edit). Alla begärda sökvägar valideras strikt så de
stannar innanför den delade filen/mappen och aldrig exponerar dolda filer/mappar
(.versions, .doc-harbor*) eller databasen.
"""
import hashlib
import hmac
import logging
import os
import posixpath
import re
import secrets
import time
from datetime import datetime
from pathlib import Path
from urllib.parse import quote

from flask import (
    Blueprint, Response, abort, current_app, jsonify, redirect, render_template,
    request, send_file, session, url_for,
)
from pygments import highlight
from pygments.formatters import HtmlFormatter
from pygments.lexers import TextLexer, get_lexer_for_filename

import search_index
from auth import (
    _client_ip, _fails, _fails_lock, _recent, hash_password,
    requires_auth, verify_password,
)
from config import (
    AUDIO_EXTENSIONS, DB_PATH, IMAGE_EXTENSIONS, PDF_EXTENSIONS, ROOT,
    TEXT_EXTENSIONS, VIDEO_EXTENSIONS, public_shares_enabled, public_upload_max_bytes,
)
from db import get_db
from helpers import _markdown_render, _save_version, fmt_size, safe_path

bp = Blueprint("share", __name__)
log = logging.getLogger(__name__)

SHARE_MAX_PW_FAILS = 15
SHARE_MAX_UPLOADS_WINDOW = 60
SHARE_MAX_EDITS_WINDOW = 60
SHARE_MAX_EDIT_BYTES = 10 * 1024 * 1024  # 10 MB text
_EMAIL_RE = re.compile(r"^[^@\s\r\n]+@[^@\s\r\n]+\.[^@\s\r\n]+$")
_BAD_FILENAME_CHARS = set('/\\<>:"|?*\x00')
MEDIA_PASS_TTL = 300  # 5 minuter så bilder, PDF-visare och video-spolning hinner ladda på engångslänk
_PREVIEW_BOT_RE = re.compile(
    r"(TelegramBot|WhatsApp|Slackbot|Discordbot|facebookexternalhit|Facebot|"
    r"Twitterbot|LinkedInBot|SkypeUriPreview|Pinterest|Viber|Line/|Mattermost|"
    r"curl/|Wget/|Google-InspectionTool|bingpreview|Embedly|Quora Link Preview)",
    re.IGNORECASE,
)


def _is_preview_request() -> bool:
    if request.method == "HEAD":
        return True
    purpose = (request.headers.get("Sec-Purpose") or request.headers.get("Purpose") or "").lower()
    if "prefetch" in purpose or "preview" in purpose:
        return True
    ua = request.headers.get("User-Agent") or ""
    return bool(_PREVIEW_BOT_RE.search(ua))


def _media_pass_sig(share_id: int, token: str, exp: int) -> str:
    secret = str(current_app.secret_key or "doc-harbor").encode("utf-8")
    msg = f"share-media:{share_id}:{token}:{exp}".encode("utf-8")
    return hmac.new(secret, msg, hashlib.sha256).hexdigest()[:24]


def _make_media_pass_query(share_id: int, token: str) -> str:
    exp = int(time.time()) + MEDIA_PASS_TTL
    sig = _media_pass_sig(share_id, token, exp)
    return f"?m={sig}&e={exp}"


def _has_valid_media_pass(row) -> bool:
    sig = (request.args.get("m") or "").strip()
    raw_exp = (request.args.get("e") or "").strip()
    if not sig or not raw_exp:
        return False
    try:
        exp = int(raw_exp)
    except ValueError:
        return False
    if exp < int(time.time()) or exp > int(time.time()) + MEDIA_PASS_TTL + 60:
        return False
    expected = _media_pass_sig(row["id"], row["token"], exp)
    return hmac.compare_digest(sig, expected)


def _share_pw_blocked(token: str) -> bool:
    now = time.monotonic()
    with _fails_lock:
        return (
            _recent(("share", token), now) >= SHARE_MAX_PW_FAILS
            or _recent(("share_ip", _client_ip()), now) >= 40
        )


def _record_share_pw_failure(token: str) -> None:
    now = time.monotonic()
    with _fails_lock:
        _fails[("share", token)].append(now)
        _fails[("share_ip", _client_ip())].append(now)


def _share_upload_blocked(token: str) -> bool:
    now = time.monotonic()
    with _fails_lock:
        return (
            _recent(("share_up", token), now) >= SHARE_MAX_UPLOADS_WINDOW
            or _recent(("share_up_ip", _client_ip()), now) >= SHARE_MAX_UPLOADS_WINDOW * 2
        )


def _record_share_upload(token: str) -> None:
    now = time.monotonic()
    with _fails_lock:
        _fails[("share_up", token)].append(now)
        _fails[("share_up_ip", _client_ip())].append(now)


def _share_edit_blocked(token: str) -> bool:
    now = time.monotonic()
    with _fails_lock:
        return (
            _recent(("share_edit", token), now) >= SHARE_MAX_EDITS_WINDOW
            or _recent(("share_edit_ip", _client_ip()), now) >= SHARE_MAX_EDITS_WINDOW * 2
        )


def _record_share_edit(token: str) -> None:
    now = time.monotonic()
    with _fails_lock:
        _fails[("share_edit", token)].append(now)
        _fails[("share_edit_ip", _client_ip())].append(now)


def _is_editable_file(path: Path) -> bool:
    return path.is_file() and (path.suffix.lower() in TEXT_EXTENSIONS or path.suffix == "")


def _is_editable_rel(rel: str, is_dir: bool) -> bool:
    if is_dir:
        return True
    suffix = Path(rel).suffix.lower()
    return suffix in TEXT_EXTENSIONS or suffix == ""


def _public_base_url() -> str:
    return (os.environ.get("PUBLIC_URL") or "").strip().rstrip("/") or request.url_root.rstrip("/")


def _send_share_email(to_email: str, share_info: dict, sender: str) -> None:
    from mailer import send_mail
    kind_word = "mappen" if share_info["is_dir"] else "filen"
    subject = f"{sender} delade {kind_word} '{share_info['name']}' med dig — doc-harbor"
    lines = [
        "Hej!",
        "",
        f"{sender} har delat {kind_word} '{share_info['name']}' med dig via doc-harbor.",
        "",
        f"Öppna delningen: {share_info['url']}",
        "",
    ]
    if share_info.get("label"):
        lines.append(f"Meddelande/etikett: {share_info['label']}")
    if share_info.get("allow_edit"):
        if share_info["is_dir"]:
            lines.append("Du har även behörighet att redigera befintliga filer i den här mappen.")
        else:
            lines.append("Du har även behörighet att redigera den här filen.")
    if share_info.get("allow_upload"):
        lines.append("Du kan även ladda upp egna filer direkt till den här mappen.")
    if share_info.get("expires_at"):
        exp_str = datetime.fromtimestamp(share_info["expires_at"]).strftime("%Y-%m-%d %H:%M")
        lines.append(f"Länken är giltig till: {exp_str}")
    if share_info.get("max_views"):
        mv = share_info["max_views"]
        lines.append("Obs: Detta är en engångslänk (kan bara öppnas 1 gång)." if mv == 1 else f"Max antal visningar: {mv}")
    if share_info.get("has_password"):
        lines.append("Länken är lösenordsskyddad — lösenordet skickas separat.")
    lines.extend(["", "— doc-harbor"])
    send_mail(to_email, subject, "\n".join(lines))


def _serialize_share(row) -> dict:
    now = time.time()
    expires_at = row["expires_at"]
    max_views = row["max_views"]
    view_count = row["view_count"] or 0
    expired = bool(expires_at is not None and expires_at <= now)
    exhausted = bool(max_views is not None and view_count >= max_views)
    base = _public_base_url()
    allow_upload = bool(row["allow_upload"]) if "allow_upload" in row.keys() else False
    allow_edit = bool(row["allow_edit"]) if "allow_edit" in row.keys() else False
    is_dir = bool(row["is_dir"])
    can_edit = _is_editable_rel(row["rel"], is_dir)
    return {
        "id": row["id"],
        "token": row["token"],
        "url": f"{base}/s/{row['token']}",
        "rel": row["rel"],
        "name": row["rel"].rsplit("/", 1)[-1] if row["rel"] else "doc-harbor",
        "is_dir": is_dir,
        "can_edit": can_edit,
        "allow_upload": allow_upload and is_dir,
        "allow_edit": allow_edit and can_edit,
        "created_by": row["created_by"],
        "created_at": row["created_at"],
        "expires_at": expires_at,
        "has_password": bool(row["password_hash"]),
        "max_views": max_views,
        "view_count": view_count,
        "label": row["label"] or "",
        "expired": expired,
        "exhausted": exhausted,
        "active": (not expired) and (not exhausted),
    }


def _check_enabled():
    if not public_shares_enabled():
        abort(404)


# ── Hantering (inloggad) ─────────────────────────────────────────────────────

@bp.route("/shares")
@requires_auth
def shares_page():
    _check_enabled()
    return render_template("shares.html")


@bp.route("/api/shares", methods=["GET"])
@requires_auth
def api_list_shares():
    if not public_shares_enabled():
        return jsonify({"enabled": False, "shares": []})
    rel_filter = (request.args.get("rel") or "").strip("/")
    show_all = request.args.get("all") == "1" and request.user_role == "admin"

    conn = get_db()
    if show_all and rel_filter:
        rows = conn.execute(
            "SELECT * FROM share_links WHERE rel = ? ORDER BY created_at DESC",
            (rel_filter,),
        ).fetchall()
    elif show_all:
        rows = conn.execute(
            "SELECT * FROM share_links ORDER BY created_at DESC"
        ).fetchall()
    elif rel_filter:
        rows = conn.execute(
            "SELECT * FROM share_links WHERE created_by = ? AND rel = ? ORDER BY created_at DESC",
            (request.username, rel_filter),
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT * FROM share_links WHERE created_by = ? ORDER BY created_at DESC",
            (request.username,),
        ).fetchall()
    conn.close()
    return jsonify({"enabled": True, "shares": [_serialize_share(r) for r in rows]})


@bp.route("/api/shares", methods=["POST"])
@requires_auth
def api_create_share():
    if not public_shares_enabled():
        return jsonify({"error": "Publika delningslänkar är avstängda på servern."}), 403
    if request.user_role == "read-only":
        return jsonify({"error": "Behörighet saknas för att skapa delningslänkar."}), 403

    data = request.get_json(silent=True) or {}
    rel = str(data.get("rel") or "").strip("/")
    if not rel:
        return jsonify({"error": "Ange en fil eller mapp att dela."}), 400

    target = safe_path(rel)
    if not target.exists():
        return jsonify({"error": "Filen eller mappen hittades inte."}), 404
    canonical_rel = str(target.relative_to(ROOT.resolve()))

    expires_at = None
    expires_in_hours = data.get("expires_in_hours")
    if expires_in_hours is not None and expires_in_hours != "":
        try:
            hours = float(expires_in_hours)
            if hours <= 0 or hours > 24 * 365 * 5:
                return jsonify({"error": "Ogiltig giltighetstid."}), 400
            expires_at = time.time() + hours * 3600.0
        except (TypeError, ValueError):
            return jsonify({"error": "Ogiltig giltighetstid."}), 400

    max_views = None
    raw_max = data.get("max_views")
    if raw_max is not None and raw_max != "":
        try:
            mv = int(raw_max)
            if mv <= 0 or mv > 1000000:
                return jsonify({"error": "Max antal visningar måste vara ett positivt heltal."}), 400
            max_views = mv
        except (TypeError, ValueError):
            return jsonify({"error": "Ogiltigt max antal visningar."}), 400

    password = str(data.get("password") or "")
    pw_hash = pw_salt = None
    if password:
        if len(password) > 200:
            return jsonify({"error": "Lösenordet är för långt."}), 400
        pw_hash, pw_salt = hash_password(password)

    label = str(data.get("label") or "").strip()[:200]
    allow_upload = bool(data.get("allow_upload")) and target.is_dir()
    allow_edit = bool(data.get("allow_edit")) and (target.is_dir() or _is_editable_file(target))

    recipient_email = str(data.get("recipient_email") or "").strip()
    if recipient_email:
        if len(recipient_email) > 254 or not _EMAIL_RE.match(recipient_email):
            return jsonify({"error": "Ogiltig e-postadress."}), 400

    token = secrets.token_urlsafe(24)
    now = time.time()

    conn = get_db()
    cur = conn.execute(
        """INSERT INTO share_links
           (token, rel, is_dir, created_by, created_at, expires_at, password_hash, password_salt, max_views, view_count, label, allow_upload, allow_edit)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)""",
        (token, canonical_rel, 1 if target.is_dir() else 0, request.username, now,
         expires_at, pw_hash, pw_salt, max_views, label, 1 if allow_upload else 0, 1 if allow_edit else 0),
    )
    share_id = cur.lastrowid
    row = conn.execute("SELECT * FROM share_links WHERE id = ?", (share_id,)).fetchone()
    conn.commit()
    conn.close()

    share_info = _serialize_share(row)
    email_sent = False
    email_error = None
    if recipient_email:
        try:
            _send_share_email(recipient_email, share_info, request.username)
            email_sent = True
        except Exception as e:
            log.warning("Kunde inte skicka delningsmejl till %s: %s", recipient_email, e)
            email_error = "Länken skapades, men mejlet kunde inte skickas via e-postservern."

    return jsonify({
        "success": True,
        "share": share_info,
        "email_sent": email_sent,
        "email_to": recipient_email or None,
        "email_error": email_error,
    }), 201


@bp.route("/api/shares/<int:share_id>", methods=["PATCH"])
@requires_auth
def api_update_share(share_id: int):
    if not public_shares_enabled():
        return jsonify({"error": "Publika delningslänkar är avstängda på servern."}), 403
    if request.user_role == "read-only":
        return jsonify({"error": "Behörighet saknas för att ändra delningslänkar."}), 403

    data = request.get_json(silent=True) or {}
    conn = get_db()
    row = conn.execute("SELECT * FROM share_links WHERE id = ?", (share_id,)).fetchone()
    if not row:
        conn.close()
        return jsonify({"error": "Delningslänken hittades inte."}), 404
    if row["created_by"] != request.username and request.user_role != "admin":
        conn.close()
        return jsonify({"error": "Behörighet saknas."}), 403

    is_dir = bool(row["is_dir"])
    can_edit = _is_editable_rel(row["rel"], is_dir)
    new_upload = bool(row["allow_upload"]) if "allow_upload" in row.keys() else False
    new_edit = bool(row["allow_edit"]) if "allow_edit" in row.keys() else False

    if "allow_upload" in data:
        want_upload = bool(data["allow_upload"])
        if want_upload and not is_dir:
            conn.close()
            return jsonify({"error": "Uppladdning stöds bara för delade mappar."}), 400
        new_upload = want_upload

    if "allow_edit" in data:
        want_edit = bool(data["allow_edit"])
        if want_edit and not can_edit:
            conn.close()
            return jsonify({"error": "Den här filtypen kan inte redigeras i webbläsaren."}), 400
        new_edit = want_edit

    conn.execute(
        "UPDATE share_links SET allow_upload = ?, allow_edit = ? WHERE id = ?",
        (1 if new_upload else 0, 1 if new_edit else 0, share_id),
    )
    updated = conn.execute("SELECT * FROM share_links WHERE id = ?", (share_id,)).fetchone()
    conn.commit()
    conn.close()
    return jsonify({"success": True, "share": _serialize_share(updated)})


@bp.route("/api/shares/<int:share_id>", methods=["DELETE"])
@requires_auth
def api_delete_share(share_id: int):
    conn = get_db()
    row = conn.execute("SELECT id, created_by FROM share_links WHERE id = ?", (share_id,)).fetchone()
    if not row:
        conn.close()
        return jsonify({"error": "Delningslänken hittades inte."}), 404
    if row["created_by"] != request.username and request.user_role != "admin":
        conn.close()
        return jsonify({"error": "Behörighet saknas."}), 403
    conn.execute("DELETE FROM share_links WHERE id = ?", (share_id,))
    conn.commit()
    conn.close()
    return jsonify({"success": True})


# ── Publika endpoints (/s/<token>) ───────────────────────────────────────────

def _get_share_row(token: str):
    _check_enabled()
    conn = get_db()
    row = conn.execute("SELECT * FROM share_links WHERE token = ?", (token,)).fetchone()
    conn.close()
    if not row:
        abort(404)
    return row


def _resolve_shared_target(row, subpath: str = "") -> tuple[Path, Path, str]:
    """Löser målfil/mapp strikt innanför den delade sökvägen utan dolda filer."""
    root_resolved = ROOT.resolve()
    shared_root = (ROOT / row["rel"]).resolve()
    try:
        inside_root = shared_root.relative_to(root_resolved)
    except ValueError:
        abort(404)
    if any(part.startswith(".") for part in inside_root.parts) or shared_root == DB_PATH.resolve():
        abort(404)
    if not shared_root.exists():
        abort(404)

    clean_sub = subpath.strip("/")
    if not clean_sub:
        return shared_root, shared_root, ""

    if not row["is_dir"]:
        abort(404)

    # Ingen path traversal eller dolda segment i undervägen
    parts = [p for p in clean_sub.split("/") if p]
    if any(p in (".", "..") or p.startswith(".") for p in parts):
        abort(403)
    target = (shared_root / "/".join(parts)).resolve()
    try:
        rel_inside = target.relative_to(shared_root)
        target.relative_to(root_resolved)
    except ValueError:
        abort(403)
    if any(p.startswith(".") for p in rel_inside.parts) or target == DB_PATH.resolve():
        abort(403)
    if not target.exists():
        abort(404)
    return shared_root, target, str(rel_inside).replace("\\", "/")


def _is_unlocked(row, allow_media_pass: bool = False) -> bool:
    if not row["password_hash"]:
        return True
    if allow_media_pass and _has_valid_media_pass(row):
        return True
    return session.get(f"share_auth:{row['id']}") == row["password_hash"][:16]


def _check_share_active(row, allow_seen_media: bool = False):
    now = time.time()
    if row["expires_at"] is not None and row["expires_at"] <= now:
        return "expired"
    if row["max_views"] is not None and (row["view_count"] or 0) >= row["max_views"]:
        if allow_seen_media and (session.get(f"share_media:{row['id']}") or _has_valid_media_pass(row)):
            return None
        return "exhausted"
    return None


def _increment_view(share_id: int):
    conn = get_db()
    conn.execute("UPDATE share_links SET view_count = view_count + 1 WHERE id = ?", (share_id,))
    conn.commit()
    conn.close()
    session[f"share_media:{share_id}"] = True


@bp.route("/s/<token>/unlock", methods=["POST"])
def public_unlock(token: str):
    row = _get_share_row(token)
    reason = _check_share_active(row)
    if reason:
        return render_template("share_view.html", state=reason, share=_serialize_share(row)), 410

    next_url = request.form.get("next") or url_for("share.public_view", token=token)
    if not next_url.startswith(f"/s/{token}"):
        next_url = url_for("share.public_view", token=token)

    if _share_pw_blocked(token):
        return render_template(
            "share_view.html",
            state="password",
            share=_serialize_share(row),
            next_url=next_url,
            error="För många misslyckade försök. Vänta en stund och försök igen.",
        ), 429

    pw = request.form.get("password", "")
    if row["password_hash"] and verify_password(pw, row["password_hash"], row["password_salt"]):
        session[f"share_auth:{row['id']}"] = row["password_hash"][:16]
        return redirect(next_url)

    _record_share_pw_failure(token)
    return render_template(
        "share_view.html",
        state="password",
        share=_serialize_share(row),
        next_url=next_url,
        error="Felaktigt lösenord.",
    ), 401


@bp.route("/s/<token>", defaults={"subpath": ""}, methods=["GET", "HEAD"])
@bp.route("/s/<token>/b/<path:subpath>", methods=["GET", "HEAD"])
def public_view(token: str, subpath: str):
    row = _get_share_row(token)
    share_info = _serialize_share(row)

    saved = request.args.get("saved") == "1"
    allow_seen = saved and (bool(session.get(f"share_media:{row['id']}")) or _has_valid_media_pass(row))

    reason = _check_share_active(row, allow_seen_media=allow_seen)
    if reason:
        return render_template("share_view.html", state=reason, share=share_info), 410

    # Förbruka aldrig engångslänkar/max_views på HEAD-anrop eller chattappars länkförhandsvisare.
    if row["max_views"] is not None and _is_preview_request():
        return render_template(
            "share_view.html",
            state="preview",
            share=share_info,
            filename=share_info["name"],
        )

    if not _is_unlocked(row, allow_media_pass=allow_seen):
        return render_template(
            "share_view.html",
            state="password",
            share=share_info,
            next_url=request.path,
            error=None,
        )

    shared_root, target, rel_sub = _resolve_shared_target(row, subpath)
    if not allow_seen:
        _increment_view(row["id"])
        share_info["view_count"] += 1
    pass_qs = _make_media_pass_query(row["id"], token)

    # Brödsmulor inuti en delad mapp
    crumbs = [(shared_root.name, url_for("share.public_view", token=token))]
    if rel_sub:
        parts = rel_sub.split("/")
        for idx, part in enumerate(parts):
            sub_joined = "/".join(parts[: idx + 1])
            crumbs.append((part, url_for("share.public_view", token=token, subpath=sub_joined)))

    if target.is_dir():
        entries = []
        for p in target.iterdir():
            if p.name.startswith("."):
                continue
            try:
                st = p.stat()
                child_sub = posixpath.join(rel_sub, p.name) if rel_sub else p.name
                editable = (not p.is_dir()) and _is_editable_file(p)
                entries.append({
                    "name": p.name,
                    "is_dir": p.is_dir(),
                    "size": st.st_size if p.is_file() else None,
                    "size_fmt": fmt_size(st.st_size) if p.is_file() else "—",
                    "mtime": st.st_mtime,
                    "sub": child_sub,
                    "url": url_for("share.public_view", token=token, subpath=child_sub),
                    "download_url": (url_for("share.public_download", token=token, subpath=child_sub) + pass_qs) if p.is_file() else None,
                    "is_editable": editable,
                    "edit_url": (url_for("share.public_edit", token=token, subpath=child_sub) + pass_qs) if (share_info["allow_edit"] and editable) else None,
                })
            except OSError:
                continue
        entries.sort(key=lambda e: (not e["is_dir"], e["name"].lower()))
        up_url = None
        if rel_sub:
            parent_sub = rel_sub.rsplit("/", 1)[0] if "/" in rel_sub else ""
            up_url = url_for("share.public_view", token=token, subpath=parent_sub) if parent_sub else url_for("share.public_view", token=token)
        upload_url = (
            (url_for("share.public_upload", token=token, subpath=rel_sub) if rel_sub else url_for("share.public_upload", token=token))
            + pass_qs
        )
        return render_template(
            "share_view.html",
            state="dir",
            share=share_info,
            crumbs=crumbs,
            entries=entries,
            up_url=up_url,
            upload_url=upload_url,
            max_upload_mb=public_upload_max_bytes() // (1024 * 1024),
            filename=target.name,
        )

    # Enskild fil
    suffix = target.suffix.lower()
    editable = _is_editable_file(target)
    media_url = (url_for("share.public_media", token=token, subpath=rel_sub) if rel_sub else url_for("share.public_media", token=token)) + pass_qs
    download_url = (url_for("share.public_download", token=token, subpath=rel_sub) if rel_sub else url_for("share.public_download", token=token)) + pass_qs
    edit_url = (
        (url_for("share.public_edit", token=token, subpath=rel_sub) if rel_sub else url_for("share.public_edit", token=token)) + pass_qs
        if (share_info["allow_edit"] and editable)
        else None
    )
    up_url = None
    if row["is_dir"]:
        parent_sub = rel_sub.rsplit("/", 1)[0] if "/" in rel_sub else ""
        up_url = url_for("share.public_view", token=token, subpath=parent_sub) if parent_sub else url_for("share.public_view", token=token)

    common = dict(
        state="file",
        share=share_info,
        crumbs=crumbs if row["is_dir"] else [],
        filename=target.name,
        size_fmt=fmt_size(target.stat().st_size),
        media_url=media_url,
        download_url=download_url,
        edit_url=edit_url,
        is_editable=editable,
        saved=saved,
        up_url=up_url,
        has_mermaid=False,
    )

    if suffix in IMAGE_EXTENSIONS:
        return render_template("share_view.html", content_type="image", **common)
    if suffix in PDF_EXTENSIONS:
        return render_template("share_view.html", content_type="pdf", **common)
    if suffix in VIDEO_EXTENSIONS:
        return render_template("share_view.html", content_type="video", **common)
    if suffix in AUDIO_EXTENSIONS:
        return render_template("share_view.html", content_type="audio", **common)

    if suffix in TEXT_EXTENSIONS or suffix == "":
        text = target.read_text(encoding="utf-8", errors="replace")
        if suffix == ".md":
            img_prefix = f"/s/{quote(token, safe='')}/media/" if row["is_dir"] else None
            rendered = str(_markdown_render(text, base_rel=rel_sub if img_prefix else None, image_url_prefix=img_prefix or "/image/"))
            if img_prefix:
                rendered = re.sub(
                    r'(src="' + re.escape(img_prefix) + r'[^"?]+)(")',
                    rf'\1{pass_qs}\2',
                    rendered,
                )
            common["has_mermaid"] = "language-mermaid" in rendered
            return render_template("share_view.html", content_type="markdown", content=rendered, **common)
        if suffix == ".html":
            raw_url = (url_for("share.public_raw", token=token, subpath=rel_sub) if rel_sub else url_for("share.public_raw", token=token)) + pass_qs
            return render_template("share_view.html", content_type="html", raw_url=raw_url, **common)
        try:
            lexer = get_lexer_for_filename(target.name)
        except Exception:
            lexer = TextLexer()
        formatter = HtmlFormatter(linenos=True, cssclass="source")
        highlighted = highlight(text, lexer, formatter)
        pygments_css = HtmlFormatter(style="friendly").get_style_defs(".source")
        return render_template("share_view.html", content_type="code", content=highlighted, pygments_css=pygments_css, **common)

    return render_template("share_view.html", content_type="binary", **common)


def _serve_public_file(token: str, subpath: str, as_attachment: bool = False):
    row = _get_share_row(token)
    if _check_share_active(row, allow_seen_media=True):
        abort(410)
    if not _is_unlocked(row, allow_media_pass=True):
        abort(403)
    _, target, _ = _resolve_shared_target(row, subpath)
    if not target.is_file():
        abort(404)
    return send_file(target, as_attachment=as_attachment, download_name=target.name, conditional=True)


@bp.route("/s/<token>/media", defaults={"subpath": ""})
@bp.route("/s/<token>/media/<path:subpath>")
def public_media(token: str, subpath: str):
    return _serve_public_file(token, subpath, as_attachment=False)


@bp.route("/s/<token>/download", defaults={"subpath": ""})
@bp.route("/s/<token>/download/<path:subpath>")
def public_download(token: str, subpath: str):
    return _serve_public_file(token, subpath, as_attachment=True)


@bp.route("/s/<token>/raw", defaults={"subpath": ""})
@bp.route("/s/<token>/raw/<path:subpath>")
def public_raw(token: str, subpath: str):
    row = _get_share_row(token)
    if _check_share_active(row, allow_seen_media=True):
        abort(410)
    if not _is_unlocked(row, allow_media_pass=True):
        abort(403)
    _, target, _ = _resolve_shared_target(row, subpath)
    if not target.is_file() or target.suffix.lower() != ".html":
        abort(404)
    content = target.read_text(encoding="utf-8", errors="replace")
    if "<html" not in content.lower():
        content = (
            '<!DOCTYPE html><html><head><meta charset="utf-8">'
            '<style>'
            'body{margin:1rem 1.5rem;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;font-size:1rem;line-height:1.7;color:#1f2328;}'
            'h1{font-size:1.9rem;border-bottom:1px solid #d0d7de;padding-bottom:.4rem;margin:0 0 1rem}'
            'h2{font-size:1.4rem;border-bottom:1px solid #d0d7de;padding-bottom:.3rem;margin:1.75rem 0 .75rem}'
            'h3{font-size:1.15rem;margin:1.5rem 0 .5rem}'
            'p{margin:.75rem 0}a{color:#0969da}img{max-width:100%}'
            'table{border-collapse:collapse;width:100%;margin:1rem 0}'
            'th,td{border:1px solid #d0d7de;padding:.45rem .75rem}th{background:#f6f8fa;font-weight:600}'
            'pre{background:#f6f8fa;border:1px solid #d0d7de;border-radius:6px;padding:1rem;overflow-x:auto}'
            'code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.875em}'
            'blockquote{border-left:4px solid #d0d7de;padding:.25rem 1rem;color:#57606a;margin:1rem 0}'
            '</style></head><body>'
            + content
            + '</body></html>'
        )
    return Response(content, mimetype="text/html")


@bp.route("/s/<token>/edit", defaults={"subpath": ""}, methods=["GET", "POST"])
@bp.route("/s/<token>/edit/<path:subpath>", methods=["GET", "POST"])
def public_edit(token: str, subpath: str):
    row = _get_share_row(token)
    share_info = _serialize_share(row)

    wants_json = (
        request.headers.get("X-Requested-With") == "fetch"
        or "application/json" in (request.headers.get("Accept") or "")
        or request.is_json
    )

    reason = _check_share_active(row, allow_seen_media=True)
    if reason:
        if request.method == "POST" or wants_json:
            return jsonify({"error": "Delningslänken är inte längre giltig."}), 410
        return render_template("share_view.html", state=reason, share=share_info), 410

    if not _is_unlocked(row, allow_media_pass=True):
        if request.method == "POST" or wants_json:
            return jsonify({"error": "Lösenord krävs."}), 403
        return render_template(
            "share_view.html",
            state="password",
            share=share_info,
            next_url=request.path,
            error=None,
        )

    if not share_info["allow_edit"]:
        if request.method == "POST" or wants_json:
            return jsonify({"error": "Redigering är inte tillåten för den här delningen."}), 403
        abort(403)

    shared_root, target, rel_sub = _resolve_shared_target(row, subpath)
    if not target.is_file():
        if request.method == "POST" or wants_json:
            return jsonify({"error": "Filen hittades inte."}), 404
        abort(404)
    if not _is_editable_file(target):
        if request.method == "POST" or wants_json:
            return jsonify({"error": "Den här filtypen kan inte redigeras i webbläsaren."}), 400
        abort(400)

    pass_qs = _make_media_pass_query(row["id"], token)

    if request.method == "POST":
        if _share_edit_blocked(token):
            if wants_json:
                return jsonify({"error": "För många sparningar. Vänta en stund och försök igen."}), 429
            return "För många sparningar. Vänta en stund och försök igen.", 429

        if request.is_json:
            data = request.get_json(silent=True) or {}
            content = data.get("content")
        else:
            content = request.form.get("content")

        if content is None or not isinstance(content, str):
            if wants_json:
                return jsonify({"error": "Innehåll saknas."}), 400
            return "Innehåll saknas.", 400

        max_edit_bytes = min(public_upload_max_bytes(), SHARE_MAX_EDIT_BYTES)
        encoded = content.encode("utf-8")
        if len(encoded) > max_edit_bytes:
            msg = f"Filen är för stor (max {max_edit_bytes // (1024 * 1024)} MB)."
            if wants_json:
                return jsonify({"error": msg}), 413
            return msg, 413

        _save_version(target)
        target.write_text(content, encoding="utf-8")
        search_index.index_file(target)
        _record_share_edit(token)

        if wants_json:
            return jsonify({
                "success": True,
                "size": len(encoded),
                "size_fmt": fmt_size(len(encoded)),
            })

        view_url = url_for("share.public_view", token=token, subpath=rel_sub) if rel_sub else url_for("share.public_view", token=token)
        return redirect(f"{view_url}{pass_qs}&saved=1")

    # GET — visa redigeringsvy
    text = target.read_text(encoding="utf-8", errors="replace")
    crumbs = [(shared_root.name, url_for("share.public_view", token=token))]
    if rel_sub:
        parts = rel_sub.split("/")
        for idx, part in enumerate(parts):
            sub_joined = "/".join(parts[: idx + 1])
            crumbs.append((part, url_for("share.public_view", token=token, subpath=sub_joined)))

    view_url = url_for("share.public_view", token=token, subpath=rel_sub) if rel_sub else url_for("share.public_view", token=token)
    save_url = (url_for("share.public_edit", token=token, subpath=rel_sub) if rel_sub else url_for("share.public_edit", token=token)) + pass_qs
    md_img_prefix = f"/s/{quote(token, safe='')}/media/" if row["is_dir"] else ""
    md_doc_dir = posixpath.dirname(rel_sub) if rel_sub else ""

    return render_template(
        "share_view.html",
        state="edit",
        share=share_info,
        crumbs=crumbs if row["is_dir"] else [],
        filename=target.name,
        file_ext=target.suffix.lower(),
        content=text,
        view_url=view_url,
        save_url=save_url,
        md_img_prefix=md_img_prefix,
        md_doc_dir=md_doc_dir,
        pass_qs=pass_qs,
    )


def _unique_upload_dest(dest_dir: Path, filename: str) -> Path:
    base = dest_dir / filename
    if not base.exists():
        return base
    stem = base.stem if base.suffix else base.name
    suffix = base.suffix
    i = 1
    while True:
        cand = dest_dir / f"{stem} ({i}){suffix}"
        if not cand.exists():
            return cand
        i += 1


@bp.route("/s/<token>/upload", defaults={"subpath": ""}, methods=["POST"])
@bp.route("/s/<token>/upload/<path:subpath>", methods=["POST"])
def public_upload(token: str, subpath: str):
    row = _get_share_row(token)
    if _check_share_active(row, allow_seen_media=True):
        return jsonify({"error": "Delningslänken är inte längre giltig."}), 410
    if not _is_unlocked(row, allow_media_pass=True):
        return jsonify({"error": "Lösenord krävs."}), 403
    if not row["is_dir"] or not (bool(row["allow_upload"]) if "allow_upload" in row.keys() else False):
        return jsonify({"error": "Uppladdning är inte tillåten för den här delningen."}), 403
    if _share_upload_blocked(token):
        return jsonify({"error": "För många uppladdningar. Vänta en stund och försök igen."}), 429

    shared_root, dest_dir, rel_sub = _resolve_shared_target(row, subpath)
    if not dest_dir.is_dir():
        return jsonify({"error": "Målmappen hittades inte."}), 404

    files = request.files.getlist("files") or ([request.files["file"]] if "file" in request.files else [])
    if not files:
        return jsonify({"error": "Inga filer mottogs."}), 400

    max_bytes = public_upload_max_bytes()
    uploaded = []
    errors = []
    root_resolved = ROOT.resolve()

    for f in files:
        if not f or not f.filename:
            continue
        raw_name = os.path.basename(f.filename).strip()
        if not raw_name or raw_name.startswith(".") or any(c in _BAD_FILENAME_CHARS for c in raw_name) or len(raw_name) > 200:
            errors.append(f"Ogiltigt filnamn: '{f.filename}'")
            continue

        dest = _unique_upload_dest(dest_dir, raw_name).resolve()
        try:
            dest.relative_to(shared_root)
            dest.relative_to(root_resolved)
        except ValueError:
            errors.append(f"Ogiltig målsökväg för '{raw_name}'")
            continue

        # Skriv strömmande med strikt storleksgräns (laddar inte stora filer i RAM)
        written = 0
        too_big = False
        try:
            with open(dest, "wb") as out:
                while True:
                    chunk = f.stream.read(65536)
                    if not chunk:
                        break
                    written += len(chunk)
                    if written > max_bytes:
                        too_big = True
                        break
                    out.write(chunk)
            if too_big:
                dest.unlink(missing_ok=True)
                errors.append(f"'{raw_name}' är för stor (max {max_bytes // (1024 * 1024)} MB).")
                continue
        except OSError as e:
            dest.unlink(missing_ok=True)
            errors.append(f"Kunde inte spara '{raw_name}': {e}")
            continue

        search_index.index_file(dest)
        child_sub = posixpath.join(rel_sub, dest.name) if rel_sub else dest.name
        pass_qs_item = _make_media_pass_query(row["id"], token)
        allow_edit = bool(row["allow_edit"]) if "allow_edit" in row.keys() else False
        uploaded.append({
            "name": dest.name,
            "size": written,
            "size_fmt": fmt_size(written),
            "url": url_for("share.public_view", token=token, subpath=child_sub),
            "download_url": url_for("share.public_download", token=token, subpath=child_sub) + pass_qs_item,
            "edit_url": (url_for("share.public_edit", token=token, subpath=child_sub) + pass_qs_item) if (allow_edit and _is_editable_file(dest)) else None,
        })

    _record_share_upload(token)

    wants_json = (
        request.headers.get("X-Requested-With") == "fetch"
        or "application/json" in (request.headers.get("Accept") or "")
    )
    if not wants_json:
        target_url = url_for("share.public_view", token=token, subpath=rel_sub) if rel_sub else url_for("share.public_view", token=token)
        return redirect(target_url)

    if errors and not uploaded:
        return jsonify({"success": False, "error": "; ".join(errors), "errors": errors}), 400
    return jsonify({"success": True, "uploaded": uploaded, "errors": errors})
