"""Fulltextsökning med SQLite FTS5 (och fallback till vanlig SQL-sökning).

Indexerar:
- Filnamn och mappnamn för alla synliga filer (även binära, bilder, PDF m.m.)
- Textinnehåll för text/Markdown/kod-filer (upp till MAX_INDEX_BYTES)
- Strukturerad text ur Kanban-tavlor (*.json under Kanban/) och tidsscheman (*.gantt.json)
- Att-göra-listor (*.txt under Todos/)

Indexet hålls uppdaterat inkrementellt vid sparning/uppladdning/flytt/radering
och initieras automatiskt i en bakgrundstråd vid uppstart om tabellen är tom.
"""
import json
import logging
import os
import re
import sqlite3
import threading
from pathlib import Path
from urllib.parse import quote

from config import ROOT, TEXT_EXTENSIONS
from db import get_db
from helpers import get_accessible_paths

log = logging.getLogger(__name__)

MAX_INDEX_BYTES = 256 * 1024
SKIP_DIRS = {
    ".versions", ".trash", ".git", "node_modules", ".dart_tool", "build",
    "dist", "__pycache__", ".gradle", ".idea", ".vscode", ".pub-cache",
}
_index_lock = threading.Lock()
_bg_started = False


def _detect_kind(rel: str) -> str:
    low = rel.lower()
    if low.endswith(".gantt.json"):
        return "gantt"
    parts = [p for p in rel.split("/") if p]
    if len(parts) >= 3:
        if parts[0] == "Users" and len(parts) == 4:
            if parts[2] == "Kanban" and low.endswith(".json"):
                return "kanban"
            if parts[2] == "Todos" and low.endswith(".txt"):
                return "todo"
        if parts[0] == "Groups" and len(parts) == 4:
            if parts[2] == "Kanban" and low.endswith(".json"):
                return "kanban"
            if parts[2] == "Todos" and low.endswith(".txt"):
                return "todo"
    return "file"


def _extract_content(path: Path, kind: str) -> str:
    try:
        size = path.stat().st_size
    except OSError:
        return ""
    if size <= 0 or size > MAX_INDEX_BYTES * 2:
        if kind == "file":
            return ""
    suffix = path.suffix.lower()
    if kind == "file" and suffix not in TEXT_EXTENSIONS and suffix != "":
        return ""
    try:
        raw = path.read_bytes()[:MAX_INDEX_BYTES].decode("utf-8", errors="replace")
    except OSError:
        return ""

    if kind == "kanban":
        try:
            data = json.loads(raw)
            bits = [str(data.get("title") or "")]
            for col in data.get("columns") or []:
                if not isinstance(col, dict):
                    continue
                bits.append(str(col.get("title") or ""))
                for card in col.get("cards") or []:
                    if not isinstance(card, dict):
                        continue
                    bits.append(str(card.get("title") or ""))
                    bits.append(str(card.get("description") or ""))
                    if card.get("assignee"):
                        bits.append(str(card["assignee"]))
                    for lb in card.get("labels") or []:
                        if isinstance(lb, dict) and lb.get("name"):
                            bits.append(str(lb["name"]))
            return "\n".join(b for b in bits if b)
        except Exception:
            return raw

    if kind == "gantt":
        try:
            data = json.loads(raw)
            bits = [str(data.get("title") or "")]
            for r in data.get("resources") or []:
                if isinstance(r, dict):
                    bits.append(str(r.get("name") or ""))
                    bits.append(str(r.get("user") or ""))
            for t in data.get("tasks") or []:
                if isinstance(t, dict):
                    bits.append(str(t.get("name") or ""))
                    bits.append(str(t.get("notes") or ""))
            return "\n".join(b for b in bits if b)
        except Exception:
            return raw

    return raw


def _should_skip_rel(rel: str) -> bool:
    parts = [p for p in rel.split("/") if p]
    return any(p.startswith(".") or p in SKIP_DIRS for p in parts)


def _upsert_row(conn, rel: str, name: str, folder: str, kind: str, content: str, mtime: float) -> None:
    conn.execute("DELETE FROM search_docs WHERE rel = ?", (rel,))
    conn.execute(
        "INSERT INTO search_docs (rel, name, folder, kind, content, mtime) VALUES (?, ?, ?, ?, ?, ?)",
        (rel, name, folder, kind, content, mtime),
    )


