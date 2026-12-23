"""Caller peer resolution and request signing (urllib / requests / httpx)."""

from __future__ import annotations

import json
import os
import time
import urllib.request
from dataclasses import dataclass
from typing import Dict, Mapping, Optional, Tuple
from urllib.parse import urlsplit, urlunsplit

from .protocol import HEADER, signature_header


@dataclass(frozen=True)
class PeerTarget:
    name: str
    url: str
    key: str


@dataclass(frozen=True)
class CallerConfig:
    caller: str
    peers: Mapping[str, Tuple[str, str]]  # name -> (url, key)


def caller_config_from_env(env: Optional[Mapping[str, str]] = None) -> Optional[CallerConfig]:
    src = os.environ if env is None else env
    raw = src.get("FREEWEAVE_MESH")
    if not raw:
        return None
    try:
        parsed = json.loads(raw)
        if not isinstance(parsed, dict) or not isinstance(parsed.get("caller"), str):
            return None
        peers_raw = parsed.get("peers")
        if not isinstance(peers_raw, dict):
            return None
        peers: Dict[str, Tuple[str, str]] = {}
        for name, item in peers_raw.items():
            if isinstance(name, str) and isinstance(item, dict) and isinstance(item.get("url"), str) and isinstance(item.get("key"), str):
                peers[name] = (item["url"], item["key"])
        return CallerConfig(caller=parsed["caller"], peers=peers)
    except Exception:
        return None


def _origin(url: str) -> Tuple[str, str]:
    u = urlsplit(url)
    scheme = u.scheme.lower()
    host = (u.hostname or "").lower()
    port = u.port
    if (scheme == "http" and port == 80) or (scheme == "https" and port == 443):
        port = None
    netloc = f"{host}:{port}" if port is not None else host
    return scheme, netloc


def resolve_peer(cfg: CallerConfig, url: str) -> Optional[PeerTarget]:
    """Resolve `http://api/users` by peer name or full origin match; None for non-peers."""
    u = urlsplit(url)
    hostname = (u.hostname or "").lower()
    named = [n for n in cfg.peers if n.lower() == hostname]
    name = hostname if hostname in named else (named[0] if len(named) == 1 else None)
    if name is not None and "." not in hostname and u.port is None:
        peer_url, key = cfg.peers[name]
        base = urlsplit(peer_url)
        path = u.path or "/"
        resolved = urlunsplit((base.scheme, base.netloc, path, u.query, ""))
        return PeerTarget(name=name, url=resolved, key=key)
    req_origin = _origin(url)
    for k, (peer_url, key) in cfg.peers.items():
        if _origin(peer_url) == req_origin:
            return PeerTarget(name=k, url=url, key=key)
    return None


def sign_headers(
    method: str,
    url: str,
    headers: Optional[Mapping[str, str]] = None,
    env: Optional[Mapping[str, str]] = None,
    now: Optional[float] = None,
) -> Tuple[str, Dict[str, str]]:
    """
    Resolve peer URL (if any) and return (target_url, headers_with_signature).
    Works cleanly with `requests`, `httpx`, or `urllib.request`.
    """
    out = dict(headers or {})
    cfg = caller_config_from_env(env)
    if cfg is None:
        return url, out
    peer = resolve_peer(cfg, url)
    if peer is None:
        return url, out
    # Drop any forged header (case-insensitive)
    for k in list(out.keys()):
        if k.lower() == HEADER:
            del out[k]
    u = urlsplit(peer.url)
    target = (u.path or "/") + (f"?{u.query}" if u.query else "")
    ts = int(time.time() if now is None else now)
    out["X-FreeWeave-Mesh"] = signature_header(
        key=peer.key,
        caller=cfg.caller,
        ts=ts,
        method=method,
        host=u.netloc,
        target=target,
        headers=(),
    )
    return peer.url, out


def mesh_fetch(
    url: str,
    *,
    method: str = "GET",
    headers: Optional[Mapping[str, str]] = None,
    data: Optional[bytes] = None,
    timeout: float = 30.0,
    env: Optional[Mapping[str, str]] = None,
    now: Optional[float] = None,
):
    """Send an HTTP request using urllib.request, resolving peers and signing mesh calls automatically."""
    target_url, signed_headers = sign_headers(method, url, headers=headers, env=env, now=now)
    req = urllib.request.Request(target_url, data=data, headers=signed_headers, method=method.upper())
    return urllib.request.urlopen(req, timeout=timeout)
