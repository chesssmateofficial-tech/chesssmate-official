# ChessMate Handover

## Current state

ChessMate is an existing Windows 11 desktop chess application. The project files are the source of truth; Codex chat history is not required to continue. Current repository folder: `C:\Users\Omkar\OneDrive\Documents\ChessMate`.

## Architecture

- React 19, Vite 6, Tailwind CSS, and `chess.js` in `src/`.
- Electron 34 main process and sandboxed preload bridge in `electron/`.
- FastAPI, `python-chess`, SQLite, and Stockfish orchestration in `backend/app/`.
- Ollama is an optional local service used by the AI Coach.
- `scripts/dev.cjs` starts Vite and FastAPI, checks application readiness, passes their selected loopback origins to Electron, and stops only launcher-owned processes.
- `scripts/checkpoint.py` validates the project and creates verified backups outside the project.

## Important locations and preservation

- Live database: `backend/data/chessmate.sqlite3` (last read-only check: `PRAGMA integrity_check` returned `ok`; 3 saved games).
- Private configuration: `backend/.env`. It contains local provider/engine configuration. Never print, copy into a backup, commit, or overwrite it.
- Safe configuration template: `backend/.env.example`.
- Python environment: `backend/.venv/`; npm dependencies: `node_modules/`; generated frontend build: `dist/`. These are recreated locally and are excluded from recovery backups.
- Recovery snapshots: sibling folder `C:\Users\Omkar\OneDrive\Documents\ChessMate-Recovery`. Existing in-project `ChessMate-backups/` is historical and is not changed by the new backup script.
- Git is initialized locally on branch `main` with no commits and remote `origin` set to `https://github.com/chesssmateofficial-tech/chesssmate-official.git`. There are 0 tracked/staged files and 28 untracked candidate files. Secret-pattern scan found no matches. `.gitignore` checks cover the private `.env`, SQLite, node_modules, venv, model/Stockfish, credentials, and private keys while keeping `backend/.env.example` visible. Git Credential Manager is configured, but its account-list check failed and a non-interactive remote read failed with a network/connectivity error. Authentication is not verified; no upstream tracking, commit, or push was configured.
- Stockfish executable is external and configured by `STOCKFISH_PATH`; local Ollama models are external. Backups deliberately exclude executables and model files.

## Startup

From the project folder, use the installed tool paths if PowerShell blocks npm scripts:

```powershell
& 'C:\Tools\nodejs\node-v24.24.0-win-x64\npm.cmd' install
& .\backend\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
& 'C:\Tools\nodejs\node-v24.24.0-win-x64\npm.cmd' run dev
```

The normal launcher has been observed selecting Vite at `127.0.0.1:5174` and FastAPI at `127.0.0.1:8001` when 5173/8000 are occupied. It reported HTTP readiness for both and current backend route checks passed. Electron then exited with `2147483651 (0x80000003)`. Do not infer a root cause or weaken Electron security from this evidence.

## Implemented features

Source inspection shows legal chessboard moves, PGN upload/replay, completed-game Stockfish analysis, standalone practice, game history and SQLite persistence, dashboard/training routes, settings, and Ollama Coach integration. Earlier isolated checks covered backend analysis/auth and mock provider workflows. These statements describe source or isolated checks; they do not claim the current desktop UI is working.

## Authentication and providers