def index_file(path: Path) -> None:
    """Indexerar eller uppdaterar en enskild fil (tyst vid I/O-fel)."""
    try:
        root_resolved = ROOT.resolve()
        resolved = path.resolve()
        rel = str(resolved.relative_to(root_resolved)).replace("\\", "/")
    except (ValueError, OSError):
        return
    if _should_skip_rel(rel) or not resolved.is_file():
        return
    kind = _detect_kind(rel)
    content = _extract_content(resolved, kind)
    folder = rel.rsplit("/", 1)[0] if "/" in rel else ""
    try:
        mtime = resolved.stat().st_mtime
    except OSError:
        return
    with _index_lock:
        try:
            conn = get_db()
            _upsert_row(conn, rel, resolved.name, folder, kind, content, mtime)
            conn.commit()
            conn.close()
        except Exception as e:
            log.debug("search index_file misslyckades för %s: %s", rel, e)


def remove_indexed_path(rel: str) -> None:
    """Tar bort en fil eller hela mapp-prefixet ur sökindexet."""
    clean = rel.strip("/")
    if not clean:
        return
    with _index_lock:
        try:
            conn = get_db()
            conn.execute("DELETE FROM search_docs WHERE rel = ? OR rel LIKE ?", (clean, clean + "/%"))
            conn.commit()
            conn.close()
        except Exception as e:
            log.debug("search remove_indexed_path misslyckades för %s: %s", clean, e)


def reindex_path(path: Path) -> int:
    """Indexerar om en fil eller hel mapp rekursivt. Returnerar antal indexerade filer."""
    root_resolved = ROOT.resolve()
    resolved = path.resolve()
    if resolved.is_file():
        index_file(resolved)
        return 1
    if not resolved.is_dir():
        return 0
    try:
        prefix = str(resolved.relative_to(root_resolved)).replace("\\", "/")
    except ValueError:
        return 0

    rows = []
    for cur, dirs, files in os.walk(resolved):
        dirs[:] = [d for d in dirs if not d.startswith(".") and d not in SKIP_DIRS]
        cur_p = Path(cur)
        for fname in files:
            if fname.startswith("."):
                continue
            fp = cur_p / fname
            try:
                rel = str(fp.relative_to(root_resolved)).replace("\\", "/")
                if _should_skip_rel(rel):
                    continue
                kind = _detect_kind(rel)
                content = _extract_content(fp, kind)
                folder = rel.rsplit("/", 1)[0] if "/" in rel else ""
                mtime = fp.stat().st_mtime
                rows.append((rel, fname, folder, kind, content, mtime))
            except (OSError, ValueError):
                continue

    with _index_lock:
        conn = get_db()
        if prefix in ("", "."):
            conn.execute("DELETE FROM search_docs")
        else:
            conn.execute("DELETE FROM search_docs WHERE rel = ? OR rel LIKE ?", (prefix, prefix + "/%"))
        conn.executemany(
            "INSERT INTO search_docs (rel, name, folder, kind, content, mtime) VALUES (?, ?, ?, ?, ?, ?)",
            rows,
        )
        conn.commit()
        conn.close()
    return len(rows)


def start_background_index_if_empty() -> None:
    global _bg_started
    if _bg_started:
        return
    _bg_started = True

    def _worker():
        try:
            conn = get_db()
            cnt = conn.execute("SELECT COUNT(*) FROM search_docs").fetchone()[0]
            conn.close()
            if cnt == 0:
                n = reindex_path(ROOT)
                log.info("Sökindex initierat med %d filer.", n)
        except Exception as e:
            log.warning("Bakgrundsindexering misslyckades: %s", e)

    threading.Thread(target=_worker, name="search-indexer", daemon=True).start()


def _build_fts_query(raw: str) -> str:
    tokens = re.findall(r"[^\s\"'()*:]+", raw.strip())
    if not tokens:
        return ""
    return " ".join(f'"{t.replace(chr(34), "")}"*' for t in tokens[:10])


