"""Papperskorg (.trash/) med mjuk radering, 30 dagars återställning och behörighetsisolering.

Raderade filer och mappar flyttas till ``<scope>/.trash/<id>/<namn>`` där
``<scope>`` är ``Users/<användare>`` eller ``Groups/<grupp-id>`` (eller roten
för admin-filer utanför Users/Groups). Eventuell ``.versions``-historik följer
med så att en återställd fil behåller sina tidigare versioner.
"""
import os
import re
import shutil
import time
import uuid
from pathlib import Path

import search_index
from config import ROOT
from db import get_db
from helpers import _versions_dir, fmt_size, get_dir_size_recursive
from routes.module_store import member_groups

TRASH_RETENTION_DAYS = 30
TRASH_RETENTION_SECONDS = TRASH_RETENTION_DAYS * 86400


def _safe_username(username: str) -> str:
    return re.sub(r"[^a-zA-Z0-9_@.+-]", "_", username)


def _scope_for_rel(rel: str) -> tuple[str, Path]:
    parts = [p for p in rel.strip("/").split("/") if p]
    if len(parts) >= 2 and parts[0] == "Users":
        scope = f"Users/{parts[1]}"
        return scope, (ROOT / "Users" / parts[1] / ".trash").resolve()
    if len(parts) >= 2 and parts[0] == "Groups":
        scope = f"Groups/{parts[1]}"
        return scope, (ROOT / "Groups" / parts[1] / ".trash").resolve()
    return "root", (ROOT / ".trash").resolve()


def _accessible_scopes(username: str, role: str) -> set[str] | None:
    if role == "admin":
        return None  # alla scopes
    scopes = {f"Users/{_safe_username(username)}"}
    for g in member_groups(username):
        scopes.add(f"Groups/{g['id']}")
    return scopes


def _item_size(path: Path) -> int:
    try:
        if path.is_file():
            return path.stat().st_size
        if path.is_dir():
            total, _, _ = get_dir_size_recursive(path)
            return total
    except OSError:
        pass
    return 0


def purge_expired() -> int:
    """Raderar permanent alla papperskorgsobjekt vars lagringstid (30 dagar) löpt ut."""
    now = time.time()
    conn = get_db()
    rows = conn.execute("SELECT id, trash_rel FROM trash_items WHERE expires_at <= ?", (now,)).fetchall()
    removed = 0
    for r in rows:
        tpath = (ROOT / r["trash_rel"]).resolve()
        try:
            tpath.relative_to(ROOT.resolve())
            bucket = tpath.parent
            if bucket.exists():
                shutil.rmtree(bucket, ignore_errors=True)
        except ValueError:
            pass
        conn.execute("DELETE FROM trash_items WHERE id = ?", (r["id"],))
        removed += 1
    if removed:
        conn.commit()
    conn.close()
    return removed


