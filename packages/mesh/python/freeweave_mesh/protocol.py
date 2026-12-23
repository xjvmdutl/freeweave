"""FreeWeave private wiring (mesh) v1 protocol — zero-dependency Python stdlib implementation."""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
from dataclasses import dataclass
from typing import Optional, Sequence, Tuple

HEADER = "x-freeweave-mesh"
PROBE_PATH = "/__freeweave/mesh"
WINDOW_SECONDS = 60

_NAME_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_HEADER_NAME_RE = re.compile(r"^[a-z0-9-]+$")
_B64URL_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_TS_RE = re.compile(r"^\d{1,12}$")


@dataclass(frozen=True)
class ParsedHeader:
    caller: str
    ts: int
    headers: Tuple[str, ...]
    sig: bytes


def normalize_host(host: str) -> str:
    """'API.example:443' -> 'api.example'."""
    s = host.strip().lower()
    if s.endswith(":443"):
        return s[:-4]
    if s.endswith(":80"):
        return s[:-3]
    return s


def canonical(
    caller: str,
    ts: int,
    method: str,
    host: str,
    target: str,
    headers: Sequence[Tuple[str, str]] = (),
) -> str:
    """Exact UTF-8 string signed by HMAC-SHA256."""
    parts = [
        "v1",
        caller,
        str(ts),
        method.upper(),
        normalize_host(host),
        target,
        *(v for _, v in headers),
    ]
    return "\n".join(parts)


def to_base64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def from_base64url(s: str) -> bytes:
    pad = "=" * ((4 - len(s) % 4) % 4)
    return base64.urlsafe_b64decode(s + pad)


def signature_header(
    key: str,
    caller: str,
    ts: int,
    method: str,
    host: str,
    target: str,
    headers: Sequence[Tuple[str, str]] = (),
) -> str:
    """Build the X-FreeWeave-Mesh v1 header value."""
    if not _NAME_RE.match(caller):
        raise ValueError(f'mesh: invalid caller name "{caller}"')
    for name, _ in headers:
        if not _HEADER_NAME_RE.match(name):
            raise ValueError(f'mesh: invalid header name "{name}"')
    msg = canonical(caller, ts, method, host, target, headers).encode("utf-8")
    digest = hmac.new(from_base64url(key), msg, hashlib.sha256).digest()
    h = f";h={','.join(n for n, _ in headers)}" if headers else ""
    return f"v1;caller={caller};ts={ts}{h};sig={to_base64url(digest)}"


def parse_header(value: Optional[str]) -> Optional[ParsedHeader]:
    """Parse X-FreeWeave-Mesh strictly; return None if malformed."""
    if not value:
        return None
    parts = value.split(";")
    if parts[0] != "v1":
        return None
    fields: dict[str, str] = {}
    for p in parts[1:]:
        idx = p.find("=")
        if idx <= 0:
            return None
        k = p[:idx]
        if k in fields:
            return None
        fields[k] = p[idx + 1 :]
    for k in fields:
        if k not in ("caller", "ts", "sig", "h"):
            return None
    caller = fields.get("caller")
    ts_str = fields.get("ts")
    sig_str = fields.get("sig")
    if (
        not caller
        or not _NAME_RE.match(caller)
        or not ts_str
        or not _TS_RE.match(ts_str)
        or not sig_str
        or not _B64URL_RE.match(sig_str)
    ):
        return None
    h_str = fields.get("h")
    headers = () if h_str is None else tuple(h_str.split(","))
    if any(not _HEADER_NAME_RE.match(n) for n in headers):
        return None
    try:
        sig = from_base64url(sig_str)
    except Exception:
        return None
    return ParsedHeader(caller=caller, ts=int(ts_str), headers=headers, sig=sig)


def verify_signature(
    key: str,
    parsed: ParsedHeader,
    method: str,
    host: str,
    target: str,
    headers: Sequence[Tuple[str, str]] = (),
) -> bool:
    """Constant-time HMAC-SHA256 verification."""
    try:
        raw_key = from_base64url(key)
    except Exception:
        return False
    msg = canonical(parsed.caller, parsed.ts, method, host, target, headers).encode("utf-8")
    expected = hmac.new(raw_key, msg, hashlib.sha256).digest()
    return hmac.compare_digest(expected, parsed.sig)
