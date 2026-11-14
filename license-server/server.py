"""QMS Compass licence server.

Responsibilities (and nothing else):
  * issue signed licence files bound to one person (user_id) + one device (device_id)
  * 1 year validity, renewal (unused time is kept)
  * 1 device change per licence term (admin can grant extra), revoke
  * short leases: every file expires after LEASE_DAYS unless the client syncs again

Two ASGI apps live in this module so they can be exposed separately:
  public_app  (/api/*)    ->  uvicorn server:public_app --port 8000
  admin_app   (/admin/*)  ->  ADMIN_TOKEN=<32+ chars> uvicorn server:admin_app --host 127.0.0.1 --port 8001
`app` is kept as an alias of public_app.
"""
import base64
import hashlib
import ipaddress
import json
import os
import secrets
import sqlite3
import threading
import time
from contextlib import contextmanager
from typing import Annotated, Optional

from cryptography.hazmat.primitives import serialization
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, StringConstraints

DB_PATH = os.environ.get("LICENSE_DB", "licenses.db")
PRIVATE_KEY_PATH = os.environ.get("LICENSE_PRIVATE_KEY", "keys/private.pem")
KEY_ID = os.environ.get("LICENSE_KEY_ID", "k1")
ADMIN_TOKEN = os.environ.get("ADMIN_TOKEN", "").strip()
LEASE_DAYS = int(os.environ.get("LEASE_DAYS", "30"))
if LEASE_DAYS < 1:
    raise ValueError("LEASE_DAYS must be >= 1")
# Requests per window; 0 disables that limit.
RATE_LIMIT_PER_IP = int(os.environ.get("RATE_LIMIT_PER_IP", "10"))
RATE_LIMIT_PER_KEY = int(os.environ.get("RATE_LIMIT_PER_KEY", "10"))
RATE_LIMIT_WINDOW = int(os.environ.get("RATE_LIMIT_WINDOW", "60"))
RATE_LIMIT_MAX_ENTRIES = 100_000  # new clients are refused (429) once a window's table is this full

DAY = 86400
MIN_ADMIN_TOKEN_LEN = 32
BASE_RESETS_PER_YEAR = 1
PAYLOAD_VERSION = 2
PRODUCT = "qms-compass"
DEFAULT_FEATURES = ["dmaic", "human-factor", "di-lifecycle", "annex1"]

public_app = FastAPI(title="QMS Compass Licence API", docs_url=None, redoc_url=None, openapi_url=None)
admin_app = FastAPI(title="QMS Compass Licence Admin", docs_url=None, redoc_url=None, openapi_url=None)
app = public_app  # backwards compatibility


def now() -> int:  # patched in tests
    return int(time.time())


def fail(status: int, code: str, message: str):
    raise HTTPException(status, detail={"code": code, "message": message})


def error_response(status: int, code: str, message: str, headers=None) -> JSONResponse:
    return JSONResponse({"detail": {"code": code, "message": message}}, status, headers=headers)


# ----------------------------------------------------------------- storage
SCHEMA = (
    """CREATE TABLE IF NOT EXISTS licenses(
        license_key TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        user_name TEXT,
        email TEXT,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        device_id TEXT,
        resets_used INTEGER NOT NULL DEFAULT 0,
        extra_resets INTEGER NOT NULL DEFAULT 0,
        revoked INTEGER NOT NULL DEFAULT 0,
        features TEXT)""",
    """CREATE TABLE IF NOT EXISTS audit(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts INTEGER, license_key TEXT, event TEXT, detail TEXT)""",
    "CREATE INDEX IF NOT EXISTS audit_key ON audit(license_key)",
)


@contextmanager
def db():
    """One connection per unit of work: BEGIN IMMEDIATE, commit or roll back, always close.

    BEGIN IMMEDIATE serialises writers across threads *and* processes (public and
    admin apps, multiple workers) so read-check-update sequences are atomic.
    """
    con = sqlite3.connect(DB_PATH, timeout=10, isolation_level=None)
    try:
        con.row_factory = sqlite3.Row
        con.execute("BEGIN IMMEDIATE")
        try:
            for stmt in SCHEMA:
                con.execute(stmt)
            cols = {r["name"] for r in con.execute("PRAGMA table_info(licenses)")}
            if "features" not in cols:  # databases created by the v1 starter
                con.execute("ALTER TABLE licenses ADD COLUMN features TEXT")
            yield con
        except BaseException:
            con.execute("ROLLBACK")
            raise
        con.execute("COMMIT")
    finally:
        con.close()


