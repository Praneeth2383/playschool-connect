"""OneThread connector: sends school events to OneThread and checks requests coming back.

Off unless all three settings are present, so nothing changes for a school that has not
connected OneThread:

    ONETHREAD_EVENTS_URL      e.g. https://<project>.supabase.co/functions/v1/school-events
    ONETHREAD_SCHOOL_KEY      the key shown once in OneThread's School settings
    ONETHREAD_SIGNING_SECRET  the signing secret shown with it

Every request is signed: X-School-Signature = "sha256=" + hex HMAC-SHA256 of
"<timestamp>.<raw body>" with the signing secret. An event that cannot be delivered is kept
in the Playschool_OneThreadOutbox table and retried later with the same event_id, so
OneThread never applies it twice.
"""

import hashlib
import hmac
import json
import logging
import os
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone

import boto3

logger = logging.getLogger()

region = os.environ.get("AWS_REGION", "ap-south-2")
USERS_TABLE = "Playschool_Users"
dynamodb = boto3.resource("dynamodb", region_name=region)
OUTBOX_TABLE = "Playschool_OneThreadOutbox"
SIGNATURE_WINDOW_SECONDS = 300
MAX_TRIES = 20


def _settings():
    url = os.environ.get("ONETHREAD_EVENTS_URL", "").strip()
    key = os.environ.get("ONETHREAD_SCHOOL_KEY", "").strip()
    secret = os.environ.get("ONETHREAD_SIGNING_SECRET", "").strip()
    return (url, key, secret) if url and key and secret else None


def enabled():
    return _settings() is not None


def sign(raw, secret, timestamp):
    mac = hmac.new(secret.encode(), f"{timestamp}.{raw}".encode(), hashlib.sha256).hexdigest()
    return f"sha256={mac}"


def verify(raw, headers):
    """True when a request from OneThread carries a fresh, valid signature."""
    settings = _settings()
    if not settings:
        return False
    lower = {str(k).lower(): v for k, v in (headers or {}).items()}
    ts = str(lower.get("x-school-timestamp", ""))
    sig = str(lower.get("x-school-signature", ""))
    if not ts.isdigit() or abs(time.time() - int(ts)) > SIGNATURE_WINDOW_SECONDS:
        return False
    return hmac.compare_digest(sig, sign(raw, settings[2], int(ts)))


