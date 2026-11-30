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
import binascii
import json
import os
import re
import stat
import sys
from pathlib import Path
from typing import Any, TextIO

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_ENV_PATH = REPO_ROOT / ".env"
ENV_ASSIGN_RE = re.compile(r"^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*)$")
HEX_32_RE = re.compile(r"^[0-9a-fA-F]{64}$")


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


def raw_public_bytes(pub: Ed25519PublicKey) -> bytes:
    return pub.public_bytes(
        encoding=serialization.Encoding.Raw,
        format=serialization.PublicFormat.Raw,
    )


def raw_public_b64(pub: Ed25519PublicKey) -> str:
    return base64.b64encode(raw_public_bytes(pub)).decode("ascii")


def pkcs8_private_b64(priv: Ed25519PrivateKey) -> str:
    der = priv.private_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    return base64.b64encode(der).decode("ascii")


def _strip_matching_quotes(val: str) -> str:
    s = val.strip()
    if len(s) >= 2 and ((s[0] == '"' and s[-1] == '"') or (s[0] == "'" and s[-1] == "'")):
        return s[1:-1]
    return s


def read_env_vars(env_path: Path) -> dict[str, str]:
    if not env_path.exists():
        return {}
    result: dict[str, str] = {}
    for line in env_path.read_text(encoding="utf-8").splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        m = ENV_ASSIGN_RE.match(line)
        if not m:
            continue
        key = m.group(2)
        val = _strip_matching_quotes(m.group(4))
        result[key] = val
    return result


def update_env_vars(env_path: Path, updates: dict[str, str]) -> None:
    env_path.parent.mkdir(parents=True, exist_ok=True)
    if env_path.exists():
        raw = env_path.read_text(encoding="utf-8")
        newline = "\r\n" if "\r\n" in raw else "\n"
        lines = raw.splitlines()
    else:
        newline = "\n"
        lines = []

    seen: set[str] = set()
    new_lines: list[str] = []
    for line in lines:
        m = ENV_ASSIGN_RE.match(line)
        if m and m.group(2) in updates:
            key = m.group(2)
            if key in seen:
                continue
            seen.add(key)
            prefix = m.group(1)
            new_lines.append(f"{prefix}{key}={updates[key]}")
        else:
            new_lines.append(line)

    for key, val in updates.items():
        if key not in seen:
            new_lines.append(f"{key}={val}")

    content = newline.join(new_lines) + newline
    env_path.write_text(content, encoding="utf-8")


