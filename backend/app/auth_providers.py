"""Server-side provider contracts for local authentication delivery.

Brevo email and Meta WhatsApp Cloud API adapters are optional and use backend
environment credentials only. Other identity providers remain unavailable.
"""

from __future__ import annotations

import os
import base64
import hashlib
import secrets
import threading
import time
import json
import re
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen
from dataclasses import dataclass
from typing import Protocol


class EmailDelivery(Protocol):
    def send_verification(self, address: str, code: str) -> str: ...
    def send_password_reset(self, address: str, token: str) -> str: ...


class SmsDelivery(Protocol):
    def send_otp(self, number: str, code: str) -> str: ...


class WhatsAppDelivery(Protocol):
    def send_otp(self, number: str, code: str) -> str: ...


class ProviderDeliveryError(RuntimeError):
    """Sanitized provider failure; never contains response bodies or secrets."""


def _post_json(url: str, headers: dict[str, str], payload: dict[str, object]) -> dict[str, object]:
    request = Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
    try:
        with urlopen(request, timeout=12) as response:
            status = response.status
            raw = response.read(64_000)
    except HTTPError as exc:
        if exc.code == 403 and url.startswith("https://api.brevo.com/"):
            raise ProviderDeliveryError("Brevo rejected the request (HTTP 403). Check that this restricted key has Transactional email Read/write permission and that the current IP is allowed.") from None
        raise ProviderDeliveryError(f"Delivery provider rejected the request (HTTP {exc.code}).") from None
    except (URLError, TimeoutError, OSError):
        raise ProviderDeliveryError("Could not reach the delivery provider. Check local network and provider configuration.") from None
    if not 200 <= status < 300:
        raise ProviderDeliveryError(f"Delivery provider returned HTTP {status}.")
    try:
        result = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        raise ProviderDeliveryError("Delivery provider returned an invalid response.") from None
    if not isinstance(result, dict):
        raise ProviderDeliveryError("Delivery provider returned an invalid response.")
    return result


class BrevoEmailDelivery:
    def __init__(self, api_key: str, from_address: str) -> None:
        self._api_key = api_key
        self._from_address = from_address

    def send_verification(self, address: str, code: str) -> str:
        subject = "Your ChessMate verification code"
        text = f"Your ChessMate verification code is {code}. It expires in 10 minutes. If you did not request it, ignore this email. Never share this code."
        html = ("<main style=\"font-family:Segoe UI,Arial,sans-serif;color:#172033\"><h1>ChessMate</h1>"
                f"<p>Your verification code is <strong style=\"font-size:24px;letter-spacing:5px\">{code}</strong>.</p>"
                "<p>This code expires in 10 minutes. Never share it. If you did not request it, ignore this email.</p></main>")
        return self._send(address, subject, text, html)

    def send_password_reset(self, address: str, token: str) -> str:
        subject = "Reset your ChessMate password"
        text = f"Your ChessMate password reset token is {token}. It expires in 30 minutes and can only be used once. If you did not request it, ignore this email."
        html = ("<main style=\"font-family:Segoe UI,Arial,sans-serif;color:#172033\"><h1>ChessMate</h1>"
                f"<p>Your password reset token is <strong>{token}</strong>.</p>"
                "<p>It expires in 30 minutes and can only be used once. If you did not request it, ignore this email.</p></main>")
        return self._send(address, subject, text, html)

    def _send(self, address: str, subject: str, text: str, html: str) -> str:
        result = _post_json("https://api.brevo.com/v3/smtp/email", {
            "api-key": self._api_key, "accept": "application/json", "Content-Type": "application/json",
        }, {"sender": {"name": "ChessMate", "email": self._from_address},
            "to": [{"email": address}], "subject": subject,
            "textContent": text, "htmlContent": html})
        if not isinstance(result.get("messageId"), str) or not result["messageId"]:
            raise ProviderDeliveryError("Brevo did not accept the transactional email request.")
        return "accepted"


class MetaWhatsAppDelivery:
    def __init__(self, access_token: str, phone_number_id: str, template_name: str,
                 template_language: str = "en_US", api_version: str = "v27.0") -> None:
        if not re.fullmatch(r"[0-9]+", phone_number_id):
            raise ValueError("WhatsApp phone-number ID must be numeric.")
        if not re.fullmatch(r"[a-zA-Z0-9_]+", template_name):
            raise ValueError("WhatsApp authentication template name is invalid.")
        if not re.fullmatch(r"v[0-9]+\.[0-9]+", api_version):
            raise ValueError("WhatsApp Graph API version is invalid.")
        self._access_token = access_token
        self._phone_number_id = phone_number_id
        self._template_name = template_name
        self._template_language = template_language
        self._api_version = api_version

    def send_otp(self, number: str, code: str) -> str:
        if not re.fullmatch(r"\+[1-9][0-9]{7,14}", number):
            raise ProviderDeliveryError("WhatsApp recipient must be a valid E.164 phone number.")
        payload = {
            "messaging_product": "whatsapp", "recipient_type": "individual", "to": number[1:],
            "type": "template", "template": {
                "name": self._template_name, "language": {"code": self._template_language},
                "components": [
                    {"type": "body", "parameters": [{"type": "text", "text": code}]},
                    {"type": "button", "sub_type": "url", "index": "0",
                     "parameters": [{"type": "text", "text": code}]},
                ],
            },
        }
        result = _post_json(
            f"https://graph.facebook.com/{self._api_version}/{self._phone_number_id}/messages",
            {"Authorization": f"Bearer {self._access_token}", "Content-Type": "application/json"}, payload,
        )
        messages = result.get("messages")
        if not isinstance(messages, list) or not messages or not isinstance(messages[0], dict) or not messages[0].get("id"):
            raise ProviderDeliveryError("WhatsApp provider did not accept the authentication template.")
        return "accepted"