def _now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _post(raw):
    url, key, secret = _settings()
    at = int(time.time())
    req = urllib.request.Request(
        url,
        data=raw.encode(),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-School-Key": key,
            "X-School-Timestamp": str(at),
            "X-School-Signature": sign(raw, secret, at),
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=8) as res:
            return res.status, json.loads(res.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            body = json.loads(e.read() or b"{}")
        except Exception:
            body = {}
        return e.code, body


def _outbox():
    try:
        table = dynamodb.Table(OUTBOX_TABLE)
        table.table_status
        return table
    except Exception:
        table = dynamodb.create_table(
            TableName=OUTBOX_TABLE,
            KeySchema=[{"AttributeName": "id", "KeyType": "HASH"}],
            AttributeDefinitions=[{"AttributeName": "id", "AttributeType": "S"}],
            BillingMode="PAY_PER_REQUEST",
        )
        table.meta.client.get_waiter("table_exists").wait(TableName=OUTBOX_TABLE)
        return table


def _deliver(event_id, raw):
    """Returns 'sent', 'rejected' (OneThread refused it; retrying will not help) or 'retry'."""
    try:
        status, body = _post(raw)
    except Exception as e:  # network down, timeout
        logger.warning("OneThread unreachable for %s: %s", event_id, type(e).__name__)
        return "retry"
    if 200 <= status < 300:
        return "sent"
    if status in (400, 413, 422):
        logger.error("OneThread rejected %s (%s): %s", event_id, status, body.get("error"))
        return "rejected"
    return "retry"


def emit(event_type, data, event_id):
    """Send one event to OneThread. Never raises: a school save must not fail because
    OneThread is down. Undelivered events wait in the outbox for flush_outbox()."""
    if not enabled():
        return "off"
    raw = json.dumps(
        {"event_id": event_id, "type": event_type, "occurred_at": _now(), "data": data},
        separators=(",", ":"),
    )
    result = _deliver(event_id, raw)
    if result == "retry":
        try:
            _outbox().put_item(Item={"id": event_id, "raw": raw, "tries": 1, "state": "pending"})
        except Exception as e:
            logger.error("Could not keep %s for retry: %s", event_id, type(e).__name__)
    return result


def flush_outbox(limit=50):
    """Retry undelivered events. Run it on a schedule (e.g. EventBridge every 5 minutes)."""
    if not enabled():
        return {"sent": 0, "left": 0}
    table = _outbox()
    rows = [r for r in table.scan().get("Items", []) if r.get("state") == "pending"][:limit]
    sent = 0
    for row in rows:
        result = _deliver(row["id"], row["raw"])
        tries = int(row.get("tries", 1)) + 1
        if result == "sent":
            table.delete_item(Key={"id": row["id"]})
            sent += 1
        elif result == "rejected" or tries >= MAX_TRIES:
            table.update_item(
                Key={"id": row["id"]},
                UpdateExpression="SET #s = :s, tries = :t",
                ExpressionAttributeNames={"#s": "state"},
                ExpressionAttributeValues={":s": "failed", ":t": tries},
            )
        else:
            table.update_item(
                Key={"id": row["id"]},
                UpdateExpression="SET tries = :t",
                ExpressionAttributeValues={":t": tries},
            )
    return {"sent": sent, "left": len(rows) - sent}


# ---- Shapes for the events this app sends -------------------------------------------------


def phone_digits(value):
    """WhatsApp number with country code, digits only. A 10-digit Indian number gets 91."""
    digits = "".join(ch for ch in str(value or "") if ch.isdigit())
    if len(digits) == 10:
        digits = "91" + digits
    return digits if 10 <= len(digits) <= 15 else ""


def first_name(name):
    return (str(name or "").strip().split() or [""])[0][:60]


def parent_records(phone):
    """Every parent login with this WhatsApp number. The app keeps one login per campus, so a
    parent with children on two campuses has two records but is one person on WhatsApp."""
    digits = phone_digits(phone)
    if not digits:
        return []
    table = dynamodb.Table(USERS_TABLE)
    kwargs = {
        "FilterExpression": "phone = :p AND #r = :r",
        "ExpressionAttributeNames": {"#r": "role"},
        "ExpressionAttributeValues": {":p": digits, ":r": "parent"},
    }
    res = table.scan(**kwargs)
    items = res.get("Items", [])
    while "LastEvaluatedKey" in res:
        res = table.scan(ExclusiveStartKey=res["LastEvaluatedKey"], **kwargs)
        items.extend(res.get("Items", []))
    return sorted(items, key=lambda p: str(p["id"]))


def guardian_id_for(parent):
    """The id OneThread knows this parent by: the oldest login with the same number."""
    records = parent_records(parent.get("phone"))
    return str(records[0]["id"]) if records else str(parent["id"])


def roster_upsert(parent, student=None, cls=None):
    """roster.upsert for one parent, with one child when given. Skipped without a phone."""
    phone = phone_digits(parent.get("phone"))
    if not phone:
        return "no_phone"
    data = {
        "guardian_id": guardian_id_for(parent),
        "phone": phone,
        "guardian_first_name": first_name(parent.get("name")),
        "language": parent.get("language") if parent.get("language") in ("en", "ta") else "en",
        "opted_in": bool(parent.get("whatsappOptIn")),
    }
    if student and cls:
        data.update(
            {
                "child_id": student["id"],
                "child_first_name": first_name(student.get("name")),
                "class_id": cls["id"],
                "class_name": str(cls.get("name") or cls["id"])[:60],
            }
        )
    child = student["id"] if student else "none"
    return emit("roster.upsert", data, f"roster-{parent['id']}-{child}-{time.time_ns()}")
