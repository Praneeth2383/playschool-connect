"""Requests from OneThread to the school app. Every request must carry OneThread's signature.

    POST /onethread/webhooks           what happened on WhatsApp (leave, STOP, payments, questions)
    POST /onethread/lookups/<name>     facts a parent asked about: fees, attendance, progress, activities

In OneThread's School settings, set the webhook URL to <this API>/onethread/webhooks and the
school app URL to <this API>.
"""

import json
import logging
import time
from decimal import Decimal


import onethread
import school_ops

logger = logging.getLogger()
logger.setLevel(logging.INFO)

dynamodb = onethread.dynamodb
users_table = dynamodb.Table("Playschool_Users")
students_table = dynamodb.Table("Playschool_Students")
lessons_table = dynamodb.Table("Playschool_Lessons")
curriculum_table = dynamodb.Table("Playschool_Curriculum")
notifications_table = dynamodb.Table("Playschool_Notifications")
inbox_table = school_ops.ensure_table_exists(
    "Playschool_OneThreadInbox",
    [{"AttributeName": "id", "KeyType": "HASH"}],
    [{"AttributeName": "id", "AttributeType": "S"}],
)
HEADERS = {"Content-Type": "application/json"}


def _reply(payload, status=200):
    def default(v):
        if isinstance(v, Decimal):
            return int(v) if v % 1 == 0 else float(v)
        raise TypeError(type(v).__name__)

    return {"statusCode": status, "headers": HEADERS, "body": json.dumps(payload, default=default)}


def _path(event):
    return event.get("rawPath") or event.get("path") or ""


def _raw_body(event):
    raw = event.get("body") or ""
    if event.get("isBase64Encoded"):
        import base64

        raw = base64.b64decode(raw).decode()
    return raw


def _today():
    return time.strftime("%Y-%m-%d", time.localtime())


def _notify(title, message, class_id=None, roles=("admin", "teacher")):
    item = {
        "id": f"ot{time.time_ns()}",
        "type": "attendance" if class_id else "announcement",
        "title": title[:120],
        "message": message[:500],
        "date": _today(),
        "read": False,
        "targetRoles": list(roles),
        "scope": "class" if class_id else "global",
    }
    if class_id:
        item["classId"] = class_id
    notifications_table.put_item(Item=item)


def _parent(guardian_id=None, phone=None):
    if guardian_id:
        p = users_table.get_item(Key={"id": str(guardian_id)}).get("Item")
        if p:
            return p
    digits = onethread.phone_digits(phone)
    if digits:
        hits = users_table.scan(
            FilterExpression="phone = :p", ExpressionAttributeValues={":p": digits}
        ).get("Items", [])
        return hits[0] if hits else None
    return None


# ---- Webhooks -----------------------------------------------------------------------------


def on_leave(data):
    child = students_table.get_item(Key={"id": str(data["child_id"])}).get("Item")
    if not child:
        return
    school_ops.mark_leave(child["id"], child["classId"], data["from_date"], data["to_date"])
    days = data["from_date"] if data["from_date"] == data["to_date"] else f"{data['from_date']} to {data['to_date']}"
    _notify(
        f"Leave: {child.get('name', 'Child')}",
        f"Parent reported on WhatsApp: {days}. Reason: {data.get('reason', '')}",
        class_id=child.get("classId"),
    )


def on_opted_out(data):
    parent = _parent(data.get("guardian_id"), data.get("phone"))
    if parent:
        # STOP covers the number, so every campus login that shares it stops too.
        for record in onethread.parent_records(parent.get("phone")) or [parent]:
            users_table.update_item(
                Key={"id": record["id"]},
                UpdateExpression="SET whatsappOptIn = :f",
                ExpressionAttributeValues={":f": False},
            )
        _notify("WhatsApp stopped", f"{parent.get('name', 'A parent')} replied STOP to school messages.", roles=("admin",))


def on_fee_paid(data):
    # Paid through WhatsApp: record it without echoing a fee.paid back to OneThread.
    school_ops.set_fee_paid(str(data["fee_id"]), tell_onethread=False)


def on_query(data):
    parent = _parent(data.get("guardian_id"), data.get("phone"))
    who = parent.get("name") if parent else f"+{data.get('phone', '')}"
    _notify(f"Question from {who}", str(data.get("text", "")), roles=("admin",))


WEBHOOKS = {
    "leave.requested": on_leave,
    "guardian.opted_out": on_opted_out,
    "fee.paid": on_fee_paid,
    "query.created": on_query,
    "message.status": lambda data: None,  # delivery receipts: nothing to show yet
}


