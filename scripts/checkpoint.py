"""Validate ChessMate and create a verified, timestamped recovery snapshot.

Run from any directory with the project virtual environment's Python:
  ./backend/.venv/Scripts/python.exe ./scripts/checkpoint.py

The sibling ChessMate-Recovery directory is outside the source tree. Backups
are never pruned or overwritten by this script.
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
from datetime import datetime
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
BACKUP_ROOT = ROOT.parent / "ChessMate-Recovery"
SOURCE_DIRS = ("backend/app", "electron", "scripts", "src")
SOURCE_FILES = (
    "package.json", "package-lock.json", "index.html", "vite.config.js",
    "postcss.config.js", "tailwind.config.js", "README.md", "HANDOVER.md",
    "CHANGELOG.md", "NEXT_STEPS.md", "CODEX_START_HERE.md", ".gitignore",
    "backend/requirements.txt", "backend/.env.example",
)
EXCLUDED_DIRS = {"__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".vite", "node_modules", ".venv", "dist", "build", "models", "ollama", "Stockfish", "ChessMate-backups", ".git"}
EXCLUDED_SUFFIXES = {".pyc", ".pyo", ".tmp", ".log", ".sqlite3-wal", ".sqlite3-shm"}


def log(message: str) -> None:
    print(message, flush=True)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def safe_relative(path: Path) -> Path:
    resolved = path.resolve()
    if not resolved.is_relative_to(ROOT):
        raise RuntimeError(f"Refusing to snapshot a path outside the project: {path}")
    return resolved.relative_to(ROOT)


def database_path() -> Path:
    configured = os.environ.get("CHESSMATE_DB_PATH", "").strip()
    if not configured:
        env_file = ROOT / "backend" / ".env"
        if env_file.is_file():
            for line in env_file.read_text(encoding="utf-8", errors="replace").splitlines():
                key, separator, value = line.partition("=")
                if separator and key.strip() == "CHESSMATE_DB_PATH":
                    configured = value.strip().strip("\"'")
                    break
    candidate = Path(configured) if configured else Path("backend/data/chessmate.sqlite3")
    if not candidate.is_absolute():
        candidate = ROOT / candidate
    return candidate.resolve()


def run_validation() -> list[tuple[str, str, str]]:
    results: list[tuple[str, str, str]] = []

    def add(name: str, command: list[str] | str, cwd: Path = ROOT) -> None:
        try:
            proc = subprocess.run(
                command, cwd=cwd, capture_output=True, text=True, timeout=180, check=False,
                shell=isinstance(command, str),
                executable=os.environ.get("COMSPEC", "cmd.exe") if isinstance(command, str) and os.name == "nt" else None,
            )
            detail = (proc.stdout + "\n" + proc.stderr).strip()
            results.append((name, "PASS" if proc.returncode == 0 else "FAIL", detail[-1200:]))
        except (OSError, subprocess.TimeoutExpired) as exc:
            results.append((name, "FAIL", type(exc).__name__))

    python = Path(sys.executable)
    for relative in ("backend/app",):
        files = sorted((ROOT / relative).rglob("*.py"))
        code = "import ast,sys; from pathlib import Path; [ast.parse(p.read_text(encoding='utf-8'), filename=str(p)) for p in map(Path, sys.argv[1:])]; print('Python AST OK')"
        add("Python syntax", [str(python), "-c", code, *map(str, files)])

    node = shutil.which("node.exe") or shutil.which("node")
    if not node:
        known = Path(r"C:\Tools\nodejs\node-v24.24.0-win-x64\node.exe")
        node = str(known) if known.is_file() else None
    if node:
        for relative in ("electron/main.cjs", "electron/preload.cjs", "scripts/dev.cjs"):
            add(f"Node syntax {relative}", [node, "--check", str(ROOT / relative)])
    else:
        results.append(("Node syntax", "NOT TESTED", "Node executable not found; PATH was not changed."))

    npm = shutil.which("npm.cmd")
    if not npm:
        known_npm = Path(r"C:\Tools\nodejs\node-v24.24.0-win-x64\npm.cmd")
        npm = str(known_npm) if known_npm.is_file() else None
    if npm:
        if os.name == "nt" and npm.lower().endswith((".cmd", ".bat")):
            add("Frontend build", f'call "{npm}" run build')
        else:
            add("Frontend build", [npm, "run", "build"])
    else:
        results.append(("Frontend build", "NOT TESTED", "npm.cmd not found; PATH was not changed."))
    return results


def git_state() -> str:
    if not (ROOT / ".git").exists():
        return "Git is not initialized; all project files are untracked."
    try:
        proc = subprocess.run(["git", "status", "--short", "--branch"], cwd=ROOT, capture_output=True, text=True, timeout=15, check=False)
        if proc.returncode:
            return "Git status failed: " + (proc.stderr.strip() or f"exit {proc.returncode}")
        return proc.stdout.strip() or "Git working tree clean."
    except OSError as exc:
        return f"Git status unavailable ({type(exc).__name__})."


def copy_project_files(destination: Path) -> list[str]:
    copied: list[str] = []
    for relative_dir in SOURCE_DIRS:
        source_dir = ROOT / relative_dir
        if not source_dir.is_dir():
            continue
        for source in sorted(source_dir.rglob("*")):
            if not source.is_file():
                continue
            relative = safe_relative(source)
            if any(part in EXCLUDED_DIRS for part in relative.parts) or source.suffix.lower() in EXCLUDED_SUFFIXES:
                continue
            if source.name.lower() == ".env" or source.name.lower().endswith(".sqlite3"):
                continue
            target = destination / "source" / relative
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(source, target)
            copied.append((Path("source") / relative).as_posix())
    for relative in SOURCE_FILES:
        source = ROOT / relative
        if not source.is_file():
            continue
        if source.name.lower() == ".env" or source.suffix.lower() in EXCLUDED_SUFFIXES:
            continue
        target = destination / "source" / relative
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, target)
        copied.append((Path("source") / relative).as_posix())
    return copied


def backup_database(destination: Path) -> tuple[str, str]:
    source_path = database_path()
    if not source_path.is_file():
        raise FileNotFoundError("Configured SQLite database does not exist.")
    target_path = destination / "database" / source_path.name
    target_path.parent.mkdir(parents=True, exist_ok=True)
    source_uri = f"file:{source_path.as_posix()}?mode=ro"
    with sqlite3.connect(source_uri, uri=True, timeout=30) as source, sqlite3.connect(target_path, timeout=30) as target:
        source.backup(target)
        integrity = target.execute("PRAGMA integrity_check").fetchone()[0]
        if integrity != "ok":
            raise RuntimeError("SQLite backup integrity check failed.")
    return target_path.relative_to(destination).as_posix(), str(integrity)


def append_checkpoint(results: list[tuple[str, str, str]], git: str, backup_label: str) -> None:
    path = ROOT / "HANDOVER.md"
    timestamp = datetime.now().astimezone().isoformat(timespec="seconds")
    lines = ["", f"## Automated checkpoint — {timestamp}", "", "Validation run by `scripts/checkpoint.py`:", ""]
    lines.extend(f"- **{name}: {status}.** {detail.replace(chr(10), ' ').replace(chr(13), ' ')[:500]}" for name, status, detail in results)
    lines.extend([f"- **Git:** {git}", f"- **Backup:** `{backup_label}` created and verified; the live database was snapshotted through SQLite's backup API.", "- Electron UI and real provider delivery are not tested by this checkpoint."])
    with path.open("a", encoding="utf-8", newline="\n") as handle:
        handle.write("\n".join(lines) + "\n")


def create_backup(results: list[tuple[str, str, str]], git: str) -> Path:
    BACKUP_ROOT.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().astimezone().strftime("%Y%m%d-%H%M%S")
    destination = BACKUP_ROOT / f"ChessMate-{stamp}"
    suffix = 1
    while destination.exists():
        destination = BACKUP_ROOT / f"ChessMate-{stamp}-{suffix:02d}"
        suffix += 1
    destination.mkdir()
    files = copy_project_files(destination)
    database_relative, integrity = backup_database(destination)
    append_checkpoint(results, git, str(destination))
    # Include the final handover checkpoint in the snapshot and manifest.
    handover = ROOT / "HANDOVER.md"
    target_handover = destination / "source" / "HANDOVER.md"
    target_handover.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(handover, target_handover)
    if "source/HANDOVER.md" not in files:
        files.append("source/HANDOVER.md")
    all_paths = sorted(set(files + [database_relative]))
    manifest = {
        "created_at": datetime.now().astimezone().isoformat(timespec="seconds"),
        "project": str(ROOT),
        "database_integrity": integrity,
        "git_status": git,
        "validation": [{"name": name, "status": status, "detail": detail[-1200:]} for name, status, detail in results],
        "excluded": [".env and all secret files", "node_modules", "backend/.venv", "dist/build output", "caches and temporary files", "downloaded models and Stockfish binaries"],
        "files": {relative: sha256(destination / relative) for relative in all_paths},
    }
    manifest_path = destination / "manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    # Verify every copied file against its digest, then reopen the copied DB read-only.
    for relative, expected in manifest["files"].items():
        actual_path = destination / relative
        if not actual_path.is_file() or sha256(actual_path) != expected:
            raise RuntimeError(f"Backup verification failed for {relative}.")
    copy_db = destination / database_relative
    with sqlite3.connect(f"file:{copy_db.as_posix()}?mode=ro", uri=True) as check:
        if check.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise RuntimeError("Copied SQLite database did not pass integrity_check.")
    return destination


def main() -> int:
    if not ROOT.is_dir():
        log("ERROR: Project root missing.")
        return 2
    results = run_validation()
    git = git_state()
    try:
        backup = create_backup(results, git)
        backup_status = "PASS"
    except Exception as exc:
        backup = None
        backup_status = "FAIL"
        log(f"Backup failed: {type(exc).__name__}: {exc}")
        handover = ROOT / "HANDOVER.md"
        if handover.is_file():
            timestamp = datetime.now().astimezone().isoformat(timespec="seconds")
            with handover.open("a", encoding="utf-8", newline="\n") as handle:
                handle.write(f"\n## Automated checkpoint — {timestamp}\n\n- **Backup: FAIL.** {type(exc).__name__}: {exc}\n- Validation and Git results are printed by `scripts/checkpoint.py`.\n")
    for name, status, detail in results:
        log(f"{status}: {name}" + (f" — {detail[-300:].replace(chr(10), ' ')}" if detail else ""))
    log(f"Git: {git}")
    log(f"Backup: {backup_status}" + (f" — {backup}" if backup else ""))
    return 0 if backup_status == "PASS" else 1


if __name__ == "__main__":
    raise SystemExit(main())
