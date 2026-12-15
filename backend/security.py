"""Passwords and sessions for every Lambda.

Passwords are stored as PBKDF2-SHA256 hashes ("pbkdf2$<iterations>$<salt>$<hash>"). Users
created before this change still have a plain password; it is accepted once and replaced
with a hash at that login.

Sessions are signed tokens: base64(JSON claims) + "." + HMAC-SHA256, with SESSION_SECRET.
Set SESSION_SECRET (32+ random characters) on every Lambda; without it nobody can log in.
"""

import base64
import hashlib
import hmac
import json
import os
import secrets
import time

ITERATIONS = 260_000
SESSION_SECONDS = 7 * 24 * 3600


# ---- Passwords ----------------------------------------------------------------------------


def hash_password(password):
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), ITERATIONS).hex()
    return f"pbkdf2${ITERATIONS}${salt}${digest}"


def is_hashed(stored):
    return isinstance(stored, str) and stored.startswith("pbkdf2$")


def check_password(password, stored):
    """True when the password matches. Accepts a legacy plain password (see needs_rehash)."""
    if not isinstance(password, str) or not isinstance(stored, str) or not stored:
        return False
    if not is_hashed(stored):
        return hmac.compare_digest(password.encode(), stored.encode())
    try:
        _, iterations, salt, digest = stored.split("$", 3)
        test = hashlib.pbkdf2_hmac("sha256", password.encode(), salt.encode(), int(iterations)).hex()
    except Exception:
        return False
    return hmac.compare_digest(test, digest)


def needs_rehash(stored):
    return not is_hashed(stored)


# ---- Sessions -----------------------------------------------------------------------------


def _secret():
    secret = os.environ.get("SESSION_SECRET", "")
    if len(secret) < 32:
        raise RuntimeError("SESSION_SECRET is not set (32+ characters).")
    return secret.encode()


def _b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def _unb64(text):
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def issue_token(user, branch_id=None):
    claims = {
        "sub": user["id"],
        "role": user.get("role"),
        "branch": branch_id,
        "exp": int(time.time()) + SESSION_SECONDS,
    }
    body = _b64(json.dumps(claims, separators=(",", ":")).encode())
    mac = _b64(hmac.new(_secret(), body.encode(), hashlib.sha256).digest())
    return f"{body}.{mac}"


def read_token(token):
    """The session's claims, or None when the token is missing, forged or expired."""
    try:
        body, mac = str(token).split(".", 1)
        expected = _b64(hmac.new(_secret(), body.encode(), hashlib.sha256).digest())
        if not hmac.compare_digest(mac, expected):
            return None
        claims = json.loads(_unb64(body))
        return claims if int(claims.get("exp", 0)) > time.time() else None
    except Exception:
        return None


def session(event):
    headers = {str(k).lower(): v for k, v in (event.get("headers") or {}).items()}
    auth = str(headers.get("authorization") or "")
    return read_token(auth[7:]) if auth.lower().startswith("bearer ") else None


def unauthorized(cors_headers):
    return {
        "statusCode": 401,
        "headers": dict(cors_headers),
        "body": json.dumps({"error": "Please sign in again."}),
    }


def forbidden(cors_headers):
    return {
        "statusCode": 403,
        "headers": dict(cors_headers),
        "body": json.dumps({"error": "You do not have access to this."}),
    }


STAFF = ("admin", "teacher")


def check(event, action, cors_headers, parent_ok=(), admin_only=()):
    """Signed-in check for a Lambda action. Returns (claims, None) or (None, error response).
    Staff may call everything except admin_only; parents only what is in parent_ok."""
    claims = session(event)
    if not claims:
        return None, unauthorized(cors_headers)
    role = claims.get("role")
    if action in admin_only and role != "admin":
        return None, forbidden(cors_headers)
    if role == "parent" and action not in parent_ok:
        return None, forbidden(cors_headers)
    if role not in STAFF and role != "parent":
        return None, forbidden(cors_headers)
    event["_session"] = claims
    return claims, None
