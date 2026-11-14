import base64
import hashlib
import json
import re
import sqlite3
from concurrent.futures import ThreadPoolExecutor

import pytest
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519
from fastapi.testclient import TestClient

import server

DAY = 86400
T0 = 1_800_000_000
TOKEN = "t" * 40
H = {"X-Admin-Token": TOKEN}
PAYLOAD_FIELDS = {
    "v", "kid", "license_id", "user_id", "user_name", "product", "features",
    "device_id", "issued_at", "expires_at", "lease_expires_at",
}


# ----------------------------------------------------------------- fixtures
@pytest.fixture(scope="session")
def keys(tmp_path_factory):
    d = tmp_path_factory.mktemp("srv")
    key = ed25519.Ed25519PrivateKey.generate()
    pem = d / "private.pem"
    pem.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    return {"pem": str(pem), "db": str(d / "licenses.db"), "public": key.public_key()}


@pytest.fixture()
def clock(monkeypatch, keys):
    """Patches server config for one test; returns the controllable clock."""
    monkeypatch.setattr(server, "DB_PATH", keys["db"])
    monkeypatch.setattr(server, "PRIVATE_KEY_PATH", keys["pem"])
    monkeypatch.setattr(server, "_private_key", None)
    monkeypatch.setattr(server, "ADMIN_TOKEN", TOKEN)
    monkeypatch.setattr(server, "LEASE_DAYS", 30)
    monkeypatch.setattr(server, "RATE_LIMIT_PER_IP", 0)  # disabled unless a test enables it
    monkeypatch.setattr(server, "RATE_LIMIT_PER_KEY", 0)
    server.reset_rate_limits()
    t = {"t": T0}
    monkeypatch.setattr(server, "now", lambda: t["t"])
    yield t
    server.reset_rate_limits()


@pytest.fixture()
def api(clock):
    return TestClient(server.public_app)


@pytest.fixture()
def adm(clock):
    return TestClient(server.admin_app)


# ----------------------------------------------------------------- helpers
def make(adm, user="U1", **kw):
    body = {"user_id": user, "user_name": "Asha", "email": "", **kw}
    r = adm.post("/admin/licenses", json=body, headers=H)
    assert r.status_code == 200, r.text
    return r.json()["license_key"]


def decode(lic):
    raw = base64.b64decode(lic["payload"], validate=True)
    return raw, json.loads(raw.decode("utf-8"))


def payload(resp):
    assert resp.status_code == 200, resp.text
    return decode(resp.json()["license"])[1]


def err(resp, status, code):
    assert resp.status_code == status, resp.text
    assert resp.json()["detail"]["code"] == code
    return resp.json()["detail"]["message"]


def activate(api, k, dev="D1", **kw):
    return api.post("/api/activate", json={"license_key": k, "device_id": dev, **kw})


def sync(api, k, dev="D1"):
    return api.post("/api/sync", json={"license_key": k, "device_id": dev})


def reset(api, k, dev, user="U1", **kw):
    return api.post("/api/device-reset", json={"license_key": k, "user_id": user, "new_device_id": dev, **kw})


# ----------------------------------------------------------------- licence file format
def test_activate_response_contract(api, adm, clock):
    k = make(adm)
    r = activate(api, k, app_version="1.2.3")
    assert r.status_code == 200
    body = r.json()
    assert set(body) == {"license", "server_time"} and body["server_time"] == T0
    lic = body["license"]
    assert set(lic) == {"kid", "payload", "signature"} and lic["kid"] == "k1"
    raw, p = decode(lic)
    assert set(p) == PAYLOAD_FIELDS
    assert p["v"] == 2 and p["kid"] == "k1" and p["product"] == "qms-compass"
    assert p["features"] == ["dmaic", "human-factor", "di-lifecycle", "annex1"]
    assert p["user_id"] == "U1" and p["user_name"] == "Asha" and p["device_id"] == "D1"
    assert p["license_id"] == hashlib.sha256(k.encode()).hexdigest()[:16]
    assert k.encode() not in raw and k.lower().encode() not in raw
    for f in ("issued_at", "expires_at", "lease_expires_at"):
        assert type(p[f]) is int
    assert p["issued_at"] == T0 and p["expires_at"] == T0 + 365 * DAY


def test_payload_is_standard_padded_base64(api, adm):
    for name in ("A", "AB", "ABC"):  # vary length so padding is exercised
        k = make(adm, user_name=name)
        lic = activate(api, k).json()["license"]
        assert len(lic["payload"]) % 4 == 0 and len(lic["signature"]) % 4 == 0
        assert re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", lic["payload"])
        base64.b64decode(lic["payload"], validate=True)


