"""E-postnotiser när någon tilldelas en uppgift i ett tidsschema.

Sparningen lägger notiserna i en kö i minnet och återvänder direkt; en
bakgrundstråd skickar dem. Flera tilldelningar till samma person inom
``BATCH_SECONDS`` (autosparningen sparar ofta) samlas i ett mejl. Startas
servern om innan kön har skickats går de notiserna förlorade.
"""
import logging
import threading
import time

BATCH_SECONDS = 120
_lock = threading.Lock()
_queue: dict[str, dict] = {}   # användarnamn → {email, first, items: [...]}
_thread = None
log = logging.getLogger(__name__)


def enqueue(username: str, email: str, item: dict) -> None:
    """item: {actor, task, schedule, start, finish, link}"""
    global _thread
    with _lock:
        entry = _queue.setdefault(username, {"email": email, "first": time.time(), "items": []})
        entry["email"] = email
        key = (item.get("link"), item.get("task_id"))
        if not any((x.get("link"), x.get("task_id")) == key for x in entry["items"]):
            entry["items"].append(item)
        if _thread is None or not _thread.is_alive():
            _thread = threading.Thread(target=_worker, name="gantt-notify", daemon=True)
            _thread.start()


def pending() -> dict:
    with _lock:
        return {u: {"email": e["email"], "items": list(e["items"])} for u, e in _queue.items()}


def _worker():
    while True:
        time.sleep(10)
        flush()
        with _lock:
            if not _queue:
                return


def flush(force: bool = False) -> int:
    """Skickar de samlade mejl som har väntat klart (alla om ``force``). Returnerar antalet."""
    now = time.time()
    with _lock:
        due = [u for u, e in _queue.items() if force or now - e["first"] >= BATCH_SECONDS]
        batches = [(u, _queue.pop(u)) for u in due]
    sent = 0
    for username, entry in batches:
        try:
            _send(entry["email"], entry["items"])
            sent += 1
        except Exception as e:  # SMTP nere: logga, men låt inte tråden dö
            log.warning("Kunde inte skicka tilldelningsnotis till %s: %s", username, e)
    return sent


def _send(email: str, items: list[dict]) -> None:
    from mailer import send_mail
    if len(items) == 1:
        it = items[0]
        if it.get("kind") == "kanban":
            subject = f"Du har tilldelats kortet '{it['task']}' — doc-harbor"
        else:
            subject = f"Du har tilldelats '{it['task']}' — doc-harbor"
    else:
        subject = f"Du har tilldelats {len(items)} uppgifter — doc-harbor"
    lines = ["Hej!", ""]
    for it in items:
        if it.get("kind") == "kanban":
            due_part = f" (förfaller {it['due']})" if it.get("due") else ""
            lines.append(f"{it['actor']} har tilldelat dig Kanban-kortet '{it['task']}' i tavlan '{it['schedule']}'{due_part}.")
            lines.append(f"Öppna tavlan: {it['link']}")
        else:
            when = it["start"] if it["start"] == it["finish"] else f"{it['start']}–{it['finish']}"
            lines.append(f"{it['actor']} har tilldelat dig '{it['task']}' i '{it['schedule']}', {when}.")
            lines.append(f"Öppna schemat: {it['link']}")
        lines.append("")
    lines.append("Du kan stänga av de här mejlen under 📅 Tidsscheman i doc-harbor.")
    send_mail(email, subject, "\n".join(lines))
