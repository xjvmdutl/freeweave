import os

from fastapi import FastAPI

app = FastAPI()


@app.get("/")
def root():
    return {"app": "fastapi", "greeting": os.environ.get("GREETING", "hello")}
