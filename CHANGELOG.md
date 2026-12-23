# Changelog

## 2026-12-22 — Account-independent recovery handover

- Added `scripts/checkpoint.py` for lightweight source validation, a consistent SQLite backup, SHA-256 manifest verification, Git-state reporting, and timestamped snapshots outside the project.
- Added a `.gitignore` for secrets, database files, dependencies, local environments, generated output, caches, models, and Stockfish files.
- Added the account-switch guide, prioritized next steps, and this dated changelog.
- Preserved the live database and `.env`; no Git initialization, commit, push, provider send, or security-setting change was performed.
- Current known status: production frontend build, Python/Node syntax, IPC static mapping, and read-only database integrity passed. Electron desktop launch and real Brevo authentication remain unverified/failing as described in `HANDOVER.md`.

## 2026-12-23 — Private Git and restore verification

- Initialized local Git on branch `main`; no files were staged or committed and no remote/push was configured.
- Expanded and checked `.gitignore` for env files, SQLite databases, credentials/private keys, virtual environments, dependencies, generated output, models, and Stockfish.
- Confirmed GitHub CLI is not installed. Manual setup must create an empty private repository.
- Restored the latest existing verified snapshot into a temporary directory, verified 28 manifest entries, source/docs, SQLite integrity, and all 3 saved games; removed the temporary restore copy. Preserved both source recovery snapshots.

## 2026-12-23 — GitHub remote configured

- Added the supplied private repository URL as `origin`; current local branch is `main`.
- Confirmed 0 staged, 0 tracked, and 28 untracked candidate files. Secret-pattern scan found no matches; ignore checks passed for `.env`, SQLite, dependencies, credentials/private keys, models, and Stockfish.
- Git Credential Manager is configured, but no authenticated GitHub account was confirmed. The account list check failed and non-interactive `git ls-remote` encountered a network/connectivity error. No commit, push, upstream tracking, or file staging occurred.
