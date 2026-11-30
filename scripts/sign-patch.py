#!/usr/bin/env python3
"""Owner Ed25519 keygen / signing / verification tool for relay_patches manifests.

Canonical serialization matches supabase/functions/_shared/patch.ts byte-for-byte:
- Sort object keys recursively
- Compact separators (",", ":")
- UTF-8 with ensure_ascii=False
- Strict integer-only JSON numbers (any float anywhere in the manifest is rejected)
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import stat
import sys
from pathlib import Path
from typing import Any

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)


def assert_no_floats(value: Any, path: str = "manifest") -> None:
    if isinstance(value, float):
        raise ValueError(f"{path} contains a float ({value!r}); only integer numbers are allowed")
    if isinstance(value, list):
        for idx, item in enumerate(value):
            assert_no_floats(item, f"{path}[{idx}]")
    elif isinstance(value, dict):
        for k, v in value.items():
            assert_no_floats(v, f"{path}.{k}")


def reject_float_constant(_: str) -> Any:
    raise ValueError("Manifest JSON contains non-finite float constant")


def reject_float_parse(raw: str) -> Any:
    raise ValueError(f"Manifest JSON contains float {raw!r}; only integers are allowed")


def load_manifest_json(path: Path) -> dict[str, Any]:
    raw_text = path.read_text(encoding="utf-8")
    obj = json.loads(
        raw_text,
        parse_float=reject_float_parse,
        parse_constant=reject_float_constant,
    )
    if not isinstance(obj, dict):
        raise ValueError("Manifest top-level JSON value must be an object")
    assert_no_floats(obj)
    return obj


def canonical_manifest_bytes(manifest: dict[str, Any]) -> bytes:
    assert_no_floats(manifest)
    canonical = json.dumps(
        manifest,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )
    return canonical.encode("utf-8")


def raw_public_b64(pub: Ed25519PublicKey) -> str:
    raw = pub.public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )
    return base64.b64encode(raw).decode("ascii")


def load_private_key(path: Path) -> Ed25519PrivateKey:
    key = serialization.load_pem_private_key(path.read_bytes(), password=None)
    if not isinstance(key, Ed25519PrivateKey):
        raise TypeError("Private key is not Ed25519")
    return key


def cmd_keygen(args: argparse.Namespace) -> int:
    priv_path = Path(args.out_private)
    pub_path = Path(args.out_public)
    if priv_path.exists() and not args.force:
        print(f"Refusing to overwrite existing private key: {priv_path}", file=sys.stderr)
        return 1

    priv_path.parent.mkdir(parents=True, exist_ok=True)
    pub_path.parent.mkdir(parents=True, exist_ok=True)

    priv = Ed25519PrivateKey.generate()
    pem = priv.private_bytes(
        encoding=serialization.Encoding.PEM,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    priv_path.write_bytes(pem)
    os.chmod(priv_path, stat.S_IRUSR | stat.S_IWUSR)

    pub_b64 = raw_public_b64(priv.public_key())
    pub_path.write_text(pub_b64 + "\n", encoding="utf-8")
    print(f"Generated Ed25519 private key: {priv_path} (0600)")
    print(f"PATCH_OWNER_PUBLIC_KEY={pub_b64}")
    return 0


def cmd_public(args: argparse.Namespace) -> int:
    priv = load_private_key(Path(args.private_key))
    print(raw_public_b64(priv.public_key()))
    return 0


def cmd_sign(args: argparse.Namespace) -> int:
    priv = load_private_key(Path(args.private_key))
    manifest = load_manifest_json(Path(args.manifest))
    sig = priv.sign(canonical_manifest_bytes(manifest))
    sig_b64 = base64.b64encode(sig).decode("ascii")
    payload = {"manifest": manifest, "signature": sig_b64}
    out = json.dumps(payload, indent=2, ensure_ascii=False)
    if args.out:
        Path(args.out).write_text(out + "\n", encoding="utf-8")
    else:
        print(out)
    return 0


def cmd_verify(args: argparse.Namespace) -> int:
    pub_bytes = base64.b64decode(args.public_key.strip())
    pub = Ed25519PublicKey.from_public_bytes(pub_bytes)
    manifest = load_manifest_json(Path(args.manifest))
    sig_bytes = base64.b64decode(args.signature.strip())
    try:
        pub.verify(sig_bytes, canonical_manifest_bytes(manifest))
    except InvalidSignature:
        print("INVALID SIGNATURE", file=sys.stderr)
        return 1
    print("OK")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Sign & verify relay_patches manifests (Ed25519).")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_gen = sub.add_parser("keygen", help="Generate Ed25519 owner keypair")
    p_gen.add_argument("--out-private", default="data/owner_patch_private.pem")
    p_gen.add_argument("--out-public", default="data/owner_patch_public.txt")
    p_gen.add_argument("--force", action="store_true")

    p_pub = sub.add_parser("public", help="Print base64 raw Ed25519 public key from PEM")
    p_pub.add_argument("--private-key", default="data/owner_patch_private.pem")

    p_sign = sub.add_parser("sign", help="Sign a manifest JSON file -> {manifest, signature}")
    p_sign.add_argument("--private-key", default="data/owner_patch_private.pem")
    p_sign.add_argument("--manifest", required=True)
    p_sign.add_argument("--out", help="Write signed JSON envelope to path")

    p_ver = sub.add_parser("verify", help="Verify a manifest JSON file + base64 signature")
    p_ver.add_argument("--public-key", required=True)
    p_ver.add_argument("--manifest", required=True)
    p_ver.add_argument("--signature", required=True)

    args = parser.parse_args()
    if args.cmd == "keygen":
        return cmd_keygen(args)
    if args.cmd == "public":
        return cmd_public(args)
    if args.cmd == "sign":
        return cmd_sign(args)
    if args.cmd == "verify":
        return cmd_verify(args)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