def test_signature_covers_exact_payload_bytes(api, adm, keys):
    k = make(adm)
    lic = activate(api, k).json()["license"]
    raw = base64.b64decode(lic["payload"])
    sig = base64.b64decode(lic["signature"])
    keys["public"].verify(sig, raw)  # raises if invalid
    with pytest.raises(InvalidSignature):
        keys["public"].verify(sig, raw.replace(b'"D1"', b'"D2"'))
    # a re-serialised payload (different bytes) must not be what was signed
    reser = json.dumps(json.loads(raw), separators=(", ", ": ")).encode()
    with pytest.raises(InvalidSignature):
        keys["public"].verify(sig, reser)


def test_non_ascii_user_name_round_trips(api, adm, keys):
    name = "Zoë Łukasz-Müller 東京 – नमस्ते"
    k = make(adm, user_name=name)
    lic = activate(api, k).json()["license"]
    raw, p = decode(lic)
    assert p["user_name"] == name
    assert name.encode("utf-8") in raw and b"\\u" not in raw  # raw UTF-8, not escaped
    keys["public"].verify(base64.b64decode(lic["signature"]), raw)


def test_custom_kid(api, adm, monkeypatch):
    monkeypatch.setattr(server, "KEY_ID", "k2")
    lic = activate(api, make(adm)).json()["license"]
    assert lic["kid"] == "k2" and decode(lic)[1]["kid"] == "k2"


def test_key_format_and_normalised_input(api, adm):
    k = make(adm)
    assert re.fullmatch(r"QMS-[0-9A-F]{4}(-[0-9A-F]{4}){4}", k)
    assert activate(api, f"  {k.lower()} ").status_code == 200


def test_features_from_admin(api, adm):
    k = make(adm, features=["annex1", "dmaic", "annex1"])
    assert payload(activate(api, k))["features"] == ["annex1", "dmaic"]
    r = adm.post("/admin/licenses", json={"user_id": "U", "features": ["Bad Id"]}, headers=H)
    assert r.status_code == 422
    r = adm.post("/admin/licenses", json={"user_id": "U", "features": []}, headers=H)
    assert r.status_code == 422


# ----------------------------------------------------------------- lease
def test_lease_is_lease_days_and_sync_renews_it(api, adm, clock):
    k = make(adm)
    p = payload(activate(api, k))
    assert p["lease_expires_at"] == T0 + 30 * DAY
    clock["t"] += 10 * DAY
    p = payload(sync(api, k))
    assert p["issued_at"] == clock["t"] and p["lease_expires_at"] == clock["t"] + 30 * DAY
    assert p["expires_at"] == T0 + 365 * DAY


def test_lease_days_configurable(api, adm, monkeypatch):
    monkeypatch.setattr(server, "LEASE_DAYS", 7)
    assert payload(activate(api, make(adm)))["lease_expires_at"] == T0 + 7 * DAY


def test_lease_capped_at_expiry(api, adm, clock):
    k = make(adm, days=10)
    p = payload(activate(api, k))
    assert p["lease_expires_at"] == p["expires_at"] == T0 + 10 * DAY


# ----------------------------------------------------------------- device binding
def test_first_activation_binds_device(api, adm):
    k = make(adm)
    assert payload(activate(api, k, "D1"))["device_id"] == "D1"
    assert activate(api, k, "D1").status_code == 200
    err(activate(api, k, "D2"), 409, "device_mismatch")
    err(sync(api, k, "D2"), 409, "device_mismatch")
    assert sync(api, k, "D1").status_code == 200


def test_sync_before_activation_is_device_mismatch(api, adm):
    err(sync(api, make(adm), "D1"), 409, "device_mismatch")


# ----------------------------------------------------------------- device reset
def test_reset_once_per_term_then_admin_override(api, adm):
    k = make(adm)
    activate(api, k, "D1")
    assert payload(reset(api, k, "D2"))["device_id"] == "D2"
    msg = err(reset(api, k, "D3"), 403, "reset_limit_reached")
    assert msg == "Device change limit reached, contact admin."
    err(sync(api, k, "D1"), 409, "device_mismatch")  # old device can no longer refresh
    assert reset(api, k, "D2").status_code == 200  # same device again is free
    assert adm.post(f"/admin/licenses/{k}/allow-reset", headers=H).status_code == 200
    assert payload(reset(api, k, "D3"))["device_id"] == "D3"
    err(reset(api, k, "D4"), 403, "reset_limit_reached")


