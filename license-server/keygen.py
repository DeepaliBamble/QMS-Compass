"""Generate the Ed25519 key pair used to sign licences.

Run once:  python keygen.py [out_dir]
 - keys/private.pem  -> stays on the licence server ONLY (never ship it, never commit it)
 - keys/public.pem   -> embedded in the QMS Compass app (the PEM is also printed below)
"""
import os
import sys

from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ed25519


def main(out_dir: str = "keys") -> None:
    os.makedirs(out_dir, mode=0o700, exist_ok=True)
    priv_path = os.path.join(out_dir, "private.pem")
    if os.path.exists(priv_path):
        sys.exit(f"{priv_path} already exists - refusing to overwrite.")
    key = ed25519.Ed25519PrivateKey.generate()
    # O_EXCL + 0600 at creation: the private key is never world-readable, not even briefly.
    fd = os.open(priv_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as f:
        f.write(
            key.private_bytes(
                serialization.Encoding.PEM,
                serialization.PrivateFormat.PKCS8,
                serialization.NoEncryption(),
            )
        )
    os.chmod(priv_path, 0o600)
    public_pem = key.public_key().public_bytes(
        serialization.Encoding.PEM,
        serialization.PublicFormat.SubjectPublicKeyInfo,
    )
    with open(os.path.join(out_dir, "public.pem"), "wb") as f:
        f.write(public_pem)
    print(f"Created {out_dir}/private.pem (keep secret) and {out_dir}/public.pem")
    print("Embed this public key in the QMS Compass app (pair it with LICENSE_KEY_ID, default k1):\n")
    print(public_pem.decode("ascii"), end="")


if __name__ == "__main__":
    main(*sys.argv[1:2])
