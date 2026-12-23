"""ASGI (FastAPI/Starlette), WSGI (Flask), and Django middleware for FreeWeave mesh."""

from __future__ import annotations

from http import HTTPStatus
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

from .receiver import MeshConfig, decide, mesh_config_from_env


class MeshASGIMiddleware:
    """ASGI 3 middleware for FastAPI / Starlette: `app.add_middleware(MeshASGIMiddleware)`."""

    def __init__(self, app: Any, config: Optional[MeshConfig] = None) -> None:
        self.app = app
        self.config = config

    async def __call__(self, scope: Dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        cfg = self.config if self.config is not None else mesh_config_from_env()
        raw_headers: Dict[str, List[str]] = {}
        for k, v in scope.get("headers") or ():
            name = k.decode("latin-1").lower()
            raw_headers.setdefault(name, []).append(v.decode("latin-1"))
        get_header = lambda n: ", ".join(raw_headers[n.lower()]) if n.lower() in raw_headers else None  # noqa: E731
        raw_path = scope.get("raw_path")
        path = raw_path.decode("latin-1") if isinstance(raw_path, (bytes, bytearray)) and raw_path else scope.get("path", "/")
        qs = scope.get("query_string") or b""
        query = qs.decode("latin-1") if isinstance(qs, (bytes, bytearray)) else str(qs)
        target = f"{path}?{query}" if query else path
        decision = decide(cfg, scope.get("method", "GET"), get_header("host") or "", target, get_header)
        if decision.kind == "respond":
            body = (decision.body or "").encode("utf-8")
            headers = [(b"content-type", b"text/plain")] if body else []
            await send({"type": "http.response.start", "status": decision.status or 401, "headers": headers})
            await send({"type": "http.response.body", "body": body})
            return
        if decision.caller:
            scope["freeweave_caller"] = decision.caller
            state = scope.get("state")
            if isinstance(state, dict):
                state["freeweave_caller"] = decision.caller
        await self.app(scope, receive, send)


class MeshWSGIMiddleware:
    """WSGI middleware for Flask / Gunicorn: `app.wsgi_app = MeshWSGIMiddleware(app.wsgi_app)`."""

    def __init__(self, app: Callable[..., Iterable[bytes]], config: Optional[MeshConfig] = None) -> None:
        self.app = app
        self.config = config

    def __call__(self, environ: Dict[str, Any], start_response: Callable[..., Any]) -> Iterable[bytes]:
        cfg = self.config if self.config is not None else mesh_config_from_env()
        method = str(environ.get("REQUEST_METHOD", "GET"))
        host = str(environ.get("HTTP_HOST") or environ.get("SERVER_NAME") or "")
        raw_uri = environ.get("RAW_URI") or environ.get("REQUEST_URI")
        if raw_uri:
            target = str(raw_uri)
        else:
            path = str(environ.get("PATH_INFO", "/"))
            qs = str(environ.get("QUERY_STRING", ""))
            target = f"{path}?{qs}" if qs else path

        def get_header(name: str) -> Optional[str]:
            key = name.lower()
            if key == "content-type":
                return environ.get("CONTENT_TYPE")
            if key == "content-length":
                return environ.get("CONTENT_LENGTH")
            return environ.get("HTTP_" + key.upper().replace("-", "_"))

        decision = decide(cfg, method, host, target, get_header)
        if decision.kind == "respond":
            status_code = decision.status or 401
            phrase = HTTPStatus(status_code).phrase
            body = (decision.body or "").encode("utf-8")
            headers: List[Tuple[str, str]] = [("Content-Type", "text/plain")] if body else []
            start_response(f"{status_code} {phrase}", headers)
            return [body] if body else []
        if decision.caller:
            environ["freeweave.caller"] = decision.caller
        return self.app(environ, start_response)


class FreeWeaveMeshDjangoMiddleware:
    """
    Django middleware: add `'freeweave_mesh.FreeWeaveMeshDjangoMiddleware'` first in `MIDDLEWARE`.
    Sets `request.freeweave_caller` on verified requests.
    """

    def __init__(self, get_response: Callable[[Any], Any], config: Optional[MeshConfig] = None) -> None:
        self.get_response = get_response
        self.config = config

    def __call__(self, request: Any) -> Any:
        cfg = self.config if self.config is not None else mesh_config_from_env()
        method = getattr(request, "method", "GET")
        headers_obj = getattr(request, "headers", None)
        meta = getattr(request, "META", {}) or {}

        def get_header(name: str) -> Optional[str]:
            if headers_obj is not None:
                val = headers_obj.get(name)
                if val is not None:
                    return str(val)
            return meta.get("HTTP_" + name.upper().replace("-", "_"))

        host = get_header("host") or ""
        target = request.get_full_path() if hasattr(request, "get_full_path") else getattr(request, "path", "/")
        decision = decide(cfg, method, host, target, get_header)
        if decision.kind == "respond":
            try:
                from django.http import HttpResponse  # type: ignore[import-not-found]

                return HttpResponse(
                    decision.body or "",
                    status=decision.status or 401,
                    content_type="text/plain" if decision.body else None,
                )
            except ImportError:
                return _SimpleResponse(status_code=decision.status or 401, content=(decision.body or "").encode("utf-8"))
        if decision.caller:
            request.freeweave_caller = decision.caller
        return self.get_response(request)


class _SimpleResponse:
    """Fallback response object when running Django middleware unit tests without Django installed."""

    def __init__(self, status_code: int, content: bytes) -> None:
        self.status_code = status_code
        self.content = content