def log(con, key, event, detail=""):
    con.execute(
        "INSERT INTO audit(ts, license_key, event, detail) VALUES (?,?,?,?)",
        (now(), key, event, detail),
    )


def get_row(con, key: str):
    return con.execute("SELECT * FROM licenses WHERE license_key=?", (key,)).fetchone()


def norm_key(key: str) -> str:
    return key.strip().upper()


def get_existing(con, key: str):
    row = get_row(con, key)
    if row is None:
        fail(404, "invalid_license", "License key not found")
    return row


def load_active(con, key: str):
    row = get_existing(con, key)
    limit_key(key)  # only real keys get a bucket; unknown keys are covered by the IP limit
    if row["revoked"]:
        fail(403, "revoked", "This license has been revoked")
    if now() >= row["expires_at"]:
        fail(403, "expired", "License expired. Please renew.")
    return row


def features_of(row) -> list:
    return json.loads(row["features"]) if row["features"] else list(DEFAULT_FEATURES)


def license_id(key: str) -> str:
    return hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]


# ----------------------------------------------------------------- signing
_private_key = None


def private_key():
    global _private_key
    if _private_key is None:
        with open(PRIVATE_KEY_PATH, "rb") as f:
            _private_key = serialization.load_pem_private_key(f.read(), password=None)
    return _private_key


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def issue(row) -> dict:
    """Response body {license, server_time}. The signature covers the exact payload bytes."""
    t = now()
    payload = {
        "v": PAYLOAD_VERSION,
        "kid": KEY_ID,
        "license_id": license_id(row["license_key"]),
        "user_id": row["user_id"],
        "user_name": row["user_name"] or "",
        "product": PRODUCT,
        "features": features_of(row),
        "device_id": row["device_id"],
        "issued_at": t,
        "expires_at": row["expires_at"],
        "lease_expires_at": min(row["expires_at"], t + LEASE_DAYS * DAY),
    }
    raw = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    lic = {"kid": KEY_ID, "payload": b64(raw), "signature": b64(private_key().sign(raw))}
    return {"license": lic, "server_time": t}


# ----------------------------------------------------------------- rate limiting
# Fixed-window counters, in memory, per process (limits multiply with uvicorn workers).
# The table is cleared every window and capped at RATE_LIMIT_MAX_ENTRIES.
_rl_lock = threading.Lock()
_rl_window = -1
_rl_counts: dict = {}


def reset_rate_limits():
    global _rl_window
    with _rl_lock:
        _rl_counts.clear()
        _rl_window = -1


def _over_limit(scope: str, ident: str, limit: int) -> Optional[int]:
    """Count a hit; return seconds until the window resets if over the limit, else None."""
    global _rl_window
    if limit <= 0:
        return None
    t = now()
    window = max(RATE_LIMIT_WINDOW, 1)
    w = t // window
    with _rl_lock:
        if w != _rl_window:
            _rl_counts.clear()
            _rl_window = w
        if (scope, ident) not in _rl_counts and len(_rl_counts) >= RATE_LIMIT_MAX_ENTRIES:
            return max((w + 1) * window - t, 1)
        n = _rl_counts.get((scope, ident), 0) + 1
        _rl_counts[(scope, ident)] = n
    return max((w + 1) * window - t, 1) if n > limit else None


RATE_LIMIT_MESSAGE = "Too many requests. Please wait a minute and try again."


def limit_key(key: str):
    retry = _over_limit("key", key, RATE_LIMIT_PER_KEY)
    if retry is not None:
        raise HTTPException(
            429,
            detail={"code": "rate_limited", "message": RATE_LIMIT_MESSAGE},
            headers={"Retry-After": str(retry)},
        )


