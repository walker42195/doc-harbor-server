import difflib
import os
import posixpath
import re
import logging
import shutil
from urllib.parse import quote, unquote
import markdown
import bleach
from markupsafe import Markup
from pygments import highlight
from pygments.lexers import get_lexer_for_filename, TextLexer
from pygments.formatters import HtmlFormatter
from pathlib import Path
from datetime import datetime
from flask import request, abort, url_for

from config import (
    ROOT, DB_PATH, MAX_VERSIONS, TEXT_EXTENSIONS, IMAGE_EXTENSIONS,
    PDF_EXTENSIONS, VIDEO_EXTENSIONS, AUDIO_EXTENSIONS,
)


# ── Formatting helpers ───────────────────────────────────────────────────────

def fmt_size(n):
    for unit in ["B", "KB", "MB", "GB"]:
        if n < 1024:
            return f"{n:.0f} {unit}"
        n /= 1024
    return f"{n:.1f} TB"


def fmt_time(ts):
    return datetime.fromtimestamp(ts).strftime("%Y-%m-%d %H:%M")


def _filter_input_attr(tag, name, value):
    if name == "type":
        return value == "checkbox"
    if name in ("checked", "disabled"):
        return True
    if name == "class":
        return value == "md-task-cb"
    return False


def sanitize_html(html_content):
    allowed_tags = [
        "h1", "h2", "h3", "h4", "h5", "h6",
        "p", "br", "hr", "pre", "code", "blockquote",
        "ul", "ol", "li", "input",
        "table", "thead", "tbody", "tr", "th", "td",
        "a", "img", "span", "div", "em", "strong", "i", "b", "del", "ins",
    ]
    allowed_attrs = {
        "a": ["href", "title", "target"],
        "img": ["src", "alt", "title", "width", "height"],
        "input": _filter_input_attr,
        "th": ["style", "align"],
        "td": ["style", "align"],
        "code": ["class"],
        "pre": ["class"],
        "div": ["class"],
        "span": ["class"],
        "li": ["class"],
    }
    return bleach.clean(html_content, tags=allowed_tags, attributes=allowed_attrs, strip=True)


_TASK_LI_RE = re.compile(r"<li>(\s*(?:<p>)?)\[([ xX])\]\s+")
_IMG_SRC_RE = re.compile(r'(<img\b[^>]*?\bsrc=")([^"]+)(")', re.IGNORECASE)


def _rewrite_relative_md_images(html: str, base_rel: str, image_url_prefix: str) -> str:
    """Skriver om relativa bildlänkar i renderad Markdown (t.ex. assets/bild.png) till server-URL."""
    base_dir = posixpath.dirname(base_rel.strip("/"))

    def _repl(match):
        prefix, src, suffix = match.group(1), match.group(2), match.group(3)
        raw = src.strip()
        if not raw or raw.startswith(("http://", "https://", "/", "data:", "//", "#")):
            return match.group(0)
        decoded = unquote(raw.split("?", 1)[0].split("#", 1)[0])
        joined = posixpath.normpath(posixpath.join(base_dir, decoded)) if base_dir else posixpath.normpath(decoded)
        if joined.startswith("..") or joined == ".":
            return match.group(0)
        return f'{prefix}{image_url_prefix}{quote(joined, safe="/")}{suffix}'

    return _IMG_SRC_RE.sub(_repl, html)


def _markdown_render(text, base_rel: str | None = None, image_url_prefix: str = "/image/"):
    html = markdown.markdown(text, extensions=["fenced_code", "tables", "toc", "nl2br"])

    def _task_repl(m):
        inner = m.group(1)
        checked = m.group(2).lower() == "x"
        cb = '<input type="checkbox" checked disabled class="md-task-cb"> ' if checked else '<input type="checkbox" disabled class="md-task-cb"> '
        return f'<li class="md-task-item">{inner}{cb}'

    html = _TASK_LI_RE.sub(_task_repl, html)
    if base_rel is not None:
        html = _rewrite_relative_md_images(html, base_rel, image_url_prefix)
    return Markup(sanitize_html(html))


# ── Access control ───────────────────────────────────────────────────────────

