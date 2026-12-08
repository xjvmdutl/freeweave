import os

from flask import Flask

app = Flask(__name__)


@app.get("/")
def root():
    return {"app": "flask", "greeting": os.environ.get("GREETING", "hello")}