def client_ip(request: Request) -> str:
    """Client address; IPv6 is grouped per /64 (one customer site usually owns a whole /64)."""
    host = request.client.host if request.client else "unknown"
    try:
        addr = ipaddress.ip_address(host)
    except ValueError:
        return host
    if addr.version == 4:
        return host
    if addr.ipv4_mapped:  # dual-stack socket: ::ffff:a.b.c.d is an IPv4 client
        return str(addr.ipv4_mapped)
    return str(ipaddress.ip_network(f"{addr}/64", strict=False))


@public_app.middleware("http")
async def limit_ip(request: Request, call_next):
    if request.url.path.startswith("/api/"):
        ip = client_ip(request)
        retry = _over_limit("ip", ip, RATE_LIMIT_PER_IP)
        if retry is not None:
            return error_response(429, "rate_limited", RATE_LIMIT_MESSAGE, {"Retry-After": str(retry)})
    return await call_next(request)


# ----------------------------------------------------------------- models
LicenseKey = Annotated[str, StringConstraints(strip_whitespace=True, to_upper=True, min_length=1, max_length=64)]
DeviceId = Annotated[str, StringConstraints(min_length=1, max_length=256)]
Text = Annotated[str, StringConstraints(strip_whitespace=True, max_length=256)]
FeatureId = Annotated[str, StringConstraints(pattern=r"^[a-z0-9][a-z0-9-]{0,63}$")]


class ActivateIn(BaseModel):
    license_key: LicenseKey
    device_id: DeviceId
    app_version: Optional[Text] = None


class SyncIn(BaseModel):
    license_key: LicenseKey
    device_id: DeviceId


class ResetIn(BaseModel):
    license_key: LicenseKey
    user_id: Text
    email: Optional[Text] = None
    new_device_id: DeviceId


class CreateIn(BaseModel):
    user_id: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]
    user_name: Text = ""
    email: Text = ""
    days: int = Field(365, ge=1, le=3650)
    features: Optional[list[FeatureId]] = Field(None, min_length=1, max_length=64)


class RenewIn(BaseModel):
    days: int = Field(365, ge=1, le=3650)


def same(a: str, b: str) -> bool:
    return secrets.compare_digest(a.encode("utf-8"), b.encode("utf-8"))


# ----------------------------------------------------------------- client API
@public_app.post("/api/activate")
def activate(body: ActivateIn):
    """First activation binds the licence to this device."""
    with db() as con:
        row = load_active(con, body.license_key)
        if row["device_id"] is None:
            con.execute(
                "UPDATE licenses SET device_id=? WHERE license_key=?",
                (body.device_id, body.license_key),
            )
            log(con, body.license_key, "bind", f"{body.device_id} app={body.app_version or '?'}")
            row = get_row(con, body.license_key)
        elif row["device_id"] != body.device_id:
            fail(409, "device_mismatch", "License is bound to another device. Use 'Change device'.")
        return issue(row)


@public_app.post("/api/sync")
def sync(body: SyncIn):
    """Refresh the licence file and its lease (picks up renewals / revocation / device moves)."""
    with db() as con:
        row = load_active(con, body.license_key)
        if row["device_id"] != body.device_id:
            fail(409, "device_mismatch", "License is bound to another device.")
        return issue(row)


@public_app.post("/api/device-reset")
def device_reset(body: ResetIn):
    """Move the licence to a new device. 1 per licence term (+ admin extras)."""
    with db() as con:
        row = load_active(con, body.license_key)
        user_ok = same(row["user_id"], body.user_id)
        on_file = (row["email"] or "").strip().casefold()
        if on_file:
            user_ok = same(on_file, (body.email or "").strip().casefold()) and user_ok
        if not user_ok:
            fail(403, "user_mismatch", "User ID or email does not match this license")
        if row["device_id"] == body.new_device_id:
            return issue(row)
        if row["device_id"] is None:  # never activated: binding is not a device change
            con.execute(
                "UPDATE licenses SET device_id=? WHERE license_key=?",
                (body.new_device_id, body.license_key),
            )
            log(con, body.license_key, "bind", body.new_device_id)
            return issue(get_row(con, body.license_key))
        if row["resets_used"] >= BASE_RESETS_PER_YEAR + row["extra_resets"]:
            fail(403, "reset_limit_reached", "Device change limit reached, contact admin.")
        con.execute(
            "UPDATE licenses SET device_id=?, resets_used=resets_used+1 WHERE license_key=?",
            (body.new_device_id, body.license_key),
        )
        log(con, body.license_key, "device_reset", f"{row['device_id']} -> {body.new_device_id}")
        return issue(get_row(con, body.license_key))


