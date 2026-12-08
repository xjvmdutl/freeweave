# Render native runtimes

Three tiny backends that Render builds from this repository without a Dockerfile: FastAPI and Flask on
`runtime: python`, Express on `runtime: node`. Each answers `GET /` with JSON that echoes `GREETING`.

Render builds from Git, so `path` is the directory in the repository, and the stack file sits at the
repository root (FreeWeave reads `path` relative to it to work out the build and start commands):

```yaml
project: fw-native
usage: personal
regionHint: ap-northeast
components:
  api:
    layer: backend
    runtime: python                       # or node for ./examples/render-native/express
    repo: https://github.com/xjvmdutl/freeweave
    path: ./examples/render-native/fastapi
    pin: render
    env:
      GREETING: hi from FreeWeave
```

FastAPI starts with `uvicorn main:app --host 0.0.0.0 --port $PORT`, Flask with
`gunicorn app:app --bind 0.0.0.0:$PORT`, Express with `npm start` after `npm ci`.