- Local account/password sign-in supports email and registered E.164 phone identifiers. Passwords use scrypt. Session and one-time tokens are stored hashed; Electron keeps the session token in the main process and uses `safeStorage` for remember-me where available.
- The 15 auth IPC channels in preload matched registered main-process handlers in static source checks. This does not prove runtime IPC because Electron currently fails before renderer load.
- Email OTP, registration verification, and recovery are routed through the Brevo backend adapter using `EMAIL_PROVIDER=brevo`, `BREVO_API_KEY`, and `EMAIL_FROM_ADDRESS`. OTP codes use salted PBKDF2 hashes, ten-minute expiry, single-use checks, cooldown/rate limits, and delivery-failure invalidation. Reset tokens expire after 30 minutes. Provider acceptance is not delivery confirmation.
- Meta WhatsApp OTP uses a backend-only adapter and requires explicit opt-in plus an approved authentication template. No real WhatsApp message has been sent.
- The existing Brevo key was confirmed present locally without displaying it. Read-only account calls from the managed execution environment repeatedly failed in DNS (`gaierror`, Windows error 11001), so key authentication/account access remains unverified. A single approved OTP send attempt later returned a local HTTP error; no provider acceptance was recorded and no retry was made. The provider HTTP error code was not captured. A restricted Brevo key needs Transactional email **Read/write** permission for the POST send endpoint; current key permissions have not been independently inspected.
- Google/Facebook OAuth is unavailable. No cloud model or paid chess service is used.

## Verification record and limits