# ----------------------------------------------------------------- admin API
@admin_app.middleware("http")
async def require_admin(request: Request, call_next):
    if len(ADMIN_TOKEN) < MIN_ADMIN_TOKEN_LEN:
        return error_response(
            503,
            "admin_not_configured",
            f"Admin API disabled: set ADMIN_TOKEN to at least {MIN_ADMIN_TOKEN_LEN} characters "
            "(e.g. python -c 'import secrets; print(secrets.token_urlsafe(32))').",
        )
    if not same(request.headers.get("x-admin-token", ""), ADMIN_TOKEN):
        return error_response(401, "unauthorized", "Bad admin token")
    return await call_next(request)


def admin_view(row) -> dict:
    d = dict(row)
    d["features"] = features_of(row)
    d["license_id"] = license_id(row["license_key"])
    return d


@admin_app.post("/admin/licenses")
def create_license(body: CreateIn):
    key = "QMS-" + "-".join(secrets.token_hex(2).upper() for _ in range(5))
    features = list(dict.fromkeys(body.features)) if body.features else list(DEFAULT_FEATURES)
    t = now()
    exp = t + body.days * DAY
    with db() as con:
        con.execute(
            "INSERT INTO licenses(license_key,user_id,user_name,email,issued_at,expires_at,features)"
            " VALUES (?,?,?,?,?,?,?)",
            (key, body.user_id, body.user_name, body.email, t, exp, json.dumps(features)),
        )
        log(con, key, "create", f"{body.user_id} features={','.join(features)}")
    return {"license_key": key, "expires_at": exp}


@admin_app.get("/admin/licenses")
def list_licenses():
    with db() as con:
        return [admin_view(r) for r in con.execute("SELECT * FROM licenses ORDER BY issued_at")]


@admin_app.post("/admin/licenses/{key}/renew")
def renew(key: str, body: Optional[RenewIn] = None):
    """New term; unused time is kept. Resets the device-change counters."""
    key = norm_key(key)
    days = (body or RenewIn()).days
    t = now()
    with db() as con:
        row = get_existing(con, key)
        new_exp = max(t, row["expires_at"]) + days * DAY
        con.execute(
            "UPDATE licenses SET issued_at=?, expires_at=?, resets_used=0, extra_resets=0"
            " WHERE license_key=?",
            (t, new_exp, key),
        )
        log(con, key, "renew", str(new_exp))
    return {"license_key": key, "expires_at": new_exp}


@admin_app.post("/admin/licenses/{key}/revoke")
def revoke(key: str):
    key = norm_key(key)
    with db() as con:
        get_existing(con, key)
        con.execute("UPDATE licenses SET revoked=1 WHERE license_key=?", (key,))
        log(con, key, "revoke")
    return {"ok": True}


@admin_app.post("/admin/licenses/{key}/allow-reset")
def allow_reset(key: str):
    """Admin override: grant one more device change in the current term."""
    key = norm_key(key)
    with db() as con:
        get_existing(con, key)
        con.execute("UPDATE licenses SET extra_resets=extra_resets+1 WHERE license_key=?", (key,))
        log(con, key, "allow_reset")
    return {"ok": True}


@admin_app.get("/admin/licenses/{key}/audit")
def audit(key: str):
    key = norm_key(key)
    with db() as con:
        get_existing(con, key)
        rows = con.execute(
            "SELECT ts, event, detail FROM audit WHERE license_key=? ORDER BY id", (key,)
        )
        return [dict(r) for r in rows]