def parse_private_key_material(raw: str) -> Ed25519PrivateKey:
    trimmed = raw.strip()
    if not trimmed:
        raise ValueError("Private key material is empty")

    if "BEGIN " in trimmed:
        normalized_pem = trimmed.replace("\\n", "\n")
        key = serialization.load_pem_private_key(normalized_pem.encode("utf-8"), password=None)
        if not isinstance(key, Ed25519PrivateKey):
            raise TypeError("Private key is not Ed25519")
        return key

    if HEX_32_RE.fullmatch(trimmed):
        return Ed25519PrivateKey.from_private_bytes(bytes.fromhex(trimmed))

    try:
        decoded = base64.b64decode(trimmed, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Private key is not valid PEM, 32-byte hex, or base64") from exc

    if len(decoded) == 48:
        key = serialization.load_der_private_key(decoded, password=None)
        if not isinstance(key, Ed25519PrivateKey):
            raise TypeError("Private key is not Ed25519")
        return key
    if len(decoded) == 32:
        return Ed25519PrivateKey.from_private_bytes(decoded)

    raise ValueError(
        f"Unsupported Ed25519 private key length ({len(decoded)} bytes; expected 48-byte PKCS8 DER or 32-byte raw)"
    )


def parse_public_key_material(raw: str) -> Ed25519PublicKey:
    trimmed = raw.strip()
    if not trimmed:
        raise ValueError("Public key material is empty")

    if "BEGIN " in trimmed:
        normalized_pem = trimmed.replace("\\n", "\n")
        key = serialization.load_pem_public_key(normalized_pem.encode("utf-8"))
        if not isinstance(key, Ed25519PublicKey):
            raise TypeError("Public key is not Ed25519")
        return key

    if HEX_32_RE.fullmatch(trimmed):
        return Ed25519PublicKey.from_public_bytes(bytes.fromhex(trimmed))

    try:
        decoded = base64.b64decode(trimmed, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("Public key is not valid base64, 32-byte hex, or PEM") from exc

    if len(decoded) != 32:
        raise ValueError(f"Unsupported Ed25519 public key length ({len(decoded)} bytes; expected 32)")
    return Ed25519PublicKey.from_public_bytes(decoded)


def resolve_private_key(private_key_arg: str | None, env_path: Path) -> Ed25519PrivateKey:
    if private_key_arg is not None:
        raw = Path(private_key_arg).read_text(encoding="utf-8")
        return parse_private_key_material(raw)

    env_vars = read_env_vars(env_path)
    priv_raw = env_vars.get("PATCH_PRIVATE_KEY", "").strip()
    if not priv_raw:
        raise ValueError(
            f"PATCH_PRIVATE_KEY is missing or empty in {env_path} (pass --private-key or run keygen)"
        )
    priv = parse_private_key_material(priv_raw)

    pub_raw = env_vars.get("PATCH_PUBLIC_KEY", "").strip()
    if pub_raw:
        expected_pub = parse_public_key_material(pub_raw)
        if raw_public_bytes(priv.public_key()) != raw_public_bytes(expected_pub):
            raise ValueError(
                f"PATCH_PUBLIC_KEY in {env_path} does not match public key derived from PATCH_PRIVATE_KEY"
            )
    return priv


def resolve_public_key(public_key_arg: str | None, env_path: Path) -> Ed25519PublicKey:
    if public_key_arg is not None:
        candidate_path = Path(public_key_arg)
        if candidate_path.is_file():
            return parse_public_key_material(candidate_path.read_text(encoding="utf-8"))
        return parse_public_key_material(public_key_arg)

    env_vars = read_env_vars(env_path)
    pub_raw = env_vars.get("PATCH_PUBLIC_KEY", "").strip()
    if not pub_raw:
        raise ValueError(
            f"PATCH_PUBLIC_KEY is missing or empty in {env_path} (pass --public-key or run keygen)"
        )
    return parse_public_key_material(pub_raw)


def print_muse_update_prompt(pub_b64: str, stream: TextIO) -> None:
    print("", file=stream)
    print("--- Muse Public Key Update Prompt (copy-paste to send to Muses) ---", file=stream)
    print(
        "Please update `PATCH_OWNER_PUBLIC_KEY` in your Secure Vault to the following Ed25519 public key (base64):",
        file=stream,
    )
    print("", file=stream)
    print(f"PATCH_OWNER_PUBLIC_KEY={pub_b64}", file=stream)
    print("", file=stream)
    print(
        "After updating, verify your relay patch daemon uses this key when verifying `relay_patches` manifests.",
        file=stream,
    )
    print("-------------------------------------------------------------------", file=stream)


def cmd_keygen(args: argparse.Namespace) -> int:
    env_path = Path(args.env_file)
    existing_env = read_env_vars(env_path)
    if existing_env.get("PATCH_PRIVATE_KEY", "").strip() and not args.force:
        print(
            f"Refusing to overwrite existing PATCH_PRIVATE_KEY in {env_path} (pass --force to overwrite)",
            file=sys.stderr,
        )
        return 1

    priv_path = Path(args.out_private) if args.out_private else None
    pub_path = Path(args.out_public) if args.out_public else None
    if priv_path and priv_path.exists() and not args.force:
        print(f"Refusing to overwrite existing private key file: {priv_path}", file=sys.stderr)
        return 1

    priv = Ed25519PrivateKey.generate()
    pub_b64 = raw_public_b64(priv.public_key())
    priv_b64 = pkcs8_private_b64(priv)

    update_env_vars(
        env_path,
        {
            "PATCH_PUBLIC_KEY": pub_b64,
            "PATCH_PRIVATE_KEY": priv_b64,
        },
    )
    print(f"Updated PATCH_PUBLIC_KEY and PATCH_PRIVATE_KEY in {env_path}")

    if priv_path:
        priv_path.parent.mkdir(parents=True, exist_ok=True)
        pem = priv.private_bytes(
            encoding=serialization.Encoding.PEM,
            format=serialization.PrivateFormat.PKCS8,
            encryption_algorithm=serialization.NoEncryption(),
        )
        priv_path.write_bytes(pem)
        os.chmod(priv_path, stat.S_IRUSR | stat.S_IWUSR)
        print(f"Wrote Ed25519 private key PEM: {priv_path} (0600)")

    if pub_path:
        pub_path.parent.mkdir(parents=True, exist_ok=True)
        pub_path.write_text(pub_b64 + "\n", encoding="utf-8")
        print(f"Wrote Ed25519 public key: {pub_path}")

    print(f"PATCH_PUBLIC_KEY={pub_b64}")
    print_muse_update_prompt(pub_b64, sys.stdout)
    return 0


def cmd_public(args: argparse.Namespace) -> int:
    try:
        priv = resolve_private_key(args.private_key, Path(args.env_file))
    except Exception as exc:
        print(f"Error loading private key: {exc}", file=sys.stderr)
        return 1
    pub_b64 = raw_public_b64(priv.public_key())
    print(pub_b64)
    print_muse_update_prompt(pub_b64, sys.stdout)
    return 0


def cmd_sign(args: argparse.Namespace) -> int:
    try:
        priv = resolve_private_key(args.private_key, Path(args.env_file))
    except Exception as exc:
        print(f"Error loading private key: {exc}", file=sys.stderr)
        return 1

    manifest = load_manifest_json(Path(args.manifest))
    sig = priv.sign(canonical_manifest_bytes(manifest))
    sig_b64 = base64.b64encode(sig).decode("ascii")
    payload = {"manifest": manifest, "signature": sig_b64}
    out = json.dumps(payload, indent=2, ensure_ascii=False)
    pub_b64 = raw_public_b64(priv.public_key())

    if args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(out + "\n", encoding="utf-8")
        print(f"Signed manifest written to {out_path}")
        print_muse_update_prompt(pub_b64, sys.stdout)
    else:
        print(out)
        print_muse_update_prompt(pub_b64, sys.stderr)
    return 0


def cmd_verify(args: argparse.Namespace) -> int:
    try:
        pub = resolve_public_key(args.public_key, Path(args.env_file))
    except Exception as exc:
        print(f"Error loading public key: {exc}", file=sys.stderr)
        return 1

    manifest = load_manifest_json(Path(args.manifest))
    try:
        sig_bytes = base64.b64decode(args.signature.strip(), validate=True)
        pub.verify(sig_bytes, canonical_manifest_bytes(manifest))
    except (InvalidSignature, binascii.Error, ValueError):
        print("INVALID SIGNATURE", file=sys.stderr)
        return 1
    print("OK")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Sign & verify relay_patches manifests (Ed25519).")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_gen = sub.add_parser("keygen", help="Generate Ed25519 owner keypair into .env")
    p_gen.add_argument("--env-file", default=str(DEFAULT_ENV_PATH), help="Path to .env file")
    p_gen.add_argument("--out-private", default=None, help="Optional path to also write PEM private key")
    p_gen.add_argument("--out-public", default=None, help="Optional path to also write base64 public key")
    p_gen.add_argument("--force", action="store_true")

    p_pub = sub.add_parser("public", help="Print base64 raw Ed25519 public key")
    p_pub.add_argument("--env-file", default=str(DEFAULT_ENV_PATH), help="Path to .env file")
    p_pub.add_argument("--private-key", default=None, help="Optional private key file (PEM/PKCS8/hex/b64)")

    p_sign = sub.add_parser("sign", help="Sign a manifest JSON file -> {manifest, signature}")
    p_sign.add_argument("--env-file", default=str(DEFAULT_ENV_PATH), help="Path to .env file")
    p_sign.add_argument("--private-key", default=None, help="Optional private key file (PEM/PKCS8/hex/b64)")
    p_sign.add_argument("--manifest", required=True)
    p_sign.add_argument("--out", help="Write signed JSON envelope to path")

    p_ver = sub.add_parser("verify", help="Verify a manifest JSON file + base64 signature")
    p_ver.add_argument("--env-file", default=str(DEFAULT_ENV_PATH), help="Path to .env file")
    p_ver.add_argument("--public-key", default=None, help="Optional base64/PEM/hex public key or file path")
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