def get_accessible_paths(username: str, role: str) -> list[Path]:
    if role == "admin":
        return [ROOT.resolve()]

    paths = []

    try:
        users_dir = (ROOT / "Users").resolve()
        users_dir.mkdir(parents=True, exist_ok=True)
        safe_username = re.sub(r'[^a-zA-Z0-9_@.+-]', '_', username)
        user_dir = (users_dir / safe_username).resolve()
        user_dir.relative_to(users_dir)
        user_dir.mkdir(parents=True, exist_ok=True)
        paths.append(user_dir)
    except (ValueError, OSError) as e:
        logging.error(f"Error getting accessible user_dir for {username}: {e}")

    from db import get_db
    conn = get_db()
    rows = conn.execute(
        "SELECT g.id FROM groups g JOIN group_members gm ON g.id = gm.group_id WHERE gm.username = ?",
        (username,),
    ).fetchall()
    conn.close()

    for row in rows:
        group_dir = (ROOT / "Groups" / row["id"]).resolve()
        if group_dir.is_dir():
            paths.append(group_dir)

    return paths


def safe_path(rel: str) -> Path:
    rel = rel.lstrip("/")
    root_resolved = ROOT.resolve()
    path = (ROOT / rel).resolve()
    try:
        inside = path.relative_to(root_resolved)
    except ValueError:
        abort(403)
    # Databasen (.doc-harbor.db med -wal/-journal), dess säkerhetskopior och
    # backupens tempmapp får aldrig läsas eller skrivas via fil-API:t, inte ens av admin.
    if any(part.startswith(".doc-harbor") for part in inside.parts) or path == DB_PATH.resolve():
        abort(404)

    username = getattr(request, "username", None)
    user_role = getattr(request, "user_role", None)
    if username and user_role and user_role != "admin":
        accessible = get_accessible_paths(username, user_role)
        path_str = str(path)
        if not any(
            path == acc or path_str.startswith(str(acc) + "/")
            for acc in accessible
        ):
            abort(403)

    return path


# ── Navigation helpers ───────────────────────────────────────────────────────

def make_breadcrumbs(rel: str):
    parts = [p for p in rel.split("/") if p]

    username = getattr(request, "username", None)
    user_role = getattr(request, "user_role", None)

    # Strip "Users/<username>" prefix from visual display for non-admin users
    display_offset = 0
    if user_role and user_role != "admin" and username:
        if len(parts) >= 2 and parts[0].lower() == "users":
            p1 = parts[1].lower()
            u = username.lower()
            if p1 == u or p1.startswith(f"{u}@") or p1.startswith(u) or u.startswith(p1):
                display_offset = 2

    crumbs = [("doc-harbor", "/")]
    for i, part in enumerate(parts):
        href = "/browse/" + "/".join(parts[: i + 1])
        if i < display_offset:
            continue
        display_part = part
        if i == 1 and parts[0] == "Groups":
            from db import get_db
            try:
                conn = get_db()
                row = conn.execute("SELECT name FROM groups WHERE id = ?", (part,)).fetchone()
                conn.close()
                if row:
                    display_part = row["name"]
            except Exception:
                pass
        crumbs.append((display_part, href))

    return crumbs


def parent_url(rel: str, **query) -> str:
    if "/" in rel:
        parent = rel.rsplit("/", 1)[0]
        return url_for("file.browse_view", rel=parent, **query)
    if query:
        return url_for("file.browse_view", rel="", **query)
    return url_for("file.index")


def _list_sibling_images(path: Path, sort_by: str = "name", order: str = "asc"):
    if sort_by not in ("name", "size", "mtime"):
        sort_by = "name"
    if order not in ("asc", "desc"):
        order = "asc"

    parent = path.parent
    has_versions_root = (parent / ".versions").is_dir()
    items = []
    try:
        for p in parent.iterdir():
            if p.name.startswith(".") or not p.is_file():
                continue
            if p.suffix.lower() not in IMAGE_EXTENSIONS:
                continue
            try:
                stat = p.stat()
                img_rel = str(p.relative_to(ROOT))
            except (FileNotFoundError, ValueError):
                continue
            items.append({
                "name": p.name,
                "rel": img_rel,
                "size": stat.st_size,
                "mtime": stat.st_mtime,
                "version_count": len(_list_versions(p)) if has_versions_root else 0,
            })
    except OSError:
        pass

    reverse = order == "desc"
    if sort_by == "size":
        items.sort(key=lambda e: e["size"], reverse=reverse)
    elif sort_by == "mtime":
        items.sort(key=lambda e: e["mtime"], reverse=reverse)
    else:
        items.sort(key=lambda e: e["name"].lower(), reverse=reverse)

    query = {}
    if sort_by != "name":
        query["sort"] = sort_by
    if order != "asc":
        query["order"] = order

    result = []
    current_index = 0
    try:
        current_rel = str(path.relative_to(ROOT))
    except ValueError:
        current_rel = ""

    for idx, item in enumerate(items):
        if item["rel"] == current_rel:
            current_index = idx
        result.append({
            "name": item["name"],
            "rel": item["rel"],
            "size": item["size"],
            "size_fmt": fmt_size(item["size"]),
            "url": url_for("file.browse_view", rel=item["rel"], **query),
            "image_url": url_for("file.image_view", rel=item["rel"]),
            "download_url": url_for("file.download_view", rel=item["rel"]),
            "delete_url": url_for("file.delete_view", rel=item["rel"]),
            "history_url": url_for("file.history_view", rel=item["rel"]),
            "version_count": item["version_count"],
        })

    return result, current_index