def test_renewal_resets_counters_and_keeps_unused_time(api, adm, clock):
    k = make(adm)
    activate(api, k, "D1")
    reset(api, k, "D2")
    adm.post(f"/admin/licenses/{k}/allow-reset", headers=H)
    reset(api, k, "D3")
    err(reset(api, k, "D4"), 403, "reset_limit_reached")
    clock["t"] += 100 * DAY
    r = adm.post(f"/admin/licenses/{k}/renew", json={}, headers=H)
    assert r.json()["expires_at"] == T0 + 730 * DAY  # 265 unused days kept
    assert payload(reset(api, k, "D4"))["expires_at"] == T0 + 730 * DAY
    # extra_resets were cleared too: only the base allowance per renewed term
    err(reset(api, k, "D5"), 403, "reset_limit_reached")


def test_reset_on_unbound_licence_binds_without_using_allowance(api, adm):
    k = make(adm)
    assert payload(reset(api, k, "D1"))["device_id"] == "D1"
    assert reset(api, k, "D2").status_code == 200
    err(reset(api, k, "D3"), 403, "reset_limit_reached")


def test_reset_wrong_user(api, adm):
    k = make(adm)
    activate(api, k)
    err(reset(api, k, "D2", user="nope"), 403, "user_mismatch")


def test_reset_requires_email_on_file(api, adm):
    k = make(adm, email="Asha@Example.com")
    activate(api, k)
    err(reset(api, k, "D2"), 403, "user_mismatch")
    err(reset(api, k, "D2", email="other@example.com"), 403, "user_mismatch")
    err(reset(api, k, "D2", user="U2", email="asha@example.com"), 403, "user_mismatch")
    assert payload(reset(api, k, "D2", email="  ASHA@example.COM "))["device_id"] == "D2"


def test_reset_without_email_on_file_ignores_email(api, adm):
    k = make(adm)
    activate(api, k)
    assert reset(api, k, "D2", email="anything@example.com").status_code == 200


# ----------------------------------------------------------------- revoke / expiry
def test_revoke(api, adm):
    k = make(adm)
    activate(api, k)
    assert adm.post(f"/admin/licenses/{k}/revoke", headers=H).json() == {"ok": True}
    err(sync(api, k), 403, "revoked")
    err(activate(api, k), 403, "revoked")
    err(reset(api, k, "D2"), 403, "revoked")


def test_expiry_and_renewal(api, adm, clock):
    k = make(adm)
    activate(api, k)
    clock["t"] = T0 + 365 * DAY  # expires_at is exclusive
    err(sync(api, k), 403, "expired")
    err(activate(api, k), 403, "expired")
    err(reset(api, k, "D2"), 403, "expired")
    r = adm.post(f"/admin/licenses/{k}/renew", headers=H)  # no body -> 365 days
    assert r.json()["expires_at"] == clock["t"] + 365 * DAY
    assert sync(api, k).status_code == 200
    r = adm.post(f"/admin/licenses/{k}/renew", json={"days": 30}, headers=H)
    assert r.json()["expires_at"] == clock["t"] + 395 * DAY


def test_unknown_key(api, adm):
    k = "QMS-0000-0000-0000-0000-0000"
    err(activate(api, k), 404, "invalid_license")
    err(sync(api, k), 404, "invalid_license")
    err(reset(api, k, "D2"), 404, "invalid_license")
    for action in ("renew", "revoke", "allow-reset"):
        err(adm.post(f"/admin/licenses/{k}/{action}", headers=H), 404, "invalid_license")
    err(adm.get(f"/admin/licenses/{k}/audit", headers=H), 404, "invalid_license")


def test_validation_errors_are_422(api):
    assert api.post("/api/activate", json={"license_key": "X"}).status_code == 422
    assert api.post("/api/activate", json={"license_key": "X", "device_id": ""}).status_code == 422


# ----------------------------------------------------------------- rate limiting
def test_rate_limit_per_ip(api, adm, clock, monkeypatch):
    monkeypatch.setattr(server, "RATE_LIMIT_PER_IP", 3)
    k = make(adm)
    for _ in range(3):
        assert sync(api, k, "D?").status_code == 409
    r = activate(api, "QMS-OTHER")
    err(r, 429, "rate_limited")
    assert int(r.headers["Retry-After"]) >= 1
    other_ip = TestClient(server.public_app, client=("10.0.0.2", 1234))
    assert activate(other_ip, k).status_code == 200
    clock["t"] += 61
    assert activate(api, k).status_code == 200