def _make_snippet(content: str, query: str) -> str:
    if not content:
        return ""
    terms = [t.lower() for t in re.findall(r"[^\s\"'()*:]+", query) if len(t) >= 2]
    low = content.lower()
    pos = -1
    for t in terms:
        i = low.find(t)
        if i != -1 and (pos == -1 or i < pos):
            pos = i
    if pos == -1:
        snippet = content[:140]
    else:
        start = max(0, pos - 45)
        end = min(len(content), pos + 115)
        snippet = ("…" if start > 0 else "") + content[start:end] + ("…" if end < len(content) else "")
    return re.sub(r"\s+", " ", snippet).strip()


def _result_url(rel: str, kind: str) -> str:
    parts = [p for p in rel.split("/") if p]
    if kind == "gantt":
        return "/gantt?rel=" + quote(rel, safe="")
    if kind == "kanban" and len(parts) == 4:
        board = Path(parts[3]).stem
        if parts[0] == "Groups":
            return f"/kanban?board={quote(board, safe='')}&group={quote(parts[1], safe='')}"
        return f"/kanban?board={quote(board, safe='')}"
    if kind == "todo" and len(parts) == 4:
        lst = Path(parts[3]).stem
        if parts[0] == "Groups":
            return f"/todo?list={quote(lst, safe='')}&group={quote(parts[1], safe='')}"
        return f"/todo?list={quote(lst, safe='')}"
    return "/browse/" + quote(rel, safe="/")


def search(query: str, username: str, role: str, limit: int = 30, kind_filter: str = "") -> list[dict]:
    q = (query or "").strip()
    if not q:
        return []

    root_resolved = ROOT.resolve()
    accessible = get_accessible_paths(username, role)
    acc_prefixes = []
    allow_all = role == "admin"
    if not allow_all:
        for p in accessible:
            try:
                rel_p = str(p.resolve().relative_to(root_resolved)).replace("\\", "/")
                acc_prefixes.append(rel_p.rstrip("/"))
            except ValueError:
                continue

    def _allowed(rel: str) -> bool:
        if allow_all:
            return True
        return any(rel == pref or rel.startswith(pref + "/") for pref in acc_prefixes)

    fts_q = _build_fts_query(q)
    conn = get_db()
    rows = []
    try:
        if fts_q:
            rows = conn.execute(
                """SELECT rel, name, folder, kind, content, mtime
                   FROM search_docs
                   WHERE search_docs MATCH ?
                   ORDER BY bm25(search_docs, 5.0, 2.0, 1.0)
                   LIMIT ?""",
                (fts_q, max(limit * 5, 100)),
            ).fetchall()
    except sqlite3.OperationalError:
        like = f"%{q}%"
        rows = conn.execute(
            """SELECT rel, name, folder, kind, content, mtime
               FROM search_docs
               WHERE name LIKE ? OR folder LIKE ? OR content LIKE ?
               ORDER BY mtime DESC
               LIMIT ?""",
            (like, like, like, max(limit * 5, 100)),
        ).fetchall()
    finally:
        conn.close()

    # Slå upp gruppnamn för snyggare mapptext
    group_names = {}
    try:
        conn = get_db()
        for r in conn.execute("SELECT id, name FROM groups").fetchall():
            group_names[r["id"]] = r["name"]
        conn.close()
    except Exception:
        pass

    results = []
    for r in rows:
        rel = r["rel"]
        if kind_filter and r["kind"] != kind_filter:
            continue
        if not _allowed(rel):
            continue
        if not (root_resolved / rel).is_file():
            continue
        folder = r["folder"]
        parts = folder.split("/") if folder else []
        if len(parts) >= 2 and parts[0] == "Groups" and parts[1] in group_names:
            parts[1] = group_names[parts[1]]
            folder_display = "/".join(parts)
        else:
            folder_display = folder

        results.append({
            "rel": rel,
            "name": r["name"],
            "folder": folder_display,
            "kind": r["kind"],
            "snippet": _make_snippet(r["content"] or "", q),
            "url": _result_url(rel, r["kind"]),
            "mtime": r["mtime"],
        })
        if len(results) >= limit:
            break

    return results