def move_to_trash(path: Path, deleted_by: str) -> dict:
    """Flyttar en fil eller mapp till papperskorgen i stället för att radera den permanent."""
    root_resolved = ROOT.resolve()
    resolved = path.resolve()
    rel = str(resolved.relative_to(root_resolved)).replace("\\", "/")
    is_dir = resolved.is_dir()
    size = _item_size(resolved)
    name = resolved.name

    scope, trash_root = _scope_for_rel(rel)
    trash_id = str(uuid.uuid4())
    bucket = (trash_root / trash_id).resolve()
    bucket.relative_to(root_resolved)
    bucket.mkdir(parents=True, exist_ok=True)

    dest = bucket / name
    shutil.move(str(resolved), str(dest))

    # Flytta eventuell versionshistorik för filer
    if not is_dir:
        vdir = _versions_dir(resolved)
        if vdir.is_dir():
            try:
                shutil.move(str(vdir), str(bucket / ".versions"))
            except OSError:
                pass

    trash_rel = str(dest.relative_to(root_resolved)).replace("\\", "/")
    now = time.time()
    expires_at = now + TRASH_RETENTION_SECONDS

    conn = get_db()
    conn.execute(
        """INSERT INTO trash_items
           (id, owner_scope, original_rel, trash_rel, name, is_dir, size, deleted_by, deleted_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
        (trash_id, scope, rel, trash_rel, name, 1 if is_dir else 0, size, deleted_by, now, expires_at),
    )
    conn.commit()
    conn.close()

    search_index.remove_indexed_path(rel)
    purge_expired()
    return {
        "id": trash_id,
        "original_rel": rel,
        "name": name,
        "is_dir": is_dir,
        "expires_at": expires_at,
    }


def list_trash(username: str, role: str) -> list[dict]:
    purge_expired()
    scopes = _accessible_scopes(username, role)
    conn = get_db()
    rows = conn.execute("SELECT * FROM trash_items ORDER BY deleted_at DESC").fetchall()
    group_names = {r["id"]: r["name"] for r in conn.execute("SELECT id, name FROM groups").fetchall()}
    conn.close()

    now = time.time()
    items = []
    for r in rows:
        if scopes is not None and r["owner_scope"] not in scopes:
            continue
        tpath = (ROOT / r["trash_rel"]).resolve()
        if not tpath.exists():
            continue
        scope = r["owner_scope"]
        if scope.startswith("Groups/"):
            gid = scope.split("/", 1)[1]
            scope_label = f"👥 {group_names.get(gid, gid)}"
        elif scope.startswith("Users/"):
            scope_label = f"👤 {scope.split('/', 1)[1]}"
        else:
            scope_label = "Rot"
        days_left = max(0, int((r["expires_at"] - now + 86399) // 86400))
        items.append({
            "id": r["id"],
            "name": r["name"],
            "original_rel": r["original_rel"],
            "is_dir": bool(r["is_dir"]),
            "size": r["size"],
            "size_fmt": fmt_size(r["size"]),
            "deleted_by": r["deleted_by"],
            "deleted_at": r["deleted_at"],
            "expires_at": r["expires_at"],
            "days_left": days_left,
            "scope": scope,
            "scope_label": scope_label,
        })
    return items


def _unique_restore_path(target: Path) -> Path:
    if not target.exists():
        return target
    stem = target.stem if target.suffix and not target.is_dir() else target.name
    suffix = target.suffix if target.suffix and not target.is_dir() else ""
    i = 1
    while True:
        tag = " (återställd)" if i == 1 else f" (återställd {i})"
        cand = target.parent / f"{stem}{tag}{suffix}"
        if not cand.exists():
            return cand
        i += 1


def restore_item(trash_id: str, username: str, role: str) -> dict:
    if role == "read-only":
        raise PermissionError("Behörighet saknas.")
    scopes = _accessible_scopes(username, role)
    conn = get_db()
    row = conn.execute("SELECT * FROM trash_items WHERE id = ?", (trash_id,)).fetchone()
    if not row:
        conn.close()
        raise FileNotFoundError("Objektet hittades inte i papperskorgen.")
    if scopes is not None and row["owner_scope"] not in scopes:
        conn.close()
        raise PermissionError("Behörighet saknas för detta objekt.")

    root_resolved = ROOT.resolve()
    src = (ROOT / row["trash_rel"]).resolve()
    if not src.exists():
        conn.execute("DELETE FROM trash_items WHERE id = ?", (trash_id,))
        conn.commit()
        conn.close()
        raise FileNotFoundError("Filen saknas på disk.")

    orig_dest = (ROOT / row["original_rel"]).resolve()
    orig_dest.relative_to(root_resolved)
    orig_dest.parent.mkdir(parents=True, exist_ok=True)
    dest = _unique_restore_path(orig_dest)
    shutil.move(str(src), str(dest))

    # Återställ eventuell versionshistorik
    bucket = src.parent
    saved_vdir = bucket / ".versions"
    if saved_vdir.is_dir() and not row["is_dir"]:
        dest_vdir = _versions_dir(dest)
        dest_vdir.parent.mkdir(parents=True, exist_ok=True)
        if not dest_vdir.exists():
            try:
                shutil.move(str(saved_vdir), str(dest_vdir))
            except OSError:
                pass
    shutil.rmtree(bucket, ignore_errors=True)

    conn.execute("DELETE FROM trash_items WHERE id = ?", (trash_id,))
    conn.commit()
    conn.close()

    search_index.reindex_path(dest)
    restored_rel = str(dest.relative_to(root_resolved)).replace("\\", "/")
    return {"success": True, "restored_rel": restored_rel, "name": dest.name}


def permanent_delete(trash_id: str, username: str, role: str) -> None:
    if role == "read-only":
        raise PermissionError("Behörighet saknas.")
    scopes = _accessible_scopes(username, role)
    conn = get_db()
    row = conn.execute("SELECT * FROM trash_items WHERE id = ?", (trash_id,)).fetchone()
    if not row:
        conn.close()
        raise FileNotFoundError("Objektet hittades inte i papperskorgen.")
    if scopes is not None and row["owner_scope"] not in scopes:
        conn.close()
        raise PermissionError("Behörighet saknas för detta objekt.")

    src = (ROOT / row["trash_rel"]).resolve()
    try:
        src.relative_to(ROOT.resolve())
        shutil.rmtree(src.parent, ignore_errors=True)
    except ValueError:
        pass
    conn.execute("DELETE FROM trash_items WHERE id = ?", (trash_id,))
    conn.commit()
    conn.close()


def empty_trash(username: str, role: str) -> int:
    if role == "read-only":
        raise PermissionError("Behörighet saknas.")
    own_scope = f"Users/{_safe_username(username)}"
    conn = get_db()
    if role == "admin":
        rows = conn.execute("SELECT id, trash_rel FROM trash_items").fetchall()
    else:
        rows = conn.execute(
            "SELECT id, trash_rel FROM trash_items WHERE owner_scope = ? OR deleted_by = ?",
            (own_scope, username),
        ).fetchall()
    count = 0
    for r in rows:
        src = (ROOT / r["trash_rel"]).resolve()
        try:
            src.relative_to(ROOT.resolve())
            shutil.rmtree(src.parent, ignore_errors=True)
        except ValueError:
            pass
        conn.execute("DELETE FROM trash_items WHERE id = ?", (r["id"],))
        count += 1
    conn.commit()
    conn.close()
    return count