def webhook(raw):
    body = json.loads(raw or "{}")
    delivery_id = str(body.get("delivery_id") or "")
    handler = WEBHOOKS.get(body.get("type"))
    if not delivery_id or not handler or not isinstance(body.get("data"), dict):
        return _reply({"error": "Unsupported webhook"}, 400)
    if "Item" in inbox_table.get_item(Key={"id": delivery_id}):
        return _reply({"ok": True, "duplicate": True})
    handler(body["data"])
    inbox_table.put_item(Item={"id": delivery_id, "type": body["type"], "at": int(time.time())})
    return _reply({"ok": True})


# ---- Lookups ------------------------------------------------------------------------------


def lookup_fees(req):
    child_id = str(req["child_id"])
    fees = [f for f in school_ops._scan(school_ops.fees_table) if f.get("studentId") == child_id]
    open_fees = [f for f in fees if f.get("status") != "paid"]
    if not fees:
        return {"child_id": child_id, "status": "none"}
    if not open_fees:
        return {"child_id": child_id, "status": "paid"}
    return {
        "child_id": child_id,
        "status": "pending",
        "amount_minor": int(sum(Decimal(str(f["amount"])) for f in open_fees) * 100),
        "due_date": min(str(f["dueDate"]) for f in open_fees),
    }


def lookup_attendance(req):
    child_id, date = str(req["child_id"]), str(req["date"])
    child = students_table.get_item(Key={"id": child_id}).get("Item")
    if not child:
        return None
    rec = school_ops.attendance_table.get_item(
        Key={"id": school_ops.attendance_id(child["classId"], date)}
    ).get("Item")
    status = next((r["status"] for r in (rec or {}).get("records", []) if r.get("studentId") == child_id), None)
    if not rec:
        return None  # register not taken yet: OneThread tells the parent the office will reply
    return {"child_id": child_id, "date": date, "status": status or "present"}


def _activity_names(class_id):
    cc = curriculum_table.get_item(Key={"classId": str(class_id)}).get("Item") or {}
    return {a["id"]: a.get("name", "") for s in cc.get("subjects", []) for a in s.get("activities", [])}


def lookup_progress(req):
    child_id = str(req["child_id"])
    child = students_table.get_item(Key={"id": child_id}).get("Item")
    if not child:
        return None
    done = [r for r in school_ops._scan(lessons_table) if r.get("studentId") == child_id and r.get("stage")]
    if not done:
        return None
    done.sort(key=lambda r: str(r.get("updatedAt", "")), reverse=True)
    names = _activity_names(child["classId"])
    words = {"presented": "was introduced to", "practiced": "is practising", "mastered": "has mastered"}
    parts = [f"{words.get(r['stage'], r['stage'])} {names.get(r['activityId'], 'an activity')}" for r in done[:2]]
    first = str(child.get("name", "")).split(" ")[0] or "Your child"
    return {"child_id": child_id, "note": f"{first} {' and '.join(parts)}."[:200]}


def lookup_activities(req):
    child_id, date = str(req["child_id"]), str(req["date"])
    child = students_table.get_item(Key={"id": child_id}).get("Item")
    if not child:
        return None
    plans = [
        r
        for r in school_ops._scan(lessons_table)
        if r.get("classId") == child["classId"] and r.get("date") == date and not r.get("stage")
    ]
    if not plans:
        return None
    names = _activity_names(child["classId"])
    acts = sorted({names.get(p.get("activityId"), "") for p in plans} - {""})
    if not acts:
        return None
    return {"child_id": child_id, "date": date, "summary": ("Today: " + ", ".join(acts))[:200]}


LOOKUPS = {
    "fees": lookup_fees,
    "attendance": lookup_attendance,
    "progress": lookup_progress,
    "activities": lookup_activities,
}


def lambda_handler(event, context):
    method = event.get("httpMethod") or ((event.get("requestContext") or {}).get("http") or {}).get("method")
    if str(method).upper() != "POST":
        return _reply({"error": "Method not allowed"}, 405)
    raw = _raw_body(event)
    if not onethread.verify(raw, event.get("headers") or {}):
        return _reply({"error": "Bad signature"}, 401)
    path = _path(event).rstrip("/")
    try:
        if path.endswith("/onethread/webhooks"):
            return webhook(raw)
        if "/onethread/lookups/" in path:
            fn = LOOKUPS.get(path.rsplit("/", 1)[-1])
            req = json.loads(raw or "{}")
            if not fn or not isinstance(req, dict) or not req.get("child_id"):
                return _reply({"error": "Unknown lookup"}, 404)
            answer = fn(req)
            return _reply(answer) if answer else _reply({"error": "No answer"}, 404)
        return _reply({"error": "Not found"}, 404)
    except Exception as e:
        logger.error("OneThread request failed: %s", type(e).__name__)
        return _reply({"error": "Temporary failure"}, 503)