def test_rate_limit_per_key(adm, clock, monkeypatch):
    monkeypatch.setattr(server, "RATE_LIMIT_PER_KEY", 2)
    k1, k2 = make(adm), make(adm)
    clients = [TestClient(server.public_app, client=(f"10.0.0.{i}", 1)) for i in range(4)]
    assert activate(clients[0], k1).status_code == 200
    assert sync(clients[1], k1).status_code == 200
    err(reset(clients[2], k1.lower(), "D9"), 429, "rate_limited")  # normalised key counts too
    assert activate(clients[3], k2).status_code == 200
    clock["t"] += 61
    assert sync(clients[2], k1).status_code == 200


def test_unknown_keys_get_no_key_bucket(api, monkeypatch):
    monkeypatch.setattr(server, "RATE_LIMIT_PER_KEY", 1)
    for i in range(5):
        err(activate(api, f"QMS-0000-0000-0000-0000-{i:04X}"), 404, "invalid_license")
    assert not any(scope == "key" for scope, _ in server._rl_counts)


def test_ipv6_clients_grouped_per_64(adm, monkeypatch):
    monkeypatch.setattr(server, "RATE_LIMIT_PER_IP", 1)
    k = make(adm)
    a = TestClient(server.public_app, client=("2001:db8:1:2::10", 1))
    b = TestClient(server.public_app, client=("2001:db8:1:2:ffff::1", 1))
    c = TestClient(server.public_app, client=("2001:db8:1:3::10", 1))
    assert activate(a, k).status_code == 200
    err(activate(b, k), 429, "rate_limited")  # same /64
    assert activate(c, k).status_code == 200
    # IPv4-mapped addresses from a dual-stack socket stay per IPv4 address
    d = TestClient(server.public_app, client=("::ffff:192.0.2.1", 1))
    e = TestClient(server.public_app, client=("::ffff:192.0.2.2", 1))
    assert activate(d, k).status_code == 200 and activate(e, k).status_code == 200
    err(activate(TestClient(server.public_app, client=("192.0.2.1", 1)), k), 429, "rate_limited")


def test_rate_limit_table_is_capped(api, adm, monkeypatch):
    monkeypatch.setattr(server, "RATE_LIMIT_PER_IP", 10)
    monkeypatch.setattr(server, "RATE_LIMIT_MAX_ENTRIES", 1)
    k = make(adm)
    assert activate(TestClient(server.public_app, client=("10.0.0.1", 1)), k).status_code == 200
    err(activate(TestClient(server.public_app, client=("10.0.0.2", 1)), k), 429, "rate_limited")
    assert list(server._rl_counts) == [("ip", "10.0.0.1")]  # new client refused, not added


def test_rate_limit_disabled_with_zero(api, adm):
    k = make(adm)
    for _ in range(30):
        assert activate(api, k).status_code == 200


def test_admin_api_not_rate_limited(adm, monkeypatch):
    monkeypatch.setattr(server, "RATE_LIMIT_PER_IP", 1)
    for _ in range(5):
        assert adm.get("/admin/licenses", headers=H).status_code == 200


# ----------------------------------------------------------------- admin auth / app split
@pytest.mark.parametrize("token", ["", "short", "x" * 31])
def test_weak_admin_token_disables_admin_api(adm, monkeypatch, token):
    monkeypatch.setattr(server, "ADMIN_TOKEN", token)
    for r in (
        adm.get("/admin/licenses", headers={"X-Admin-Token": token}),
        adm.post("/admin/licenses", json={"user_id": "U"}, headers={"X-Admin-Token": token}),
        adm.get("/anything"),
    ):
        assert err(r, 503, "admin_not_configured").startswith("Admin API disabled")


def test_admin_requires_correct_token(adm, monkeypatch):
    err(adm.post("/admin/licenses", json={"user_id": "x"}), 401, "unauthorized")
    err(adm.get("/admin/licenses", headers={"X-Admin-Token": TOKEN[:-1] + "u"}), 401, "unauthorized")
    err(adm.get("/admin/licenses", headers={"X-Admin-Token": TOKEN + "x"}), 401, "unauthorized")
    monkeypatch.setattr(server, "ADMIN_TOKEN", "x" * 32)
    assert adm.get("/admin/licenses", headers={"X-Admin-Token": "x" * 32}).status_code == 200


