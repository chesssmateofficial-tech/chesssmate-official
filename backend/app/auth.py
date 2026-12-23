"""Device-local authentication with additive SQLite storage.

Only hashes of passwords, session tokens, verification codes and reset tokens
are stored. Email and WhatsApp delivery use optional server-side adapters;
external OAuth remains unavailable.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets
import sqlite3
import time
import uuid
from contextlib import AbstractContextManager
from typing import Any, Callable

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field, model_validator

from app.auth_providers import (
    EmailDelivery,
    ProviderDeliveryError,
    WhatsAppDelivery,
    configured_email_delivery,
    configured_whatsapp_delivery,
    provider_status,
)

ConnectionFactory = Callable[[], AbstractContextManager[sqlite3.Connection]]
EMAIL_RE = re.compile(r"^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$")
PHONE_RE = re.compile(r"^\+[1-9][0-9]{7,14}$")
PASSWORD_MIN = 12
PASSWORD_MAX = 128
SESSION_NORMAL_SECONDS = 12 * 60 * 60
SESSION_REMEMBER_SECONDS = 30 * 24 * 60 * 60
EMAIL_CODE_SECONDS = 10 * 60
RESET_TOKEN_SECONDS = 30 * 60
RATE_WINDOW_SECONDS = 15 * 60


class RegisterRequest(BaseModel):
    full_name: str = Field(min_length=1, max_length=120)
    email: str = Field(min_length=3, max_length=254)
    mobile_e164: str | None = Field(default=None, max_length=16)
    password: str = Field(min_length=PASSWORD_MIN, max_length=PASSWORD_MAX)
    confirm_password: str = Field(min_length=PASSWORD_MIN, max_length=PASSWORD_MAX)
    terms_accepted: bool


class LoginRequest(BaseModel):
    identifier: str | None = Field(default=None, min_length=3, max_length=254)
    # Keep the original email field accepted for older local clients.
    email: str | None = Field(default=None, min_length=3, max_length=254)
    password: str = Field(min_length=1, max_length=PASSWORD_MAX)
    remember_me: bool = False

    @model_validator(mode="after")
    def require_identifier(self) -> "LoginRequest":
        if not (self.identifier or self.email):
            raise ValueError("Enter an email address or international phone number.")
        return self


class EmailRequest(BaseModel):
    email: str = Field(min_length=3, max_length=254)


class VerifyEmailRequest(BaseModel):
    email: str = Field(min_length=3, max_length=254)
    code: str = Field(pattern=r"^[0-9]{6}$")


class ResetPasswordRequest(BaseModel):
    token: str = Field(min_length=24, max_length=256)
    new_password: str = Field(min_length=PASSWORD_MIN, max_length=PASSWORD_MAX)


class MobileOtpRequest(BaseModel):
    mobile_e164: str = Field(min_length=8, max_length=16)
    consent_accepted: bool = False


class VerifyMobileOtpRequest(BaseModel):
    mobile_e164: str = Field(min_length=8, max_length=16)
    code: str = Field(pattern=r"^[0-9]{6}$")
    remember_me: bool = False


class ProfileUpdateRequest(BaseModel):
    full_name: str = Field(min_length=1, max_length=120)
    mobile_e164: str | None = Field(default=None, max_length=16)


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(min_length=1, max_length=PASSWORD_MAX)
    new_password: str = Field(min_length=PASSWORD_MIN, max_length=PASSWORD_MAX)


def initialize_auth_schema(connection_factory: ConnectionFactory) -> None:
    """Add auth tables without altering existing game or settings records."""
    with connection_factory() as connection:
        connection.execute("""
            CREATE TABLE IF NOT EXISTS auth_users (
                id TEXT PRIMARY KEY,
                email TEXT NOT NULL COLLATE NOCASE UNIQUE,
                full_name TEXT NOT NULL,
                mobile_e164 TEXT,
                password_hash TEXT NOT NULL,
                email_verified_at INTEGER,
                mobile_verified_at INTEGER,
                terms_accepted_at INTEGER NOT NULL,
                terms_version TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                disabled_at INTEGER
            )
        """)
        connection.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_users_mobile ON auth_users(mobile_e164) WHERE mobile_e164 IS NOT NULL")
        connection.execute("""
            CREATE TABLE IF NOT EXISTS auth_provider_links (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
                provider TEXT NOT NULL,
                subject TEXT NOT NULL,
                provider_email TEXT,
                created_at INTEGER NOT NULL,
                UNIQUE(provider, subject),
                UNIQUE(user_id, provider)
            )
        """)
        connection.execute("""
            CREATE TABLE IF NOT EXISTS auth_sessions (
                token_hash TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
                created_at INTEGER NOT NULL,
                expires_at INTEGER NOT NULL,
                revoked_at INTEGER,
                last_seen_at INTEGER NOT NULL,
                persistent INTEGER NOT NULL DEFAULT 0
            )
        """)
        connection.execute("CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id, revoked_at, expires_at)")
        connection.execute("""
            CREATE TABLE IF NOT EXISTS auth_one_time_tokens (
                id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
                purpose TEXT NOT NULL,
                token_hash TEXT NOT NULL,
                expires_at INTEGER NOT NULL,
                attempts INTEGER NOT NULL DEFAULT 0,
                used_at INTEGER,
                created_at INTEGER NOT NULL
            )
        """)
        connection.execute("CREATE INDEX IF NOT EXISTS idx_auth_tokens_user_purpose ON auth_one_time_tokens(user_id, purpose, expires_at)")
        connection.execute("""
            CREATE TABLE IF NOT EXISTS auth_rate_limits (
                bucket_hash TEXT PRIMARY KEY,
                action TEXT NOT NULL,
                window_started_at INTEGER NOT NULL,
                attempts INTEGER NOT NULL,
                blocked_until INTEGER
            )
        """)
        connection.execute("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)")
        connection.execute(
            "INSERT OR IGNORE INTO schema_migrations(name,applied_at) VALUES(?,?)",
            ("local-auth-v1", str(int(time.time()))),
        )


def _now() -> int:
    return int(time.time())


def _iso(epoch: int | None) -> str | None:
    if epoch is None:
        return None
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(epoch))


def _normalize_email(value: str) -> str:
    email = value.strip().lower()
    if len(email) > 254 or not EMAIL_RE.fullmatch(email):
        raise HTTPException(status_code=422, detail="Enter a valid email address.")
    return email


def _normalize_phone(value: str | None) -> str | None:
    if value is None or not value.strip():
        return None
    phone = value.strip()
    if not PHONE_RE.fullmatch(phone):
        raise HTTPException(status_code=422, detail="Use a valid international number with country code.")
    return phone


def _normalize_login_identifier(value: str) -> tuple[str, bool]:
    candidate = value.strip()
    if "@" in candidate:
        return _normalize_email(candidate), False
    # Accept common visual separators while still requiring an international
    # country code and validating the normalized E.164 value.
    phone = re.sub(r"[\s().-]", "", candidate)
    normalized = _normalize_phone(phone)
    if normalized is None:
        raise HTTPException(status_code=422, detail="Use an email address or a phone number with its country code.")
    return normalized, True


def _password_hash(password: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.scrypt(password.encode("utf-8"), salt=salt, n=2**14, r=8, p=1, dklen=32, maxmem=64 * 1024 * 1024)
    encode = lambda value: base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")
    return f"scrypt$16384$8$1${encode(salt)}${encode(digest)}"


def _decode_b64(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def _verify_password(password: str, stored: str) -> bool:
    try:
        algorithm, n, r, p, salt, expected = stored.split("$", 5)
        if algorithm != "scrypt":
            return False
        digest = hashlib.scrypt(password.encode("utf-8"), salt=_decode_b64(salt), n=int(n), r=int(r), p=int(p), dklen=32, maxmem=64 * 1024 * 1024)
        return hmac.compare_digest(digest, _decode_b64(expected))
    except (ValueError, TypeError, OverflowError):
        return False


def _sha256_token_hash(token: str) -> str:
    return "sha256$" + hashlib.sha256(token.encode("utf-8")).hexdigest()


def generate_email_or_mobile_code() -> str:
    """Create a six-digit OTP for a configured delivery adapter to send."""
    return f"{secrets.randbelow(1_000_000):06d}"


def generate_password_reset_token() -> str:
    """Create an opaque reset secret; persist only its SHA-256 hash."""
    return secrets.token_urlsafe(32)


def _otp_hash(code: str) -> str:
    salt = secrets.token_bytes(16)
    digest = hashlib.pbkdf2_hmac("sha256", code.encode("ascii"), salt, 310_000, dklen=32)
    encode = lambda value: base64.urlsafe_b64encode(value).decode("ascii").rstrip("=")
    return f"pbkdf2-sha256$310000${encode(salt)}${encode(digest)}"


def _verify_token_value(value: str, stored_hash: str) -> bool:
    try:
        parts = stored_hash.split("$")
        if parts[0] == "sha256" and len(parts) == 2:
            actual = hashlib.sha256(value.encode("utf-8")).hexdigest()
            return hmac.compare_digest(actual, parts[1])
        if parts[0] == "pbkdf2-sha256" and len(parts) == 4:
            digest = hashlib.pbkdf2_hmac("sha256", value.encode("ascii"), _decode_b64(parts[2]), int(parts[1]), dklen=32)
            return hmac.compare_digest(digest, _decode_b64(parts[3]))
    except (ValueError, TypeError, UnicodeEncodeError):
        return False
    return False


def _issue_one_time_token(connection: sqlite3.Connection, user_id: str, purpose: str, value: str, expires_at: int) -> str:
    """Provider adapters call this before delivery; plaintext is never persisted."""
    if purpose in {"email_login", "email_verification"}:
        # One active email OTP at a time, regardless of whether it came from
        # the login or registration-verification screen.
        connection.execute(
            "UPDATE auth_one_time_tokens SET used_at=? WHERE user_id=? AND purpose IN ('email_login','email_verification') AND used_at IS NULL",
            (_now(), user_id),
        )
    else:
        connection.execute(
            "UPDATE auth_one_time_tokens SET used_at=? WHERE user_id=? AND purpose=? AND used_at IS NULL",
            (_now(), user_id, purpose),
        )
    token_hash = _otp_hash(value) if purpose in {"email_login", "email_verification", "mobile_otp"} else _sha256_token_hash(value)
    token_id = str(uuid.uuid4())
    connection.execute(
        "INSERT INTO auth_one_time_tokens(id,user_id,purpose,token_hash,expires_at,created_at) VALUES(?,?,?,?,?,?)",
        (token_id, user_id, purpose, token_hash, expires_at, _now()),
    )
    return token_id


def _invalidate_one_time_token(connection_factory: ConnectionFactory, token_id: str) -> None:
    with connection_factory() as connection:
        connection.execute("UPDATE auth_one_time_tokens SET used_at=? WHERE id=? AND used_at IS NULL", (_now(), token_id))


def _rate_limit_retry(connection: sqlite3.Connection, action: str, scope: str, limit: int, window_seconds: int = RATE_WINDOW_SECONDS) -> int:
    now = _now()
    bucket = hashlib.sha256(f"{action}\0{scope}".encode("utf-8")).hexdigest()
    connection.execute("DELETE FROM auth_rate_limits WHERE window_started_at < ?", (now - 86_400,))
    row = connection.execute("SELECT window_started_at,attempts,blocked_until FROM auth_rate_limits WHERE bucket_hash=?", (bucket,)).fetchone()
    if row and row["blocked_until"] and row["blocked_until"] > now:
        return row["blocked_until"] - now
    if row is None or now - row["window_started_at"] >= window_seconds:
        connection.execute(
            "INSERT INTO auth_rate_limits(bucket_hash,action,window_started_at,attempts,blocked_until) VALUES(?,?,?,?,NULL) "
            "ON CONFLICT(bucket_hash) DO UPDATE SET action=excluded.action,window_started_at=excluded.window_started_at,attempts=excluded.attempts,blocked_until=NULL",
            (bucket, action, now, 1),
        )
        return 0
    attempts = row["attempts"] + 1
    blocked_until = now + window_seconds if attempts > limit else None
    connection.execute("UPDATE auth_rate_limits SET attempts=?,blocked_until=? WHERE bucket_hash=?", (attempts, blocked_until, bucket))
    return window_seconds if blocked_until else 0


def _public_user(connection: sqlite3.Connection, user_row: sqlite3.Row) -> dict[str, Any]:
    providers = [row["provider"] for row in connection.execute(
        "SELECT provider FROM auth_provider_links WHERE user_id=? ORDER BY provider", (user_row["id"],)
    ).fetchall()]
    return {
        "id": user_row["id"],
        "full_name": user_row["full_name"],
        "email": user_row["email"],
        "email_verified": user_row["email_verified_at"] is not None,
        "mobile_e164": user_row["mobile_e164"],
        "mobile_verified": user_row["mobile_verified_at"] is not None,
        "linked_providers": providers,
        "account_scope": "local_device",
        "created_at": _iso(user_row["created_at"]),
    }


def _session(connection: sqlite3.Connection, user_id: str, remember_me: bool = False, persistent: bool | None = None) -> tuple[str, int, sqlite3.Row]:
    now = _now()
    use_persistent = remember_me if persistent is None else persistent
    expiry = now + (SESSION_REMEMBER_SECONDS if use_persistent else SESSION_NORMAL_SECONDS)
    raw_token = secrets.token_urlsafe(32)
    connection.execute(
        "INSERT INTO auth_sessions(token_hash,user_id,created_at,expires_at,last_seen_at,persistent) VALUES(?,?,?,?,?,?)",
        (_sha256_token_hash(raw_token), user_id, now, expiry, now, int(use_persistent)),
    )
    user = connection.execute("SELECT * FROM auth_users WHERE id=?", (user_id,)).fetchone()
    return raw_token, expiry, user


def _authenticated_session(connection_factory: ConnectionFactory, request: Request) -> tuple[str, sqlite3.Row]:
    authorization = request.headers.get("authorization", "")
    scheme, _, token = authorization.partition(" ")
    if scheme.lower() != "bearer" or not token or len(token) > 256:
        raise HTTPException(status_code=401, detail="Sign in to continue.")
    now = _now()
    token_hash = _sha256_token_hash(token)
    with connection_factory() as connection:
        session = connection.execute(
            "SELECT user_id,persistent FROM auth_sessions WHERE token_hash=? AND revoked_at IS NULL AND expires_at>?",
            (token_hash, now),
        ).fetchone()
        if session is None:
            raise HTTPException(status_code=401, detail="Your local session has expired. Sign in again.")
        connection.execute("UPDATE auth_sessions SET last_seen_at=? WHERE token_hash=?", (now, token_hash))
        user = connection.execute("SELECT * FROM auth_users WHERE id=? AND disabled_at IS NULL", (session["user_id"],)).fetchone()
    if user is None:
        raise HTTPException(status_code=401, detail="This local account is unavailable.")
    return token_hash, user


def create_auth_router(
    connection_factory: ConnectionFactory,
    email_delivery: EmailDelivery | None = None,
    whatsapp_delivery: WhatsAppDelivery | None = None,
) -> APIRouter:
    router = APIRouter(prefix="/api/auth", tags=["local authentication"])
    dummy_hash = _password_hash("not-a-real-password-used-for-timing-only")
    email_delivery = email_delivery if email_delivery is not None else configured_email_delivery()
    whatsapp_delivery = whatsapp_delivery if whatsapp_delivery is not None else configured_whatsapp_delivery()

    def _request_email_code(payload: EmailRequest, request: Request, purpose: str) -> dict[str, str]:
        if email_delivery is None:
            raise HTTPException(status_code=503, detail="Email OTP delivery is not configured. No code was generated or sent.")
        email = _normalize_email(payload.email)
        scope = f"{email}|{request.client.host if request.client else 'unknown'}"
        retry = 0
        user_id = None
        token_id = None
        code = None
        with connection_factory() as connection:
            retry = _rate_limit_retry(connection, "email-otp-hourly", scope, 3, 3600)
            if not retry:
                retry = _rate_limit_retry(connection, "email-otp-cooldown", scope, 1, 60)
            if not retry:
                user = connection.execute("SELECT id,email_verified_at FROM auth_users WHERE email=? COLLATE NOCASE AND disabled_at IS NULL", (email,)).fetchone()
                allowed = user is not None and (purpose == "email_login" or user["email_verified_at"] is None)
                if allowed:
                    user_id = user["id"]
                    code = generate_email_or_mobile_code()
                    token_id = _issue_one_time_token(connection, user_id, purpose, code, _now() + EMAIL_CODE_SECONDS)
        if retry:
            raise HTTPException(status_code=429, detail="Wait before requesting another email code, then try again.", headers={"Retry-After": str(retry)})
        if user_id is not None and code is not None and token_id is not None:
            try:
                delivery = email_delivery.send_verification(email, code)
            except ProviderDeliveryError as exc:
                _invalidate_one_time_token(connection_factory, token_id)
                raise HTTPException(status_code=502, detail=str(exc)) from exc
            except Exception:
                _invalidate_one_time_token(connection_factory, token_id)
                raise HTTPException(status_code=502, detail="Email provider delivery failed. No code can be used; check provider configuration and logs.") from None
            return {"message": f"The email provider accepted the code request. Enter the code if it arrives; it expires in {EMAIL_CODE_SECONDS // 60} minutes.",
                    "delivery_status": delivery}
        return {"message": "If this address belongs to an eligible local account and provider delivery succeeds, a code will arrive. Codes expire in 10 minutes.",
                "delivery_status": "conditional"}

    @router.get("/providers")
    def providers() -> dict[str, dict[str, object]]:
        return provider_status()

    @router.post("/register", status_code=201)
    def register(payload: RegisterRequest, request: Request) -> dict[str, Any]:
        email = _normalize_email(payload.email)
        phone = _normalize_phone(payload.mobile_e164)
        full_name = payload.full_name.strip()
        if not full_name:
            raise HTTPException(status_code=422, detail="Enter your full name.")
        if payload.password != payload.confirm_password:
            raise HTTPException(status_code=422, detail="Passwords do not match.")
        if not payload.terms_accepted:
            raise HTTPException(status_code=422, detail="Accept the local account terms and privacy notice to continue.")
        retry = 0
        duplicate = False
        integrity_error = False
        result = None
        now = _now()
        with connection_factory() as connection:
            retry = _rate_limit_retry(connection, "register", request.client.host if request.client else "unknown", 5, 3600)
            if not retry:
                duplicate = connection.execute("SELECT 1 FROM auth_users WHERE email=? COLLATE NOCASE", (email,)).fetchone() is not None
                if not duplicate:
                    user_id = str(uuid.uuid4())
                    try:
                        connection.execute(
                            "INSERT INTO auth_users(id,email,full_name,mobile_e164,password_hash,terms_accepted_at,terms_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?)",
                            (user_id, email, full_name, phone, _password_hash(payload.password), now, "local-v1", now, now),
                        )
                        raw_token, expiry, user_row = _session(connection, user_id)
                        result = {"session_token": raw_token, "expires_at": _iso(expiry), "user": _public_user(connection, user_row),
                                  "verification_delivery": provider_status()["email"]}
                    except sqlite3.IntegrityError:
                        integrity_error = True
        if retry:
            raise HTTPException(status_code=429, detail="Too many account creation attempts. Try again later.", headers={"Retry-After": str(retry)})
        if duplicate or integrity_error:
            raise HTTPException(status_code=409, detail="The email address or mobile number is already linked to a local account.")
        return result

    @router.post("/login")
    def login(payload: LoginRequest, request: Request) -> dict[str, Any]:
        identifier, is_phone = _normalize_login_identifier(payload.identifier or payload.email or "")
        scope = f"{identifier}|{request.client.host if request.client else 'unknown'}"
        retry = 0
        result = None
        valid = False
        with connection_factory() as connection:
            retry = _rate_limit_retry(connection, "login", scope, 10)
            if not retry:
                if is_phone:
                    user = connection.execute("SELECT * FROM auth_users WHERE mobile_e164=? AND disabled_at IS NULL", (identifier,)).fetchone()
                else:
                    user = connection.execute("SELECT * FROM auth_users WHERE email=? COLLATE NOCASE AND disabled_at IS NULL", (identifier,)).fetchone()
                stored = user["password_hash"] if user else dummy_hash
                valid = _verify_password(payload.password, stored) and user is not None
                if valid:
                    token, expiry, fresh_user = _session(connection, user["id"], remember_me=payload.remember_me)
                    result = {"session_token": token, "expires_at": _iso(expiry), "user": _public_user(connection, fresh_user)}
        if retry:
            raise HTTPException(status_code=429, detail="Too many sign-in attempts. Try again later.", headers={"Retry-After": str(retry)})
        if not valid:
            raise HTTPException(status_code=401, detail="Email or password is incorrect.")
        return result

    @router.post("/logout", status_code=204)
    def logout(request: Request) -> Response:
        authorization = request.headers.get("authorization", "")
        scheme, _, token = authorization.partition(" ")
        if scheme.lower() == "bearer" and token and len(token) <= 256:
            with connection_factory() as connection:
                connection.execute("UPDATE auth_sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL", (_now(), _sha256_token_hash(token)))
        return Response(status_code=204)

    @router.get("/me")
    def me(request: Request) -> dict[str, Any]:
        _, user = _authenticated_session(connection_factory, request)
        with connection_factory() as connection:
            fresh = connection.execute("SELECT * FROM auth_users WHERE id=?", (user["id"],)).fetchone()
            return {"user": _public_user(connection, fresh)}

    @router.post("/verify-email")
    def verify_email(payload: VerifyEmailRequest, request: Request) -> dict[str, Any]:
        email = _normalize_email(payload.email)
        scope = f"{email}|{request.client.host if request.client else 'unknown'}"
        retry = 0
        verified = False
        result = None
        with connection_factory() as connection:
            retry = _rate_limit_retry(connection, "verify-email", scope, 8)
            if not retry:
                user = connection.execute("SELECT * FROM auth_users WHERE email=? COLLATE NOCASE AND disabled_at IS NULL", (email,)).fetchone()
                if user:
                    row = connection.execute(
                        "SELECT id,token_hash,attempts,purpose FROM auth_one_time_tokens WHERE user_id=? AND purpose IN ('email_verification','email_login') AND used_at IS NULL AND expires_at>? AND attempts<8 ORDER BY created_at DESC LIMIT 1",
                        (user["id"], _now()),
                    ).fetchone()
                    if row and _verify_token_value(payload.code, row["token_hash"]):
                        now = _now()
                        connection.execute("UPDATE auth_one_time_tokens SET used_at=? WHERE id=?", (now, row["id"]))
                        if user["email_verified_at"] is None:
                            connection.execute("UPDATE auth_users SET email_verified_at=?,updated_at=? WHERE id=?", (now, now, user["id"]))
                            user = connection.execute("SELECT * FROM auth_users WHERE id=?", (user["id"],)).fetchone()
                        token, expiry, fresh_user = _session(connection, user["id"])
                        result = {"verified": True, "session_token": token, "expires_at": _iso(expiry),
                                  "user": _public_user(connection, fresh_user)}
                        verified = True
                    elif row:
                        connection.execute("UPDATE auth_one_time_tokens SET attempts=attempts+1 WHERE id=?", (row["id"],))
        if retry:
            raise HTTPException(status_code=429, detail="Too many verification attempts. Try again later.", headers={"Retry-After": str(retry)})
        if not verified:
            raise HTTPException(status_code=400, detail="The verification code is invalid or expired.")
        return result

    @router.post("/request-email-otp", status_code=202)
    def request_email_otp(payload: EmailRequest, request: Request) -> dict[str, str]:
        return _request_email_code(payload, request, "email_login")

    @router.post("/resend-email-verification", status_code=202)
    def resend_email_verification(payload: EmailRequest, request: Request) -> dict[str, str]:
        return _request_email_code(payload, request, "email_verification")

    @router.post("/request-password-reset", status_code=202)
    def request_password_reset(payload: EmailRequest, request: Request) -> dict[str, str]:
        email = _normalize_email(payload.email)
        retry = 0
        token_id = None
        reset_token = None
        eligible = False
        with connection_factory() as connection:
            retry = _rate_limit_retry(connection, "password-reset-request", f"{email}|{request.client.host if request.client else 'unknown'}", 3, 3600)
            if not retry and email_delivery is not None:
                user = connection.execute("SELECT id FROM auth_users WHERE email=? COLLATE NOCASE AND disabled_at IS NULL", (email,)).fetchone()
                if user:
                    reset_token = secrets.token_urlsafe(32)
                    token_id = _issue_one_time_token(connection, user["id"], "password_reset", reset_token, _now() + RESET_TOKEN_SECONDS)
                    eligible = True
        if retry:
            raise HTTPException(status_code=429, detail="Too many recovery requests. Try again later.", headers={"Retry-After": str(retry)})
        if not eligible or reset_token is None or token_id is None:
            message = "If an account exists, password-reset instructions may be emailed." if email_delivery is not None else "Email recovery is not configured; no reset token was created or emailed."
            return {"message": message, "delivery_status": "conditional" if email_delivery is not None else "not_configured"}
        try:
            delivery = email_delivery.send_password_reset(email, reset_token)
        except ProviderDeliveryError as exc:
            _invalidate_one_time_token(connection_factory, token_id)
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        except Exception:
            _invalidate_one_time_token(connection_factory, token_id)
            raise HTTPException(status_code=502, detail="Email provider delivery failed. The reset token was invalidated; check provider configuration and logs.") from None
        return {"message": f"The email provider accepted the password-reset request. The token expires in {RESET_TOKEN_SECONDS // 60} minutes and can be used once.",
                "delivery_status": delivery}

    @router.post("/reset-password")
    def reset_password(payload: ResetPasswordRequest, request: Request) -> dict[str, bool]:
        retry = 0
        changed = False
        with connection_factory() as connection:
            retry_ip = _rate_limit_retry(connection, "password-reset-complete-ip", request.client.host if request.client else "unknown", 20)
            retry_token = _rate_limit_retry(connection, "password-reset-complete-token", payload.token, 8)
            retry = max(retry_ip, retry_token)
            if not retry:
                token_hash = _sha256_token_hash(payload.token)
                row = connection.execute(
                    "SELECT id,user_id FROM auth_one_time_tokens WHERE purpose='password_reset' AND token_hash=? AND used_at IS NULL AND expires_at>?",
                    (token_hash, _now()),
                ).fetchone()
                if row:
                    now = _now()
                    connection.execute("UPDATE auth_users SET password_hash=?,updated_at=? WHERE id=?", (_password_hash(payload.new_password), now, row["user_id"]))
                    connection.execute("UPDATE auth_one_time_tokens SET used_at=? WHERE id=?", (now, row["id"]))
                    connection.execute("UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL", (now, row["user_id"]))
                    changed = True
        if retry:
            raise HTTPException(status_code=429, detail="Too many reset attempts. Try again later.", headers={"Retry-After": str(retry)})
        if not changed:
            raise HTTPException(status_code=400, detail="The reset link is invalid or expired.")
        return {"ok": True}

    @router.post("/request-mobile-otp", status_code=202)
    def request_mobile_otp(payload: MobileOtpRequest, request: Request) -> dict[str, str]:
        mobile = _normalize_phone(payload.mobile_e164)
        if not payload.consent_accepted:
            raise HTTPException(status_code=422, detail="Confirm that you want to receive a one-time authentication code on WhatsApp.")
        if whatsapp_delivery is None:
            raise HTTPException(status_code=503, detail="WhatsApp OTP delivery is not configured. No code was generated or sent.")
        retry = 0
        user_id = None
        token_id = None
        code = None
        with connection_factory() as connection:
            scope = f"{mobile}|{request.client.host if request.client else 'unknown'}"
            retry = _rate_limit_retry(connection, "whatsapp-otp-hourly", scope, 3, 3600)
            if not retry:
                retry = _rate_limit_retry(connection, "whatsapp-otp-cooldown", scope, 1, 60)
            if not retry:
                user = connection.execute("SELECT id FROM auth_users WHERE mobile_e164=? AND disabled_at IS NULL", (mobile,)).fetchone()
                if user:
                    user_id = user["id"]
                    code = generate_email_or_mobile_code()
                    token_id = _issue_one_time_token(connection, user_id, "mobile_otp", code, _now() + EMAIL_CODE_SECONDS)
        if retry:
            raise HTTPException(status_code=429, detail="Wait before requesting another WhatsApp code, then try again.", headers={"Retry-After": str(retry)})
        if user_id is None or code is None or token_id is None:
            return {"message": "If this phone belongs to a local account and WhatsApp accepts the authentication template, a code will arrive. Codes expire in 10 minutes.",
                    "delivery_status": "conditional"}
        try:
            delivery = whatsapp_delivery.send_otp(mobile, code)
        except ProviderDeliveryError as exc:
            _invalidate_one_time_token(connection_factory, token_id)
            raise HTTPException(status_code=502, detail=str(exc)) from exc
        except Exception:
            _invalidate_one_time_token(connection_factory, token_id)
            raise HTTPException(status_code=502, detail="WhatsApp provider delivery failed. No code can be used; check provider configuration and logs.") from None
        return {"message": "Meta accepted the WhatsApp authentication-template request. Enter the code if it arrives; it expires in 10 minutes.",
                "delivery_status": delivery}

    @router.post("/verify-mobile-otp")
    def verify_mobile_otp(payload: VerifyMobileOtpRequest, request: Request) -> dict[str, Any]:
        mobile = _normalize_phone(payload.mobile_e164)
        retry = 0
        result = None
        with connection_factory() as connection:
            retry = _rate_limit_retry(connection, "mobile-otp-verify", f"{mobile}|{request.client.host if request.client else 'unknown'}", 8)
            if not retry:
                user = connection.execute("SELECT * FROM auth_users WHERE mobile_e164=? AND disabled_at IS NULL", (mobile,)).fetchone()
                if user:
                    row = connection.execute(
                        "SELECT id,token_hash,attempts FROM auth_one_time_tokens WHERE user_id=? AND purpose='mobile_otp' AND used_at IS NULL AND expires_at>? AND attempts<8 ORDER BY created_at DESC LIMIT 1",
                        (user["id"], _now()),
                    ).fetchone()
                    if row and _verify_token_value(payload.code, row["token_hash"]):
                        now = _now()
                        connection.execute("UPDATE auth_one_time_tokens SET used_at=? WHERE id=?", (now, row["id"]))
                        if user["mobile_verified_at"] is None:
                            connection.execute("UPDATE auth_users SET mobile_verified_at=?,updated_at=? WHERE id=?", (now, now, user["id"]))
                            user = connection.execute("SELECT * FROM auth_users WHERE id=?", (user["id"],)).fetchone()
                        token, expiry, fresh_user = _session(connection, user["id"], remember_me=payload.remember_me)
                        result = {"session_token": token, "expires_at": _iso(expiry), "user": _public_user(connection, fresh_user)}
                    elif row:
                        connection.execute("UPDATE auth_one_time_tokens SET attempts=attempts+1 WHERE id=?", (row["id"],))
        if retry:
            raise HTTPException(status_code=429, detail="Too many code attempts. Try again later.", headers={"Retry-After": str(retry)})
        if result is None:
            raise HTTPException(status_code=400, detail="The WhatsApp code is invalid or expired.")
        return result

    @router.patch("/me")
    def update_profile(payload: ProfileUpdateRequest, request: Request) -> dict[str, Any]:
        _, current = _authenticated_session(connection_factory, request)
        name = payload.full_name.strip()
        if not name:
            raise HTTPException(status_code=422, detail="Enter your full name.")
        phone = _normalize_phone(payload.mobile_e164)
        now = _now()
        try:
            with connection_factory() as connection:
                connection.execute(
                    "UPDATE auth_users SET full_name=?,mobile_e164=?,mobile_verified_at=CASE WHEN mobile_e164 IS ? THEN mobile_verified_at ELSE NULL END,updated_at=? WHERE id=?",
                    (name, phone, phone, now, current["id"]),
                )
                fresh = connection.execute("SELECT * FROM auth_users WHERE id=?", (current["id"],)).fetchone()
                result = _public_user(connection, fresh)
        except sqlite3.IntegrityError as exc:
            raise HTTPException(status_code=409, detail="That mobile number is already linked to a local account.") from exc
        return {"user": result}

    @router.post("/change-password")
    def change_password(payload: ChangePasswordRequest, request: Request) -> dict[str, Any]:
        token_hash, current = _authenticated_session(connection_factory, request)
        if len(payload.new_password) < PASSWORD_MIN:
            raise HTTPException(status_code=422, detail=f"Use at least {PASSWORD_MIN} characters for the new password.")
        retry = 0
        success = False
        result = None
        with connection_factory() as connection:
            retry = _rate_limit_retry(connection, "change-password", current["id"], 8)
            if not retry:
                user = connection.execute("SELECT password_hash FROM auth_users WHERE id=?", (current["id"],)).fetchone()
                if user and _verify_password(payload.current_password, user["password_hash"]):
                    now = _now()
                    connection.execute("UPDATE auth_users SET password_hash=?,updated_at=? WHERE id=?", (_password_hash(payload.new_password), now, current["id"]))
                    session = connection.execute("SELECT persistent FROM auth_sessions WHERE token_hash=?", (token_hash,)).fetchone()
                    connection.execute("UPDATE auth_sessions SET revoked_at=? WHERE user_id=? AND revoked_at IS NULL", (now, current["id"]))
                    raw_token, expiry, fresh_user = _session(connection, current["id"], persistent=bool(session["persistent"]) if session else False)
                    result = {"session_token": raw_token, "expires_at": _iso(expiry), "user": _public_user(connection, fresh_user)}
                    success = True
        if retry:
            raise HTTPException(status_code=429, detail="Too many password changes. Try again later.", headers={"Retry-After": str(retry)})
        if not success:
            raise HTTPException(status_code=401, detail="Current password is incorrect.")
        return result

    return router