# ── Version helpers ──────────────────────────────────────────────────────────

def _versions_dir(path: Path) -> Path:
    return path.parent / ".versions" / path.name


def _save_version(path: Path):
    if not path.is_file():
        return
    vdir = _versions_dir(path)
    vdir.mkdir(parents=True, exist_ok=True)
    ts = datetime.now().strftime("%Y-%m-%dT%H-%M-%S")
    shutil.copy2(path, vdir / ts)
    versions = sorted(vdir.iterdir(), key=lambda p: p.name)
    for old in versions[:-MAX_VERSIONS]:
        old.unlink(missing_ok=True)


def _list_versions(path: Path):
    vdir = _versions_dir(path)
    if not vdir.is_dir():
        return []
    result = []
    for vfile in sorted(vdir.iterdir(), key=lambda p: p.name, reverse=True):
        try:
            dt = datetime.strptime(vfile.name, "%Y-%m-%dT%H-%M-%S")
            label = dt.strftime("%Y-%m-%d %H:%M:%S")
        except ValueError:
            label = vfile.name
        result.append({
            "name": vfile.name,
            "label": label,
            "size": vfile.stat().st_size,
            "mtime": vfile.stat().st_mtime
        })
    return result


def build_text_diff(old_text: str, new_text: str) -> dict:
    """Bygger en strukturerad rad-för-rad-diff (context/add/del) med radnummer."""
    old_lines = old_text.splitlines()
    new_lines = new_text.splitlines()
    matcher = difflib.SequenceMatcher(a=old_lines, b=new_lines)
    out = []
    added = 0
    removed = 0
    for group in matcher.get_grouped_opcodes(3):
        first, last = group[0], group[-1]
        out.append({
            "kind": "hunk",
            "old_no": None,
            "new_no": None,
            "text": f"@@ -{first[1] + 1},{last[2] - first[1]} +{first[3] + 1},{last[4] - first[3]} @@",
        })
        for tag, i1, i2, j1, j2 in group:
            if tag == "equal":
                for k in range(i2 - i1):
                    out.append({"kind": "ctx", "old_no": i1 + k + 1, "new_no": j1 + k + 1, "text": old_lines[i1 + k]})
            if tag in ("replace", "delete"):
                for i in range(i1, i2):
                    removed += 1
                    out.append({"kind": "del", "old_no": i + 1, "new_no": None, "text": old_lines[i]})
            if tag in ("replace", "insert"):
                for j in range(j1, j2):
                    added += 1
                    out.append({"kind": "add", "old_no": None, "new_no": j + 1, "text": new_lines[j]})
    return {"added": added, "removed": removed, "lines": out, "identical": added == 0 and removed == 0}


# ── Directory size ───────────────────────────────────────────────────────────

def get_dir_size_recursive(path: Path):
    total_size = 0
    files_count = 0
    dirs_count = 0
    try:
        for entry in os.scandir(path):
            if entry.name.startswith("."):
                continue
            if entry.is_file(follow_symlinks=False):
                total_size += entry.stat().st_size
                files_count += 1
            elif entry.is_dir(follow_symlinks=False):
                sub_size, sub_files, sub_dirs = get_dir_size_recursive(Path(entry.path))
                total_size += sub_size
                files_count += sub_files
                dirs_count += sub_dirs + 1
    except Exception:
        pass
    return total_size, files_count, dirs_count


# ── File rendering helper ────────────────────────────────────────────────────

