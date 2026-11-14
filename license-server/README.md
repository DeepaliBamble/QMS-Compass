# QMS Compass licence server

Small FastAPI service that issues Ed25519-signed licence files: one person + one device,
1-year term, one device change per term (admin can grant more), revocable, renewable.
Each file carries a short **lease** so a moved or revoked licence stops working offline
within `LEASE_DAYS`.

## Setup

```sh
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
.venv/bin/python keygen.py              # keys/private.pem (secret) + keys/public.pem, prints the public PEM
.venv/bin/python -m pytest -q           # tests
```

## Run

The public API and the admin API are separate ASGI apps in `server.py`:

```sh
# public client API (/api/*), exposed to the internet through an HTTPS reverse proxy
.venv/bin/uvicorn server:public_app --host 127.0.0.1 --port 8000 \
    --proxy-headers --forwarded-allow-ips 127.0.0.1

# admin API (/admin/*), never exposed publicly
ADMIN_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')" \
    .venv/bin/uvicorn server:admin_app --host 127.0.0.1 --port 8001

# admin CLI
export ADMIN_URL=http://127.0.0.1:8001 ADMIN_TOKEN=...
.venv/bin/python admin_cli.py create --user-id U001 --name "Asha" --email asha@example.com [--features dmaic,annex1]
.venv/bin/python admin_cli.py list | renew KEY [--days N] | revoke KEY | allow-reset KEY | audit KEY
```

`server:app` is an alias of `public_app`.

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `LICENSE_DB` | `licenses.db` | SQLite file |
| `LICENSE_PRIVATE_KEY` | `keys/private.pem` | Ed25519 signing key (PEM, PKCS8) |
| `LICENSE_KEY_ID` | `k1` | `kid` placed in every licence; bump it when rotating keys |
| `LEASE_DAYS` | `30` | lease length; the client must `/api/sync` before it runs out |
| `ADMIN_TOKEN` | (none) | admin API secret; under 32 characters means the admin API answers 503 to everything |
| `RATE_LIMIT_PER_IP` | `10` | `/api/*` requests per window per client IP (IPv6 per /64); `0` disables |
| `RATE_LIMIT_PER_KEY` | `10` | requests per window per existing licence key; `0` disables |
| `RATE_LIMIT_WINDOW` | `60` | window in seconds |
| `ADMIN_URL` | `http://127.0.0.1:8001` | used by `admin_cli.py` only |

## Licence file (what the app verifies)

`POST /api/activate`, `/api/sync`, `/api/device-reset` return
`{"license": {"kid", "payload", "signature"}, "server_time"}`.
`payload` is standard padded base64 of UTF-8 JSON bytes; `signature` is base64 Ed25519 over
**exactly those decoded bytes**. The client must verify the bytes first and only then parse
them. Never re-serialise the JSON. Payload fields: `v` (2), `kid`, `license_id`
(first 16 hex chars of sha256 of the key), `user_id`, `user_name`, `product` (`qms-compass`),
`features`, `device_id`, `issued_at` (when this file was signed), `expires_at`,
`lease_expires_at`. All times are integer unix seconds. The app should refuse to run when
the local clock is past `lease_expires_at` or earlier than `issued_at` (allow a few minutes of clock skew).
Errors are `{"detail": {"code", "message"}}`.

## Deploy notes

- **HTTPS only.** Terminate TLS at a reverse proxy (Caddy or nginx) and keep uvicorn on
  localhost. Pass `--proxy-headers --forwarded-allow-ips <proxy IP>` and trust only that
  proxy (never `*`). Otherwise every client shares the proxy's IP, or a client can fake
  its IP and get around the rate limit.
- **Keep the admin app private.** Bind it to localhost or a VPN, or reach it over an SSH
  tunnel. It has its own port so the proxy never routes `/admin` to it.
- **The private key never leaves the server.** Keep it at `chmod 600`, out of git (see
  `.gitignore`) and out of backups that leave your control. Only `public.pem` goes into the
  app. To rotate keys, generate a new pair, set a new `LICENSE_KEY_ID`, and ship an app
  version that trusts both kids until every client has synced.
- **Back up the DB** regularly with
  `sqlite3 licenses.db ".backup 'backup-$(date +%F).db'"`. This is safe while the server
  is running. Losing the DB means losing every device binding and reset counter.
- Rate limits are kept in memory, per process. Each uvicorn worker has its own counters,
  so N workers allow N times the limit. The SQLite writes themselves are safe across
  workers and across the two apps.
