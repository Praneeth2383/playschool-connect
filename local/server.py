"""Runs the school app's Lambdas on your computer against DynamoDB Local.

    docker run -d --name playschool-dynamo -p 8001:8000 amazon/dynamodb-local
    python3 local/server.py            # http://localhost:8010, seeds demo data on first run
    VITE_API_BASE=http://localhost:8010 npm run dev

Paths: /auth /users /curriculum /reports /gallery /lessons /notifications /school-ops,
plus /onethread/webhooks and /onethread/lookups/<name> for OneThread, and
POST /onethread/flush to retry events OneThread did not receive.

Nothing here talks to AWS. OneThread settings come from local/.env (see local/.env.example).
"""

import importlib
import json
import os
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

ROOT = Path(__file__).resolve().parent.parent
PORT = int(os.environ.get("PORT", "8010"))

# Point every boto3 client at DynamoDB Local before any Lambda module is imported.
os.environ.setdefault("AWS_ENDPOINT_URL_DYNAMODB", "http://localhost:8001")
os.environ.setdefault("AWS_ACCESS_KEY_ID", "local")
os.environ.setdefault("AWS_SECRET_ACCESS_KEY", "local")
os.environ.setdefault("AWS_REGION", "ap-south-1")
os.environ.setdefault("AWS_DEFAULT_REGION", "ap-south-1")

env_file = Path(__file__).with_name(".env")
if env_file.exists():
    for line in env_file.read_text().splitlines():
        if "=" in line and not line.lstrip().startswith("#"):
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip())

sys.path.insert(0, str(ROOT / "backend"))
import boto3  # noqa: E402

dynamodb = boto3.resource("dynamodb")
KEYS = {
    "Playschool_Users": "id",
    "Playschool_Students": "id",
    "Playschool_Classes": "id",
    "Playschool_Branches": "id",
    "Playschool_Curriculum": "classId",
    "Playschool_Lessons": "id",
    "Playschool_Reports": "id",
}


def ensure_tables():
    existing = set(dynamodb.meta.client.list_tables()["TableNames"])
    created = False
    for name, key in KEYS.items():
        if name in existing:
            continue
        dynamodb.create_table(
            TableName=name,
            KeySchema=[{"AttributeName": key, "KeyType": "HASH"}],
            AttributeDefinitions=[{"AttributeName": key, "AttributeType": "S"}],
            BillingMode="PAY_PER_REQUEST",
        ).wait_until_exists()
        created = True
    if created:
        seed()


def seed():
    data = json.loads((ROOT / "seed_data.json").read_text())
    rows = {
        "Playschool_Users": data.get("users", []),
        "Playschool_Students": data.get("students", []),
        "Playschool_Classes": data.get("classes", []),
        "Playschool_Branches": data.get("branches", []),
        "Playschool_Curriculum": data.get("curriculum", []),
        "Playschool_Lessons": data.get("lessonProgress", []) + data.get("lessonPlans", []),
        "Playschool_Reports": data.get("studentReports", []),
    }
    for table, items in rows.items():
        t = dynamodb.Table(table)
        for item in items:
            t.put_item(Item=json.loads(json.dumps(item), parse_float=str))
    print("Seeded demo data.")


ensure_tables()

ROUTES = {
    "/auth": "auth",
    "/users": "users",
    "/curriculum": "curriculum",
    "/reports": "reports",
    "/gallery": "gallery",
    "/lessons": "lessons",
    "/notifications": "notifications",
    "/school-ops": "school_ops",
}
_modules = {}


def handler_for(path):
    if path.startswith("/onethread/") and path != "/onethread/flush":
        name = "onethread_hooks"
    else:
        name = ROUTES.get(path.rstrip("/"))
    if not name:
        return None
    if name not in _modules:
        _modules[name] = importlib.import_module(name)
    return _modules[name].lambda_handler


class Handler(BaseHTTPRequestHandler):
    def _send(self, status, body, headers=None):
        payload = body.encode() if isinstance(body, str) else body
        self.send_response(status)
        merged = {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
        }
        merged.update(headers or {})
        for k, v in merged.items():
            self.send_header(k, v)
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def _handle(self):
        parts = urlsplit(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length).decode() if length else ""
        if parts.path == "/onethread/flush" and self.command == "POST":
            import onethread

            return self._send(200, json.dumps(onethread.flush_outbox()))
        fn = handler_for(parts.path)
        if not fn:
            return self._send(404, json.dumps({"error": "Not found"}))
        event = {
            "httpMethod": self.command,
            "path": parts.path,
            "rawPath": parts.path,
            "headers": dict(self.headers.items()),
            "queryStringParameters": dict(parse_qsl(parts.query)) or None,
            "body": raw,
            "isBase64Encoded": False,
        }
        try:
            res = fn(event, None) or {}
        except Exception as e:  # surface crashes instead of hanging the browser
            print("Handler error:", repr(e))
            return self._send(500, json.dumps({"error": "Handler crashed"}))
        body = res.get("body") or ""
        self._send(int(res.get("statusCode", 200)), body, res.get("headers"))

    do_GET = do_POST = do_OPTIONS = do_PUT = do_DELETE = _handle

    def log_message(self, fmt, *args):
        sys.stderr.write("%s %s\n" % (self.command, self.path.split("?")[0]))


if __name__ == "__main__":
    print(f"School app API on http://localhost:{PORT}")
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
