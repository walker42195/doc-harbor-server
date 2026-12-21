"""Gemensam lagring för modulerna Kanban och Att-göra.

En tavla eller lista ligger antingen i användarens egen mapp
(``Users/<användare>/<mapp>/``) eller i en grupps mapp
(``Groups/<grupp-id>/<mapp>/``). Gruppen väljs med ``?group=<id>``; utan den
gäller den personliga mappen, så att äldre klienter fungerar som förut.

Konfliktkontroll: GET skickar filens version i headern ``X-Doc-Version``.
En klient som skickar ``X-If-Version`` vid sparning får 409 om filen har
ändrats sedan dess. Klienter utan headern skriver över som tidigare.
"""
import fcntl
import hashlib
import os
import re
import shutil
import time
from contextlib import contextmanager
from pathlib import Path

from flask import abort, request

from config import ROOT
from db import get_db
from helpers import _save_version, _versions_dir

VERSION_HEADER = "X-Doc-Version"
IF_VERSION_HEADER = "X-If-Version"
# Delade tavlor sparas ofta (varje drag); spara högst en historikversion per intervall.
VERSION_INTERVAL = 300

_NAME_RE = re.compile(r"[^a-zA-Z0-9_@.+-]")
_GROUP_ID_RE = re.compile(r"^[A-Za-z0-9-]{1,64}$")


def safe_name(name: str) -> str:
    return _NAME_RE.sub("_", name or "")


def _safe_username(username: str) -> str:
    return _NAME_RE.sub("_", username)


def member_groups(username: str) -> list[dict]:
    """Grupper som användaren är medlem i, sorterade på namn."""
    conn = get_db()
    rows = conn.execute(
        "SELECT g.id, g.name FROM groups g JOIN group_members gm ON g.id = gm.group_id "
        "WHERE gm.username = ? ORDER BY g.name COLLATE NOCASE",
        (username,),
    ).fetchall()
    conn.close()
    return [{"id": r["id"], "name": r["name"]} for r in rows]


def _check_group_access(group_id: str) -> None:
    if not _GROUP_ID_RE.match(group_id):
        abort(400)
    conn = get_db()
    if request.user_role == "admin":
        row = conn.execute("SELECT 1 FROM groups WHERE id = ?", (group_id,)).fetchone()
        conn.close()
        if not row:
            abort(404)
        return
    row = conn.execute(
        "SELECT 1 FROM group_members WHERE group_id = ? AND username = ?",
        (group_id, request.username),
    ).fetchone()
    conn.close()
    if not row:
        abort(403)


def requested_group(body: dict | None = None) -> str | None:
    """Grupp-id från ``?group=`` eller, för POST med JSON, fältet ``group``."""
    gid = request.args.get("group") or ((body or {}).get("group") if isinstance(body, dict) else None)
    gid = (gid or "").strip()
    return gid or None


def module_dir(folder: str, group_id: str | None) -> Path:
    """Mappen för en modul, personlig eller i en grupp. Kontrollerar behörigheten."""
    if group_id:
        _check_group_access(group_id)
        base = (ROOT / "Groups" / group_id).resolve()
    else:
        if not request.username:
            abort(400)
        base = (ROOT / "Users" / _safe_username(request.username)).resolve()
    d = (base / folder).resolve()
    if not d.is_relative_to(ROOT.resolve()):
        abort(403)
    d.mkdir(parents=True, exist_ok=True)
    return d


def personal_dir(folder: str, seed) -> Path:
    """Användarens egen mapp för modulen. ``seed(dir)`` körs bara när mappen skapas första gången."""
    existed = (ROOT / "Users" / _safe_username(request.username or "") / folder).is_dir()
    d = module_dir(folder, None)
    if not existed:
        seed(d)
    return d


def item_path(directory: Path, name: str, ext: str) -> Path:
    path = (directory / f"{safe_name(name)}{ext}").resolve()
    if not path.is_relative_to(directory) or path.parent != directory:
        abort(403)
    return path


def list_names(directory: Path, ext: str) -> list[str]:
    if not directory.is_dir():
        return []
    names = [p.name[: -len(ext)] for p in directory.iterdir() if p.is_file() and p.name.endswith(ext) and not p.name.startswith(".")]
    names.sort(key=str.lower)
    return names


def shared_listing(folder: str, ext: str, key: str) -> list[dict]:
    """Alla grupper användaren är med i, med deras tavlor/listor (även tomma grupper)."""
    result = []
    for g in member_groups(request.username):
        d = ROOT / "Groups" / g["id"] / folder
        result.append({"group_id": g["id"], "group_name": g["name"], key: list_names(d, ext)})
    return result


def file_version(path: Path) -> str:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()[:20]
    except FileNotFoundError:
        return ""


@contextmanager
def locked(directory: Path):
    """Lås mappen medan versionskontroll + skrivning sker (alla trådar och processer)."""
    fd = os.open(directory, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)
        os.close(fd)


def version_conflict(path: Path) -> str | None:
    """Returnerar aktuell version om klientens ``X-If-Version`` inte stämmer, annars None."""
    base = request.headers.get(IF_VERSION_HEADER)
    if base is None:
        return None
    current = file_version(path)
    return current if base != current else None


def _maybe_save_version(path: Path) -> None:
    if not path.is_file():
        return
    vdir = _versions_dir(path)
    if vdir.is_dir():
        newest = max((p.stat().st_mtime for p in vdir.iterdir()), default=0)
        if time.time() - newest < VERSION_INTERVAL:
            return
    _save_version(path)


def write_item(path: Path, content: str, keep_history: bool) -> str:
    """Skriver atomärt och returnerar den nya versionen. Anropas inom ``locked()``."""
    if keep_history:
        _maybe_save_version(path)
    tmp = path.with_name(f".{path.name}.tmp")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, path)
    import search_index
    search_index.index_file(path)
    return file_version(path)


def move_item(src: Path, dst: Path) -> None:
    """Flyttar filen och dess versionshistorik."""
    root_resolved = ROOT.resolve()
    try:
        old_rel = str(src.resolve().relative_to(root_resolved)).replace("\\", "/")
    except ValueError:
        old_rel = ""
    shutil.move(str(src), str(dst))
    vsrc, vdst = _versions_dir(src), _versions_dir(dst)
    if vsrc.is_dir() and not vdst.exists():
        vdst.parent.mkdir(parents=True, exist_ok=True)
        shutil.move(str(vsrc), str(vdst))
    import search_index
    if old_rel:
        search_index.remove_indexed_path(old_rel)
    search_index.index_file(dst)
