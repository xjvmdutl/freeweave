# Render native runtimes

Tiny backends that Render builds from this repository without a Dockerfile. Each answers `GET /` with JSON
that echoes `GREETING`.

| Directory | Runtime | Build | Start |
| --- | --- | --- | --- |
| `fastapi` | `python` | `pip install -r requirements.txt` | `uvicorn main:app --host 0.0.0.0 --port $PORT` |
| `fastapi-uv` | `python` | `uv sync --frozen` | `uv run uvicorn main:app --host 0.0.0.0 --port $PORT` |
| `flask` | `python` | `pip install -r requirements.txt` | `gunicorn app:app --bind 0.0.0.0:$PORT` |
| `flask-poetry` | `python` | `poetry install --no-root` | `poetry run gunicorn app:app --bind 0.0.0.0:$PORT` |
| `django` | `python` | `pip install -r requirements.txt` | `gunicorn mysite.wsgi --bind 0.0.0.0:$PORT` |
| `express` | `node` | `npm ci` | `npm start` |

Each one was deployed to a Render free web service with `freeweave up` on 2026-12-08 and answered. Commands
FreeWeave derived are in the table.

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

Keep one stack per directory: FreeWeave's state (`.freeweave/state.json`) belongs to the directory and records
one project, so `up` refuses a second project there until the first is deleted with `down`.