def render_file(path: Path, rel: str):
    from flask import render_template, send_file, redirect
    # Tidsscheman öppnas i schemavyn (?raw=1 visar JSON-filen som vanligt).
    if path.name.lower().endswith(".gantt.json") and request.args.get("raw") != "1":
        return redirect(url_for("gantt.gantt_view", rel=rel))
    suffix = path.suffix.lower()
    crumbs = make_breadcrumbs(rel)
    sort_by = request.args.get("sort", "name")
    order = request.args.get("order", "asc")
    if sort_by not in ("name", "size", "mtime"):
        sort_by = "name"
    if order not in ("asc", "desc"):
        order = "asc"
    up_query = {}
    if sort_by != "name":
        up_query["sort"] = sort_by
    if order != "asc":
        up_query["order"] = order
    up = parent_url(rel, **up_query)
    version_count = len(_list_versions(path))

    if suffix in IMAGE_EXTENSIONS:
        sibling_images, current_image_index = _list_sibling_images(path, sort_by=sort_by, order=order)
        return render_template(
            "file.html", rel=rel, crumbs=crumbs, up=up,
            content_type="image", is_editable=False, version_count=version_count,
            sibling_images=sibling_images, current_image_index=current_image_index,
            sort_by=sort_by, order=order,
        )

    if suffix in PDF_EXTENSIONS:
        return render_template(
            "file.html", rel=rel, crumbs=crumbs, up=up,
            content_type="pdf", is_editable=False, version_count=version_count,
        )

    if suffix in VIDEO_EXTENSIONS:
        return render_template(
            "file.html", rel=rel, crumbs=crumbs, up=up,
            content_type="video", is_editable=False, version_count=version_count,
        )

    if suffix in AUDIO_EXTENSIONS:
        return render_template(
            "file.html", rel=rel, crumbs=crumbs, up=up,
            content_type="audio", is_editable=False, version_count=version_count,
        )

    if suffix in TEXT_EXTENSIONS or suffix == "":
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except Exception:
            abort(400)

        if suffix == ".md":
            sanitized = str(_markdown_render(text, base_rel=rel))
            return render_template(
                "file.html", rel=rel, crumbs=crumbs, up=up,
                content_type="markdown", content=sanitized, is_editable=True,
                version_count=version_count,
                has_mermaid="language-mermaid" in sanitized,
            )

        if suffix == ".html":
            return render_template(
                "file.html", rel=rel, crumbs=crumbs, up=up,
                content_type="html", is_editable=True,
                version_count=version_count,
            )

        try:
            lexer = get_lexer_for_filename(path.name)
        except Exception:
            lexer = TextLexer()
        formatter = HtmlFormatter(linenos=True, cssclass="source")
        highlighted = text
        try:
            highlighted = highlight(text, lexer, formatter)
        except Exception:
            pass
        pygments_css = HtmlFormatter(style="friendly").get_style_defs(".source")
        return render_template(
            "file.html", rel=rel, crumbs=crumbs, up=up,
            content_type="code", content=highlighted,
            pygments_css=pygments_css, is_editable=True,
            version_count=version_count,
        )

    return send_file(path, as_attachment=True)


def ensure_user_default_structure(username: str):
    """Ensures that a user's home directory Users/<username> exists and contains default Todos and Kanban structures."""
    if not username:
        return
    import json
    safe_username = re.sub(r'[^a-zA-Z0-9_@.+-]', '_', username)
    user_dir = (ROOT / "Users" / safe_username).resolve()
    user_dir.mkdir(parents=True, exist_ok=True)

    # 1. Ensure Todos directory and default list
    # Exemplen skapas bara första gången, så att en användare som flyttat alla sina
    # listor/tavlor till en grupp (eller tagit bort dem) inte får nya exempel.
    todo_dir = user_dir / "Todos"
    if not todo_dir.exists():
        todo_dir.mkdir(parents=True, exist_ok=True)
        default_todo = todo_dir / "todo.txt"
        default_todo.write_text(
            "[ ] Välkommen till doc-harbor Todo!\n"
            "[ ] Skapa en ny uppgift genom att skriva nedan.\n"
            "[x] Detta är en avklarad uppgift.",
            encoding="utf-8"
        )

    # 2. Ensure Kanban directory and default board
    kanban_dir = user_dir / "Kanban"
    if not kanban_dir.exists():
        kanban_dir.mkdir(parents=True, exist_ok=True)
        default_kanban = kanban_dir / "Projekt.json"
        default_data = {
            "title": "Projekt",
            "columns": [
                {
                    "id": "todo",
                    "title": "Att göra",
                    "cards": [
                        {"id": "card-1", "title": "Välkommen till Kanban!", "description": "Dra och släpp kort mellan kolumner med musen eller fingret."}
                    ]
                },
                {
                    "id": "in_progress",
                    "title": "Pågår",
                    "cards": [
                        {"id": "card-2", "title": "Pågående uppgift", "description": "Här samlas det som håller på att bearbetas."}
                    ]
                },
                {
                    "id": "done",
                    "title": "Klart",
                    "cards": [
                        {"id": "card-3", "title": "Slutförd uppgift", "description": "Färdiga moment hamnar här."}
                    ]
                }
            ]
        }
        default_kanban.write_text(json.dumps(default_data, ensure_ascii=False, indent=2), encoding="utf-8")

