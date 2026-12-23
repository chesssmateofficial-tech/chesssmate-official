# Codex Start Here

This file is the entry point for a developer or Codex account with no access to earlier chats. Project files and verified backups are the source of truth.

## Start a new session

1. Open `C:\Users\Omkar\OneDrive\Documents\ChessMate` as the workspace.
2. Read `CODEX_START_HERE.md`, then read `HANDOVER.md`, `NEXT_STEPS.md`, and the latest entries in `CHANGELOG.md`.
3. Inspect the actual project files and run `git status`. Git was initialized locally on 2026-12-23 on branch `main`; it has no commits, no remote, and no staged files. Recheck status before acting.
4. Inspect the newest directory in sibling folder `C:\Users\Omkar\OneDrive\Documents\ChessMate-Recovery`. Read its `manifest.json` and confirm backup hashes/database integrity before relying on it.
5. Continue with the first item in `NEXT_STEPS.md`. Recheck its evidence and current source first; do not repeat completed work from a chat summary.
6. Run `& .\backend\.venv\Scripts\python.exe .\scripts\checkpoint.py` after the changes to validate and create another timestamped recovery point.

## Recovery rules

- Never assume earlier Codex chat history or Recents entries are available.
- Never copy `.env` into Git, a report, or a backup. Recreate local settings from the user's private configuration; never ask for credentials in chat.
- Preserve `backend/data/chessmate.sqlite3`. The checkpoint script snapshots it using SQLite's backup API into `database/`.
- Never overwrite current work with a backup just because that backup exists. Compare timestamps, inspect the manifest, and preserve the current project/database before restoring selected files.
- Do not delete old backups. Do not commit, push, publish, install, or alter machine security settings without the user's applicable authorization.
- Do not claim a UI or live-provider test passed based only on source inspection, mocks, or a successful build.

## GitHub if Git is absent

Git is initialized locally, but there is no commit or remote. `.gitignore` has been checked against `.env`, SQLite, dependencies, virtual environments, credentials, private key files, model files, and Stockfish paths. GitHub CLI is not installed, so authenticated CLI status is not available. To connect GitHub, create an **empty private** repository in GitHub's website, leave README/license/gitignore initialization unchecked, then provide its HTTPS or SSH remote URL. Do not provide an access token. Review `git status` and ignored paths again before staging. No commit or push is automatic; keep recovery snapshots outside the repository.
