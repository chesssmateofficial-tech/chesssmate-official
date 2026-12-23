# ChessMate Next Steps

1. **Authenticate Git Credential Manager to GitHub.** Run `git credential-manager github login` in the user's normal Windows terminal; complete the official browser sign-in for `chesssmateofficial-tech`. Never paste credentials into chat. Then retry a read-only `git ls-remote origin`.
2. **Review the 28 untracked candidate files before the first commit.** Confirm `git status --short`, review `.gitignore`, and stage only intended source/docs. Keep `.env`, databases, models, Stockfish, dependencies, and generated output excluded. Do not commit or push until explicitly approved.
3. **Verify Brevo from the normal Windows network session.** Run a read-only `GET /v3/account` with the key loaded locally. Record only sanitized status/error information. Check that the restricted key has Transactional email **Read/write** permission; do not broaden it automatically. No email retry without an explicit request.
4. **Resolve Electron startup.** Capture contemporaneous application/WER/Code Integrity evidence on the user's desktop. Preserve `contextIsolation=true`, `nodeIntegration=false`, `sandbox=true`, CSP, and Windows security settings. Current Electron exit is `2147483651 (0x80000003)` before React renders; cause is not established.
5. **Test the actual desktop auth flow** after Electron renders: registration, email/phone password login, OTP, logout/session restore, Dashboard, and Training. Use a temporary database and approved provider action only.

After each meaningful change, run `scripts/checkpoint.py` and keep multiple verified restore points.
