# ChessMate

Windows 11 desktop chess analysis application using React, Tailwind CSS, Electron, FastAPI, python-chess, Stockfish, and SQLite.

## Requirements

- Windows 11
- Node.js 20 or newer (includes npm)
- Python 3.10 or newer

## Setup

Open PowerShell in this folder. Install the frontend and desktop dependencies:

```powershell
npm install
```

Create and activate a Python virtual environment, then install the API dependencies:

```powershell
py -m venv backend\.venv
& .\backend\.venv\Scripts\python.exe -m pip install -r backend\requirements.txt
```

Using the interpreter path directly avoids changing PowerShell execution policy.

## Run in development

Start the API in one PowerShell window (without reload, using the backend-local environment file):

```powershell
& .\backend\.venv\Scripts\python.exe -m uvicorn app.main:app --app-dir backend --host 127.0.0.1 --port 8000 --env-file backend\.env
```

In a second PowerShell window, from the ChessMate folder:

```powershell
npm run dev
```

Electron opens the Vite frontend. The app reports the backend status using a narrow preload API and Electron IPC; the renderer does not receive Node.js access. The API listens on loopback only.

Check the endpoint directly:

```powershell
Invoke-RestMethod http://127.0.0.1:8000/api/health
```

## Stockfish analysis setup

The backend uses the `python-chess` library (distributed on PyPI as `chess`) for PGN parsing and UCI communication. Install backend requirements again after pulling this milestone:

```powershell
python -m pip install -r backend\requirements.txt
```