def configured_email_delivery() -> EmailDelivery | None:
    provider = (os.getenv("EMAIL_PROVIDER") or os.getenv("CHESSMATE_EMAIL_PROVIDER") or "").strip().lower()
    api_key = os.getenv("BREVO_API_KEY", "").strip()
    from_address = os.getenv("EMAIL_FROM_ADDRESS", "").strip()
    if provider == "brevo" and api_key and from_address:
        return BrevoEmailDelivery(api_key, from_address)
    return None


def configured_whatsapp_delivery() -> WhatsAppDelivery | None:
    provider = os.getenv("WHATSAPP_PROVIDER", "").strip().lower()
    access_token = os.getenv("WHATSAPP_ACCESS_TOKEN", "").strip()
    phone_number_id = os.getenv("WHATSAPP_PHONE_NUMBER_ID", "").strip()
    template_name = os.getenv("WHATSAPP_OTP_TEMPLATE_NAME", "").strip()
    language = os.getenv("WHATSAPP_OTP_TEMPLATE_LANGUAGE", "en_US").strip()
    version = os.getenv("WHATSAPP_GRAPH_API_VERSION", "v27.0").strip()
    if provider == "meta" and access_token and phone_number_id and template_name and language:
        try:
            return MetaWhatsAppDelivery(access_token, phone_number_id, template_name, language, version)
        except ValueError:
            return None
    return None


class OAuthIdentityProvider(Protocol):
    def validate_callback(self, *, state: str, code: str, code_verifier: str) -> dict[str, str]: ...


@dataclass(frozen=True)
class OAuthAuthorization:
    """Public authorization parameters; the PKCE verifier stays server-side."""

    provider: str
    state: str
    code_challenge: str
    code_challenge_method: str = "S256"


class OAuthFlowStore:
    """Single-use, expiring OAuth state and PKCE transactions kept in memory.

    Provider routes are intentionally not enabled until real adapters are
    configured. A later adapter can use this store without trusting state or
    a PKCE verifier supplied by the renderer.
    """

    def __init__(self, ttl_seconds: int = 300, maximum_flows: int = 256) -> None:
        self._ttl_seconds = ttl_seconds
        self._maximum_flows = maximum_flows
        self._lock = threading.Lock()
        self._flows: dict[str, tuple[str, str, int]] = {}

    def begin(self, provider: str) -> OAuthAuthorization:
        if provider not in {"google", "facebook"}:
            raise ValueError("Unsupported OAuth provider.")
        state = secrets.token_urlsafe(32)
        verifier = secrets.token_urlsafe(64)
        challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).decode("ascii").rstrip("=")
        state_hash = hashlib.sha256(state.encode("ascii")).hexdigest()
        with self._lock:
            now = int(time.time())
            self._flows = {key: flow for key, flow in self._flows.items() if flow[2] > now}
            if len(self._flows) >= self._maximum_flows:
                raise RuntimeError("Too many OAuth sign-in attempts are active.")
            self._flows[state_hash] = (provider, verifier, now + self._ttl_seconds)
        return OAuthAuthorization(provider=provider, state=state, code_challenge=challenge)

    def consume(self, provider: str, state: str) -> str | None:
        if not isinstance(state, str) or len(state) > 256:
            return None
        candidate = hashlib.sha256(state.encode("utf-8")).hexdigest()
        with self._lock:
            matched = next((key for key in self._flows if secrets.compare_digest(key, candidate)), None)
            if matched is None:
                return None
            stored_provider, verifier, expires_at = self._flows[matched]
            if stored_provider != provider or expires_at <= int(time.time()):
                if expires_at <= int(time.time()):
                    self._flows.pop(matched, None)
                return None
            self._flows.pop(matched, None)
            return verifier


@dataclass(frozen=True)
class ProviderStatus:
    available: bool
    status: str
    message: str

    def as_dict(self) -> dict[str, object]:
        return {"available": self.available, "status": self.status, "message": self.message}


def _deferred_status(environment_names: tuple[str, ...], label: str) -> ProviderStatus:
    credentials_present = all(os.environ.get(name, "").strip() for name in environment_names)
    if credentials_present:
        return ProviderStatus(False, "integration_deferred", f"{label} credentials are present, but provider verification is not connected.")
    return ProviderStatus(False, "not_configured", f"{label} is not configured; no authentication was attempted.")


def provider_status() -> dict[str, dict[str, object]]:
    """Report capabilities without returning credentials or implying success."""
    email_available = configured_email_delivery() is not None
    whatsapp_available = configured_whatsapp_delivery() is not None
    return {
        "google": _deferred_status(("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"), "Google sign-in").as_dict(),
        "facebook": _deferred_status(("FACEBOOK_APP_ID", "FACEBOOK_APP_SECRET"), "Facebook sign-in").as_dict(),
        "email": ProviderStatus(email_available, "configured" if email_available else "not_configured",
                                 "Brevo transactional email delivery is configured." if email_available else "Set Brevo email provider configuration to enable email OTP.").as_dict(),
        "whatsapp": ProviderStatus(whatsapp_available, "configured" if whatsapp_available else "not_configured",
                                    "Meta WhatsApp authentication-template delivery is configured." if whatsapp_available else "Set Meta WhatsApp Cloud API configuration and an approved authentication template to enable WhatsApp OTP.").as_dict(),
        "sms": ProviderStatus(False, "not_configured", "SMS delivery is not configured.").as_dict(),
        "local_password": ProviderStatus(True, "available", "Device-local email and password accounts are available.").as_dict(),
    }
