# `freeweave-mesh` (Python)

Zero-dependency Python helper for FreeWeave private wiring (`X-FreeWeave-Mesh` v1). Uses only the Python standard library (Python 3.9+) and is verified against `packages/mesh/spec/mesh-v1.json`.

## Install or copy in

```bash
pip install ./packages/mesh/python
```

Or copy the `freeweave_mesh/` folder directly into your backend repository.

## Receiver middleware

### FastAPI / Starlette (ASGI)

```python
from fastapi import FastAPI, Request
from freeweave_mesh import MeshASGIMiddleware

app = FastAPI()
app.add_middleware(MeshASGIMiddleware)

@app.get("/orders")
def list_orders(request: Request):
    caller = request.scope.get("freeweave_caller")
    return {"caller": caller}
```

### Flask (WSGI)

```python
from flask import Flask, request
from freeweave_mesh import MeshWSGIMiddleware

app = Flask(__name__)
app.wsgi_app = MeshWSGIMiddleware(app.wsgi_app)

@app.get("/orders")
def list_orders():
    return {"caller": request.environ.get("freeweave.caller")}
```

### Django

Add `'freeweave_mesh.FreeWeaveMeshDjangoMiddleware'` as the first entry in `MIDDLEWARE`:

```python
MIDDLEWARE = [
    "freeweave_mesh.FreeWeaveMeshDjangoMiddleware",
    # ...
]
```

Verified requests have `request.freeweave_caller` set.

## Caller signing

```python
from freeweave_mesh import mesh_fetch, sign_headers

# Stdlib urllib
with mesh_fetch("http://api/users/42") as res:
    body = res.read()

# With requests or httpx
url, headers = sign_headers("POST", "http://api/orders", {"Content-Type": "application/json"})
```