def test_apps_are_split(api, adm):
    assert server.app is server.public_app
    pub = {r.path for r in server.public_app.routes}
    adm_paths = {r.path for r in server.admin_app.routes}
    assert pub and all(p.startswith("/api/") for p in pub)
    assert adm_paths and all(p.startswith("/admin/") for p in adm_paths)
    assert api.post("/admin/licenses", json={"user_id": "U"}, headers=H).status_code == 404
    assert api.get("/admin/licenses", headers=H).status_code == 404
    assert api.get("/docs").status_code == 404
    k = make(adm)
    assert adm.post("/api/activate", json={"license_key": k, "device_id": "D"}, headers=H).status_code == 404


def test_admin_routes_normalise_key(api, adm):
    k = make(adm)
    activate(api, k)
    assert adm.post(f"/admin/licenses/{k.lower()}/revoke", headers=H).status_code == 200
    err(sync(api, k), 403, "revoked")
    assert len(adm.get(f"/admin/licenses/{k.lower()}/audit", headers=H).json()) == 3


def test_admin_list_and_audit(api, adm):
    k = make(adm, email="a@example.com", features=["annex1"])
    activate(api, k, "D1", app_version="0.9")
    reset(api, k, "D2", email="a@example.com")
    rows = {r["license_key"]: r for r in adm.get("/admin/licenses", headers=H).json()}
    row = rows[k]
    assert row["device_id"] == "D2" and row["features"] == ["annex1"] and row["resets_used"] == 1
    assert row["license_id"] == hashlib.sha256(k.encode()).hexdigest()[:16]
    events = [e["event"] for e in adm.get(f"/admin/licenses/{k}/audit", headers=H).json()]
    assert events == ["create", "bind", "device_reset"]


# ----------------------------------------------------------------- storage
def test_db_connections_are_closed(clock):
    with server.db() as con:
        con.execute("SELECT 1")
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        con.execute("SELECT 1")
    with pytest.raises(RuntimeError):
        with server.db() as con2:
            con2.execute("INSERT INTO audit(ts, license_key, event) VALUES (1, 'X', 'rollback-me')")
            raise RuntimeError
    with pytest.raises(sqlite3.ProgrammingError, match="closed"):
        con2.execute("SELECT 1")
    with server.db() as con3:
        assert con3.execute("SELECT COUNT(*) FROM audit WHERE event='rollback-me'").fetchone()[0] == 0


def test_concurrent_resets_allow_only_one_device_change(adm):
    k = make(adm)
    activate(TestClient(server.public_app), k, "D0")

    def attempt(i):
        return reset(TestClient(server.public_app), k, f"N{i}").status_code

    with ThreadPoolExecutor(max_workers=8) as pool:
        codes = sorted(pool.map(attempt, range(8)))
    assert codes == [200] + [403] * 7
    rows = {r["license_key"]: r for r in adm.get("/admin/licenses", headers=H).json()}
    assert rows[k]["resets_used"] == 1


def test_failed_request_writes_nothing(api, adm):
    k = make(adm)
    activate(api, k, "D1")
    reset(api, k, "D2")
    err(reset(api, k, "D3"), 403, "reset_limit_reached")
    rows = {r["license_key"]: r for r in adm.get("/admin/licenses", headers=H).json()}
    assert rows[k]["device_id"] == "D2" and rows[k]["resets_used"] == 1


def test_v1_database_is_migrated(api, adm, monkeypatch, tmp_path):
    path = tmp_path / "old.db"
    con = sqlite3.connect(path)
    con.execute(
        """CREATE TABLE licenses(license_key TEXT PRIMARY KEY, user_id TEXT NOT NULL,
        user_name TEXT, email TEXT, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        device_id TEXT, resets_used INTEGER NOT NULL DEFAULT 0,
        extra_resets INTEGER NOT NULL DEFAULT 0, revoked INTEGER NOT NULL DEFAULT 0)"""
    )
    con.execute(
        "INSERT INTO licenses(license_key,user_id,issued_at,expires_at) VALUES ('ENZ-AAAA-BBBB-CCCC','U1',?,?)",
        (T0, T0 + 365 * DAY),
    )
    con.commit()
    con.close()
    monkeypatch.setattr(server, "DB_PATH", str(path))
    p = payload(activate(api, "ENZ-AAAA-BBBB-CCCC"))
    assert p["features"] == server.DEFAULT_FEATURES and p["user_name"] == ""
    assert make(adm).startswith("QMS-")