- Production Vite build passed after Brevo changes. Python AST and Electron main/preload/launcher syntax checks passed.
- Mocked temporary-SQLite checks passed for registration, email/phone password login, email verification, OTP wrong/expired/reused handling, cooldown, WhatsApp opt-in, logout, profile/password changes, reset-token use, and delivery failures. Mock results do not establish real provider delivery.
- Live database read-only integrity check passed and found 3 saved games. The backup process must use SQLite's backup API rather than copying the open database file.
- Electron launch with logging passed Vite/FastAPI readiness, then crashed with `EXCEPTION_BREAKPOINT` and stack frames in `IsSandboxedProcess`/V8, code `0x80000003`. The main process did not log handler registration before termination. Application and Code Integrity event queries were denied. Root cause is unknown.
- Actual Electron UI workflows, real OTP verification in the UI, Brevo authentication, dashboard/training UI, and remembered-session restoration remain unverified.
- Keep `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, CSP, Windows Defender, Smart App Control, global PATH, and PowerShell policy unchanged.

## Backup and checkpoint

Run:

```powershell
& .\backend\.venv\Scripts\python.exe .\scripts\checkpoint.py
```

The command performs backend AST checks, Electron/launcher syntax checks, and a frontend build; records results and Git state in this file; makes a timestamped source/documentation snapshot; creates the SQLite copy using SQLite's backup API; writes a SHA-256 manifest; and checks the copied database and file hashes. It never commits, pushes, deletes old backups, or includes `.env`, the live database outside the SQLite snapshot, dependencies, generated builds, models, or Stockfish binaries. Each backup remains until a person removes it.

Restore only after closing ChessMate and making a fresh checkpoint. Compare backup timestamps and inspect `manifest.json`; never replace newer project files with an older snapshot. Restore selected source files from `source/`. Restore a database only when intended: move the current database aside first, copy the selected snapshot from `database/`, then run `PRAGMA integrity_check`. Do not restore `.env` from a snapshot; it is intentionally absent.

## Next task

1. Run the safe read-only Brevo account check from the user's normal Windows network session and capture only sanitized HTTP status/error details. Confirm the restricted key has Transactional email Read/write permission without changing it.
2. Diagnose Electron's pre-renderer crash with contemporaneous desktop crash evidence while preserving sandbox and Windows security settings.
3. Once Electron opens, verify auth IPC/UI, Dashboard, and Training. Do not repeat the previously completed mock tests without checking this source and its latest checkpoint first.

See `NEXT_STEPS.md` and `CODEX_START_HERE.md` for the account-independent continuation procedure.

## Private GitHub and recovery verification — 2026-12-23

- Git local repository initialized on `main`; no files staged, no commit, no remote, and nothing pushed. Project files remain untracked and `.gitignore` excludes secrets and generated/user data.
- GitHub CLI is not installed, so CLI authentication could not be checked. Create an empty **private** GitHub repository manually; leave the generated README, `.gitignore`, and license options unchecked. Share only the repository URL if remote setup is desired; never share a token.
- Restored the latest verified snapshot to a uniquely named temporary folder under `C:\Users\Omkar\OneDrive\Documents`, verified all manifest hashes and key source/docs, checked SQLite integrity and 3 saved games, confirmed `.env` was excluded, and removed only that temporary test copy. Recovery snapshots remain intact.

## Automated checkpoint — 2026-12-23T11:52:58+05:30

Validation run by `scripts/checkpoint.py`:

- **Python syntax: PASS.** Python AST OK
- **Node syntax electron/main.cjs: PASS.**
- **Node syntax electron/preload.cjs: PASS.**
- **Node syntax scripts/dev.cjs: PASS.**
- **Frontend build: FAIL.** '\"C:\Tools\nodejs\node-v24.24.0-win-x64\npm.cmd\"' is not recognized as an internal or external command, operable program or batch file.
- **Git:** Git is not initialized; all project files are untracked.
- **Backup:** `C:\Users\Omkar\OneDrive\Documents\ChessMate-Recovery\ChessMate-20261223-115258` created and verified; the live database was snapshotted through SQLite's backup API.
- Electron UI and real provider delivery are not tested by this checkpoint.

## Automated checkpoint — 2026-12-23T11:53:28+05:30

Validation run by `scripts/checkpoint.py`:

- **Python syntax: PASS.** Python AST OK
- **Node syntax electron/main.cjs: PASS.**
- **Node syntax electron/preload.cjs: PASS.**
- **Node syntax scripts/dev.cjs: PASS.**
- **Frontend build: PASS.** > chessmate@0.1.0 build > vite build  vite v6.4.6 building for production... transforming... âœ“ 31 modules transformed. rendering chunks... computing gzip size... dist/index.html                   0.40 kB â”‚ gzip:   0.28 kB dist/assets/index-B9TOxCCn.css   37.06 kB â”‚ gzip:   9.18 kB dist/assets/index-DbjajoAL.js   344.58 kB â”‚ gzip: 104.81 kB âœ“ built in 3.23s
- **Git:** Git is not initialized; all project files are untracked.
- **Backup:** `C:\Users\Omkar\OneDrive\Documents\ChessMate-Recovery\ChessMate-20261223-115328` created and verified; the live database was snapshotted through SQLite's backup API.
- Electron UI and real provider delivery are not tested by this checkpoint.

## Automated checkpoint — 2026-12-23T11:58:15+05:30

Validation run by `scripts/checkpoint.py`:

- **Python syntax: PASS.** Python AST OK
- **Node syntax electron/main.cjs: PASS.**
- **Node syntax electron/preload.cjs: PASS.**
- **Node syntax scripts/dev.cjs: PASS.**
- **Frontend build: PASS.** > chessmate@0.1.0 build > vite build  vite v6.4.6 building for production... transforming... âœ“ 31 modules transformed. rendering chunks... computing gzip size... dist/index.html                   0.40 kB â”‚ gzip:   0.28 kB dist/assets/index-B9TOxCCn.css   37.06 kB â”‚ gzip:   9.18 kB dist/assets/index-DbjajoAL.js   344.58 kB â”‚ gzip: 104.81 kB âœ“ built in 2.65s
- **Git:** ## No commits yet on main
?? .gitignore
?? CHANGELOG.md
?? CODEX_START_HERE.md
?? HANDOVER.md
?? NEXT_STEPS.md
?? README.md
?? backend/
?? electron/
?? index.html
?? package-lock.json
?? package.json
?? postcss.config.js
?? scripts/
?? src/
?? tailwind.config.js
?? vite.config.js
- **Backup:** `C:\Users\Omkar\OneDrive\Documents\ChessMate-Recovery\ChessMate-20261223-115815` created and verified; the live database was snapshotted through SQLite's backup API.
- Electron UI and real provider delivery are not tested by this checkpoint.
