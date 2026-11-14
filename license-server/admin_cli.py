"""Tiny admin helper (talks to admin_app, not the public API).

  export ADMIN_URL=http://127.0.0.1:8001 ADMIN_TOKEN=<32+ chars>
  python admin_cli.py create --user-id U001 --name "Asha" --email asha@example.com \
      [--days 365] [--features dmaic,annex1]
  python admin_cli.py list
  python admin_cli.py renew QMS-XXXX-XXXX-XXXX-XXXX-XXXX [--days 365]
  python admin_cli.py revoke QMS-XXXX-XXXX-XXXX-XXXX-XXXX
  python admin_cli.py allow-reset QMS-XXXX-XXXX-XXXX-XXXX-XXXX
  python admin_cli.py audit QMS-XXXX-XXXX-XXXX-XXXX-XXXX
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request

URL = os.environ.get("ADMIN_URL", "http://127.0.0.1:8001").rstrip("/")
TOKEN = os.environ.get("ADMIN_TOKEN", "").strip()


def call(method, path, body=None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        URL + path,
        data=data,
        method=method,
        headers={"Content-Type": "application/json", "X-Admin-Token": TOKEN},
    )
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        sys.exit(f"HTTP {e.code}: {e.read().decode(errors='replace')}")


def main():
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    c = sub.add_parser("create")
    c.add_argument("--user-id", required=True)
    c.add_argument("--name", default="")
    c.add_argument("--email", default="")
    c.add_argument("--days", type=int, default=365)
    c.add_argument("--features", help="comma-separated module ids (default: all modules)")
    sub.add_parser("list")
    for name in ("renew", "revoke", "allow-reset", "audit"):
        s = sub.add_parser(name)
        s.add_argument("key")
        if name == "renew":
            s.add_argument("--days", type=int, default=365)
    a = p.parse_args()

    if a.cmd == "create":
        body = {"user_id": a.user_id, "user_name": a.name, "email": a.email, "days": a.days}
        if a.features:
            body["features"] = [f.strip() for f in a.features.split(",") if f.strip()]
        out = call("POST", "/admin/licenses", body)
    elif a.cmd == "list":
        out = call("GET", "/admin/licenses")
    else:
        path = f"/admin/licenses/{urllib.parse.quote(a.key, safe='')}/{a.cmd}"
        if a.cmd == "audit":
            out = call("GET", path)
        else:
            out = call("POST", path, {"days": a.days} if a.cmd == "renew" else None)
    print(json.dumps(out, indent=2, ensure_ascii=False))


if __name__ == "__main__":
    main()
