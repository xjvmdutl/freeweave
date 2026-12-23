"""Conformance and middleware tests for freeweave_mesh against packages/mesh/spec/mesh-v1.json."""

from __future__ import annotations

import asyncio
import json
import sys
import unittest
from pathlib import Path
from typing import Any, Dict, List

ROOT = Path(__file__).resolve().parent.parent
SPEC_PATH = ROOT.parent / "spec" / "mesh-v1.json"
sys.path.insert(0, str(ROOT))

from freeweave_mesh import (  # noqa: E402
    CallerConfig,
    FreeWeaveMeshDjangoMiddleware,
    HEADER,
    MeshASGIMiddleware,
    MeshConfig,
    MeshWSGIMiddleware,
    canonical,
    decide,
    is_public,
    mesh_config_from_env,
    parse_header,
    resolve_peer,
    routed_path,
    sign_headers,
    signature_header,
    verify_request,
)


class MeshConformanceTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.spec = json.loads(SPEC_PATH.read_text(encoding="utf-8"))

    def test_signing_vectors(self) -> None:
        key = self.spec["key"]
        for c in self.spec["cases"]:
            headers = [tuple(h) for h in c["headers"]]
            with self.subTest(c["name"]):
                self.assertEqual(
                    canonical(c["caller"], c["ts"], c["method"], c["host"], c["target"], headers),
                    c["canonical"],
                )
                self.assertEqual(
                    signature_header(key, c["caller"], c["ts"], c["method"], c["host"], c["target"], headers),
                    c["header"],
                )

    def test_invalid_headers_rejected(self) -> None:
        for bad in self.spec["parseInvalid"]:
            with self.subTest(bad=bad):
                self.assertIsNone(parse_header(bad))

    def test_public_paths_and_normalization(self) -> None:
        for c in self.spec["publicPathCases"]:
            with self.subTest(c["name"]):
                rp = routed_path(c["target"])
                self.assertEqual(rp, c["routedPath"])
                self.assertEqual(is_public(rp, c["publicPaths"]), c["public"])

    def test_receiver_decisions(self) -> None:
        for c in self.spec["verifyCases"]:
            with self.subTest(c["name"]):
                logs: List[str] = []
                cfg = MeshConfig(
                    mode=c["mode"],
                    keys=c["keys"],
                    public_paths=tuple(c["publicPaths"]),
                    now=lambda t=c["now"]: float(t),
                    log=logs.append,
                )
                hdr = c["header"]
                decision = decide(cfg, c["method"], c["host"], c["target"], lambda n, h=hdr: h if n == HEADER else None)
                exp = c["expected"]
                self.assertEqual(decision.kind, exp["kind"])
                if exp["kind"] == "pass":
                    self.assertEqual(decision.caller, exp.get("caller"))
                else:
                    self.assertEqual(decision.status, exp["status"])
                    self.assertEqual(decision.body, exp["body"])

    def test_config_from_env_fails_closed(self) -> None:
        self.assertEqual(mesh_config_from_env({}).mode, "off")
        broken = mesh_config_from_env({"FREEWEAVE_MESH_MODE": "enforce", "FREEWEAVE_MESH_KEYS": "not-json"})
        self.assertEqual(broken.mode, "enforce")
        self.assertEqual(broken.keys, {})
        self.assertEqual(mesh_config_from_env({"FREEWEAVE_MESH_MODE": "weird"}).mode, "enforce")

    def test_caller_resolution_and_signing(self) -> None:
        key = self.spec["key"]
        cfg = CallerConfig(caller="worker", peers={"api": ("https://api-x.onrender.com", key)})
        peer = resolve_peer(cfg, "http://api/users?x=1")
        self.assertIsNotNone(peer)
        assert peer is not None
        self.assertEqual(peer.url, "https://api-x.onrender.com/users?x=1")
        self.assertIsNone(resolve_peer(cfg, "https://example.com/a"))

        env = {"FREEWEAVE_MESH": json.dumps({"caller": "worker", "peers": {"api": {"url": "https://api-x.onrender.com", "key": key}}})}
        url, hdrs = sign_headers("POST", "http://api/orders?id=1", {"X-FreeWeave-Mesh": "forged", "Accept": "application/json"}, env=env, now=1765180800)
        self.assertEqual(url, "https://api-x.onrender.com/orders?id=1")
        self.assertEqual(hdrs["Accept"], "application/json")
        v = verify_request(
            MeshConfig(mode="enforce", keys={"worker": [key]}, now=lambda: 1765180800.0),
            "POST",
            "api-x.onrender.com",
            "/orders?id=1",
            lambda n: hdrs.get("X-FreeWeave-Mesh") if n == HEADER else None,
        )
        self.assertEqual(v.kind, "signed")
        self.assertEqual(v.caller, "worker")

    def test_asgi_wsgi_django_middlewares(self) -> None:
        key = self.spec["key"]
        cfg = MeshConfig(mode="enforce", keys={"web": [key]}, public_paths=("/health",), now=lambda: 1765180800.0)
        sig = signature_header(key, "web", 1765180800, "GET", "api.example", "/orders?a=1")

        # 1. ASGI (FastAPI / Starlette)
        async def asgi_app(scope: Dict[str, Any], receive: Any, send: Any) -> None:
            await send({"type": "http.response.start", "status": 200, "headers": []})
            await send({"type": "http.response.body", "body": f"caller={scope.get('freeweave_caller')}".encode()})

        asgi_mw = MeshASGIMiddleware(asgi_app, config=cfg)

        async def run_asgi(raw_path: bytes, qs: bytes, headers: list[tuple[bytes, bytes]]) -> tuple[int, bytes]:
            msgs: List[Dict[str, Any]] = []
            scope = {"type": "http", "method": "GET", "path": raw_path.decode(), "raw_path": raw_path, "query_string": qs, "headers": headers}
            await asgi_mw(scope, None, lambda m: msgs.append(m) or asyncio.sleep(0))
            return msgs[0]["status"], msgs[1]["body"]

        st, body = asyncio.run(run_asgi(b"/orders", b"a=1", [(b"host", b"api.example")]))
        self.assertEqual((st, body), (401, b"unauthorized"))
        st, body = asyncio.run(run_asgi(b"/orders", b"a=1", [(b"host", b"api.example"), (b"x-freeweave-mesh", sig.encode())]))
        self.assertEqual((st, body), (200, b"caller=web"))
        st, _ = asyncio.run(run_asgi(b"/health/../admin", b"", [(b"host", b"api.example")]))
        self.assertEqual(st, 401)
        st, _ = asyncio.run(run_asgi(b"/health", b"", [(b"host", b"api.example")]))
        self.assertEqual(st, 200)

        # 2. WSGI (Flask)
        def wsgi_app(environ: Dict[str, Any], start_response: Any) -> list[bytes]:
            start_response("200 OK", [])
            return [f"caller={environ.get('freeweave.caller')}".encode()]

        wsgi_mw = MeshWSGIMiddleware(wsgi_app, config=cfg)
        captured: List[str] = []
        body_bytes = b"".join(wsgi_mw({"REQUEST_METHOD": "GET", "HTTP_HOST": "api.example", "PATH_INFO": "/orders", "QUERY_STRING": "a=1"}, lambda s, h: captured.append(s)))
        self.assertTrue(captured[-1].startswith("401"))
        self.assertEqual(body_bytes, b"unauthorized")
        body_bytes = b"".join(
            wsgi_mw(
                {"REQUEST_METHOD": "GET", "HTTP_HOST": "api.example", "PATH_INFO": "/orders", "QUERY_STRING": "a=1", "HTTP_X_FREEWEAVE_MESH": sig},
                lambda s, h: captured.append(s),
            )
        )
        self.assertTrue(captured[-1].startswith("200"))
        self.assertEqual(body_bytes, b"caller=web")

        # 3. Django
        class FakeRequest:
            def __init__(self, target: str, headers: Dict[str, str]) -> None:
                self.method = "GET"
                self.headers = headers
                self.META: Dict[str, str] = {}
                self._target = target
                self.freeweave_caller = None

            def get_full_path(self) -> str:
                return self._target

        django_mw = FreeWeaveMeshDjangoMiddleware(lambda req: ("ok", req.freeweave_caller), config=cfg)
        blocked = django_mw(FakeRequest("/orders?a=1", {"host": "api.example"}))
        self.assertEqual(blocked.status_code, 401)
        allowed = django_mw(FakeRequest("/orders?a=1", {"host": "api.example", "x-freeweave-mesh": sig}))
        self.assertEqual(allowed, ("ok", "web"))


if __name__ == "__main__":
    unittest.main()