Stockfish is a separate free, open-source engine. Download the official Windows x86-64 or ARM64 archive from [stockfishchess.org/download](https://stockfishchess.org/download/) and extract it. ChessMate does not assume an installation folder. Set the full path to the extracted executable in `backend\.env`:

```powershell
STOCKFISH_PATH='C:\path\to\extracted\stockfish-windows-x86-64.exe'
```

Replace that example with the actual executable filename and location from the archive. The backend-local `.env` file is ignored by Git. Alternatively, set `STOCKFISH_PATH` in the environment before starting the backend, or add the extracted folder to `PATH`. Restart the backend after changing the configuration. If the engine cannot be found, `POST /api/analyze` returns HTTP 503 with setup guidance.

### Analyze a position

Send exactly one FEN or PGN. Depth is optional and defaults to 12 (allowed range: 1–30):

```powershell
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:8000/api/analyze -ContentType 'application/json' -Body '{"fen":"rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1","depth":12}'
```

The response includes the best move in SAN and UCI, an evaluation from White's perspective, the principal variation in SAN and UCI, and the completed search depth.
When Stockfish supports MultiPV, the response also includes up to three candidate moves.

## Local game history

ChessMate saves games and the current replay position in SQLite. The default database is `backend\data\chessmate.sqlite3`; set `CHESSMATE_DB_PATH` in the backend environment to choose another local file. The backend creates or migrates the game table on startup. The desktop UI exposes save, automatic move saving, game history, rename, delete, and PGN export actions through the secure Electron preload bridge.

Game records are available from `GET /api/games`, `GET /api/games/{id}`, `POST /api/games`, `PUT /api/games/{id}`, `PATCH /api/games/{id}/name`, and `DELETE /api/games/{id}`. Stored PGN and FEN are validated before a record is written.

Completed-game Stockfish reviews are stored with their saved game and survive restarts. The Dashboard and Training views use only those stored reviews. Dashboard outcomes are shown from the selected White or Black perspective. Accuracy is explicitly unavailable because ChessMate does not currently calculate a validated accuracy metric. Recurring weakness recommendations require at least two engine-classified examples. Removing a source game removes its dashboard contribution and detaches saved practice attempts safely.

Training from a mistake loads the position before that move, including its side to move and the Stockfish best move from the saved review. Practice attempts are saved separately and do not rewrite the original game.

## Device-local authentication foundation

Authentication v1 adds device-local accounts stored in the existing SQLite database. Sign-in accepts an email address or a registered international phone number plus the account password. Phone numbers are normalized to E.164 and unique; a phone number alone is never enough to sign in. These are local development accounts, not global ChessMate identities. Existing saved games remain in their current table and are not automatically attached to an account. Guest mode remains available.

Passwords are stored as salted scrypt hashes. Backend session tokens are random and stored only as hashes in SQLite. The Electron main process keeps the active token out of renderer JavaScript; when “Remember me” is selected, it stores an encrypted token using Electron `safeStorage`. The preload exposes only named auth operations, not a generic IPC or filesystem API.

Email/password and phone/password sign-in work locally. Optional email OTP and password-reset email delivery use Brevo's transactional email API; optional WhatsApp OTP delivery uses Meta WhatsApp Cloud API and a Meta-approved authentication template with a copy-code button. The adapters are server-side and never return provider credentials or OTP values to the renderer. OTPs are generated cryptographically, stored only as salted PBKDF2 hashes, expire after ten minutes, are single-use, and have resend cooldown/rate limits. Reset tokens use cryptographically random values, expire after 30 minutes, and are single-use. New email OTPs invalidate older email login/verification codes; failed provider deliveries invalidate pending codes. WhatsApp requests require explicit opt-in in the UI and backend.

Configure providers in the private `backend\.env`; see [`backend/.env.example`](backend/.env.example). Brevo requires `EMAIL_PROVIDER=brevo`, `BREVO_API_KEY`, and a verified sender in `EMAIL_FROM_ADDRESS`. A restricted Brevo key needs **Transactional email: Read/write** permission for the send endpoint; Read alone cannot send. Meta requires `WHATSAPP_PROVIDER=meta`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_OTP_TEMPLATE_NAME`, and a valid template language. The Meta template must be approved for authentication and match the code body and URL-button parameters used by the adapter. `WHATSAPP_BUSINESS_ACCOUNT_ID` is documented for setup context but is not used to send messages. Missing provider values make the channel unavailable; provider errors are sanitized. No OTP is generated when delivery is unconfigured, and provider acceptance means accepted/queued by the provider, not confirmed delivery to the recipient.

Google/Facebook OAuth remain unavailable. Password recovery sends a one-time reset token only after a user requests it and only when the Brevo adapter is configured. Do not put recipient addresses/numbers or provider secrets into source code. Automated checks use mocked delivery adapters and send no messages.

Local auth data is added through the `local-auth-v1` SQLite migration. Preserve `backend\data\chessmate.sqlite3` and `backend\.env` as with other application data.

The development launcher checks `/api/auth/providers` and the required auth paths in FastAPI's OpenAPI document before reusing an existing backend. A health-only or older backend without auth routes is treated as incompatible and left untouched; the launcher starts the current backend on a free loopback port and passes that origin to Electron.

## Practice and local AI coach

The practice board supports legal moves, optional play against the local Stockfish backend, difficulty selection, undo, resignation, and board flip. Engine analysis and review are serialized through the existing backend integration.

Move explanations are optional and use Ollama on loopback only. Install and start Ollama separately, install a local model, then enter the model name and local endpoint in the AI coach settings. ChessMate does not download or bundle an AI model. If Ollama is stopped or no model is selected, Stockfish remains available and the coach reports the setup error. Explanations are based on supplied Stockfish data and cached locally.

Voice coaching is not enabled in this build: faster-whisper, Piper, and their speech models are not installed or configured. No microphone data is collected. Windows packaging and subscription/payment integrations are also not configured.

## Build the frontend

```powershell
npm run build
```

## Checkpoint and recovery backups

Create a validation record and a verified timestamped backup with:

```powershell
& .\backend\.venv\Scripts\python.exe .\scripts\checkpoint.py
```

Snapshots are stored outside the project in `C:\Users\Omkar\OneDrive\Documents\ChessMate-Recovery`. They include source, documentation, configuration templates, and a consistent SQLite snapshot. The script never copies `backend\.env`, commits/pushes Git changes, or removes older restore points. See `CODEX_START_HERE.md` for account-switch and restore steps.
