import os
from pathlib import Path

APP_VERSION = "2.8.0"

ROOT = Path(os.environ.get("PROJECTS_ROOT", "/projects")).resolve()
DB_PATH = Path(os.environ.get("DB_PATH", "/projects/.doc-harbor.db")).resolve()

TEXT_EXTENSIONS = {
    ".md", ".txt", ".ts", ".js", ".mjs", ".json", ".dart", ".py",
    ".sh", ".bash", ".zsh", ".yaml", ".yml", ".html", ".css",
    ".kt", ".kts", ".java", ".gradle", ".toml", ".ini", ".cfg",
    ".xml", ".env", ".gitignore", ".lock", ".sql", ".swift",
    ".rs", ".go", ".rb", ".php", ".c", ".cpp", ".h", ".tsx", ".jsx",
}
IMAGE_EXTENSIONS = {".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico"}
PDF_EXTENSIONS = {".pdf"}
VIDEO_EXTENSIONS = {".mp4", ".webm", ".mov", ".m4v", ".ogv"}
AUDIO_EXTENSIONS = {".mp3", ".wav", ".ogg", ".m4a", ".flac", ".opus"}

PASTE_IMAGE_MAX_BYTES = 20 * 1024 * 1024

MAX_VERSIONS = 20


def registration_enabled() -> bool:
    """Självregistrering via e-post (/register). Av som standard."""
    return os.environ.get("REGISTRATION_ENABLED", "false").strip().lower() in ("1", "true", "yes", "on")


def public_shares_enabled() -> bool:
    """Publika delningslänkar (/s/<token>). På som standard."""
    return os.environ.get("PUBLIC_SHARES_ENABLED", "true").strip().lower() in ("1", "true", "yes", "on")
