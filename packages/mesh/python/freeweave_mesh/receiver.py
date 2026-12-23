"""Receiver verification and path normalization matching @freeweave/mesh v1."""

from __future__ import annotations

import json
import logging
import os
import time
from dataclasses import dataclass, field
from typing import Callable, Dict, List, Mapping, Optional, Sequence, Tuple

from .protocol import (
    HEADER,
    PROBE_PATH,
    WINDOW_SECONDS,
    normalize_host,
    parse_header,
    verify_signature,
)

_logger = logging.getLogger("freeweave_mesh")


@dataclass(frozen=True)
class MeshConfig:
    mode: str = "off"  # "off" | "report" | "enforce"
    keys: Mapping[str, Sequence[str]] = field(default_factory=dict)
    public_paths: Tuple[str, ...] = ()
    log: Optional[Callable[[str], None]] = None
    now: Optional[Callable[[], float]] = None


@dataclass(frozen=True)
class Verdict:
    kind: str  # "public" | "signed" | "unsigned"
    caller: Optional[str] = None
    reason: Optional[str] = None


@dataclass(frozen=True)
class Decision:
    kind: str  # "pass" | "respond"
    caller: Optional[str] = None
    status: Optional[int] = None
    body: Optional[str] = None


def mesh_config_from_env(env: Optional[Mapping[str, str]] = None) -> MeshConfig:
    """Read FREEWEAVE_MESH_MODE, FREEWEAVE_MESH_KEYS, and FREEWEAVE_MESH_PUBLIC_PATHS."""
    src = os.environ if env is None else env
    raw_mode = src.get("FREEWEAVE_MESH_MODE")
    if not raw_mode:
        return MeshConfig(mode="off")
    mode = "report" if raw_mode == "report" else "enforce"
    keys: Dict[str, Tuple[str, ...]] = {}
    raw_keys = src.get("FREEWEAVE_MESH_KEYS")
    if raw_keys:
        try:
            parsed = json.loads(raw_keys)
            if isinstance(parsed, dict) and all(
                isinstance(k, str) and isinstance(v, list) and all(isinstance(x, str) for x in v)
                for k, v in parsed.items()
            ):
                keys = {k: tuple(v) for k, v in parsed.items()}
        except Exception:
            pass
    public_paths: Tuple[str, ...] = ()
    raw_public = src.get("FREEWEAVE_MESH_PUBLIC_PATHS")
    if raw_public:
        try:
            parsed_p = json.loads(raw_public)
            if isinstance(parsed_p, list) and all(isinstance(x, str) for x in parsed_p):
                public_paths = tuple(parsed_p)
        except Exception:
            pass
    return MeshConfig(mode=mode, keys=keys, public_paths=public_paths)


def _is_single_dot(seg: str) -> bool:
    return seg == "." or seg.lower() == "%2e"


def _is_double_dot(seg: str) -> bool:
    return seg.lower() in ("..", "%2e.", ".%2e", "%2e%2e")


def routed_path(target: str) -> str:
    """Resolve '.' and '..' (including %2e) segments and drop query/fragment, matching WHATWG URL."""
    path = target.split("#", 1)[0].split("?", 1)[0]
    if not path:
        return "/"
    if not path.startswith("/"):
        path = "/" + path
    segments = path.split("/")[1:]
    out: List[str] = []
    for idx, seg in enumerate(segments):
        is_last = idx == len(segments) - 1
        if _is_double_dot(seg):
            if out:
                out.pop()
            if is_last:
                out.append("")
        elif _is_single_dot(seg):
            if is_last:
                out.append("")
        else:
            out.append(seg)
    return "/" + "/".join(out)


def is_public(path: str, public_paths: Sequence[str]) -> bool:
    for p in public_paths:
        if p.endswith("/*"):
            if path.startswith(p[:-1]):
                return True
        elif path == p:
            return True
    return False


def verify_request(
    cfg: MeshConfig,
    method: str,
    host: str,
    target: str,
    get_header: Callable[[str], Optional[str]],
) -> Verdict:
    """Verify one incoming request against cfg."""
    path = routed_path(target)
    if path != PROBE_PATH and is_public(path, cfg.public_paths):
        return Verdict(kind="public")
    raw = get_header(HEADER)
    parsed = parse_header(raw)
    if parsed is None:
        return Verdict(kind="unsigned", reason="malformed signature" if raw else "no signature")
    now_sec = int((cfg.now or time.time)())
    if abs(now_sec - parsed.ts) > WINDOW_SECONDS:
        return Verdict(kind="unsigned", reason="stale signature")
    keys = cfg.keys.get(parsed.caller)
    if not keys:
        return Verdict(kind="unsigned", reason=f"unknown caller {parsed.caller}")
    norm_h = normalize_host(host)
    signed_headers = tuple((n, get_header(n) or "") for n in parsed.headers)
    for k in keys:
        if verify_signature(k, parsed, method, norm_h, target, signed_headers):
            return Verdict(kind="signed", caller=parsed.caller)
    return Verdict(kind="unsigned", reason=f"bad signature from {parsed.caller}")


def decide(
    cfg: MeshConfig,
    method: str,
    host: str,
    target: str,
    get_header: Callable[[str], Optional[str]],
) -> Decision:
    """Decide whether to let the request through or respond directly (401 / probe 204 / 200 report)."""
    if cfg.mode == "off":
        return Decision(kind="pass")
    v = verify_request(cfg, method, host, target, get_header)
    path = routed_path(target)
    is_probe = path == PROBE_PATH
    if v.kind == "public":
        return Decision(kind="pass")
    if v.kind == "signed":
        if is_probe:
            return Decision(kind="respond", status=204, body="")
        return Decision(kind="pass", caller=v.caller)
    if cfg.mode == "enforce":
        return Decision(kind="respond", status=401, body="unauthorized")
    if is_probe:
        return Decision(kind="respond", status=200, body="report")
    msg = f"freeweave-mesh: {v.reason}: {method.upper()} {path} (report mode, let through)"
    if cfg.log:
        cfg.log(msg)
    else:
        _logger.warning(msg)
    return Decision(kind="pass")
