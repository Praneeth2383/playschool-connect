"""Fees and attendance, saved in DynamoDB (they used to live only in the browser).

Actions: list_fees, create_fee, mark_fee_paid, list_attendance, save_attendance.
New fees, payments and absences are also sent to OneThread (see onethread.py).
"""

import json
import logging
import os
import time
from decimal import Decimal

import boto3

import security

import onethread

logger = logging.getLogger()
logger.setLevel(logging.INFO)

region = os.environ.get("AWS_REGION", "ap-south-2")
dynamodb = boto3.resource("dynamodb", region_name=region)

CORS_HEADERS = {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
}
FEE_STATUSES = ("pending", "paid", "overdue")
ATTENDANCE_STATUSES = ("present", "absent", "leave")


def ensure_table_exists(table_name, key_schema, attribute_definitions):
    try:
        table = dynamodb.Table(table_name)
        table.table_status
        return table
    except Exception:
        table = dynamodb.create_table(
            TableName=table_name,
            KeySchema=key_schema,
            AttributeDefinitions=attribute_definitions,
            BillingMode="PAY_PER_REQUEST",
        )
        table.meta.client.get_waiter("table_exists").wait(TableName=table_name)
        return table


fees_table = ensure_table_exists(
    "Playschool_Fees",
    [{"AttributeName": "id", "KeyType": "HASH"}],
    [{"AttributeName": "id", "AttributeType": "S"}],
)
attendance_table = ensure_table_exists(
    "Playschool_Attendance",
    [{"AttributeName": "id", "KeyType": "HASH"}],
    [{"AttributeName": "id", "AttributeType": "S"}],
)


def _json_default(value):
    if isinstance(value, Decimal):
        return int(value) if value % 1 == 0 else float(value)
    raise TypeError(f"Object of type {type(value).__name__} is not JSON serializable")


def _http_method(event):
    m = event.get("httpMethod")
    if m:
        return m
    ctx = event.get("requestContext") or {}
    return ((ctx.get("http") or {}).get("method") or "").upper()


def _body(event):
    raw = event.get("body") or "{}"
    return json.loads(raw if isinstance(raw, str) and raw.strip() else "{}")


def _ok(payload, status=200):
    return {"statusCode": status, "headers": CORS_HEADERS, "body": json.dumps(payload, default=_json_default)}


def _bad(message, status=400):
    return _ok({"error": message}, status)


def _scan(table):
    res = table.scan()
    items = res.get("Items", [])
    while "LastEvaluatedKey" in res:
        res = table.scan(ExclusiveStartKey=res["LastEvaluatedKey"])
        items.extend(res.get("Items", []))
    return items


# ---- Fees -------------------------------------------------------------------------------


def fee_due_event(fee):
    onethread.emit(
        "fee.due",
        {
            "fee_id": fee["id"],
            "child_id": fee["studentId"],
            # The app stores rupees; OneThread takes paise.
            "amount_minor": int(round(float(fee["amount"]) * 100)),
            "due_date": fee["dueDate"],
            "description": str(fee.get("description") or "")[:100],
        },
        f"fee-due-{fee['id']}",
    )


def list_fees(event):
    return _ok({"fees": _scan(fees_table)})


def create_fee(event):
    body = _body(event)
    fee = body.get("fee") if isinstance(body.get("fee"), dict) else body
    student_id = fee.get("studentId")
    due = str(fee.get("dueDate") or "")[:10]
    try:
        amount = Decimal(str(fee.get("amount")))
    except Exception:
        return _bad("amount must be a number")
    if not student_id or len(due) != 10 or amount <= 0:
        return _bad("studentId, a positive amount and dueDate (YYYY-MM-DD) are required")
    item = {
        "id": str(fee.get("id") or f"f{time.time_ns()}"),
        "studentId": str(student_id),
        "amount": amount,
        "dueDate": due,
        "status": fee.get("status") if fee.get("status") in FEE_STATUSES else "pending",
        "description": str(fee.get("description") or "")[:200],
    }
    fees_table.put_item(Item=item)
    if item["status"] != "paid":
        fee_due_event(item)
    return _ok({"fee": item}, 201)


def set_fee_paid(fee_id, tell_onethread=True):
    fee = fees_table.get_item(Key={"id": fee_id}).get("Item")
    if not fee:
        return None
    if fee.get("status") != "paid":
        fees_table.update_item(
            Key={"id": fee_id},
            UpdateExpression="SET #s = :p, paidAt = :t",
            ExpressionAttributeNames={"#s": "status"},
            ExpressionAttributeValues={":p": "paid", ":t": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())},
        )
        fee["status"] = "paid"
    if tell_onethread:
        onethread.emit("fee.paid", {"fee_id": fee_id}, f"fee-paid-{fee_id}")
    return fee


def mark_fee_paid(event):
    fee_id = _body(event).get("id")
    if not fee_id:
        return _bad("id is required")
    fee = set_fee_paid(str(fee_id))
    return _ok({"fee": fee}) if fee else _bad("Fee not found", 404)


# ---- Attendance -------------------------------------------------------------------------


def attendance_id(class_id, date):
    return f"{class_id}#{date}"


def list_attendance(event):
    return _ok({"attendance": _scan(attendance_table)})


def save_attendance(event):
    """Saves one class's register for one day. Newly absent children are reported."""
    body = _body(event)
    rec = body.get("record") if isinstance(body.get("record"), dict) else body
    class_id, date = rec.get("classId"), str(rec.get("date") or "")[:10]
    rows = rec.get("records")
    if not class_id or len(date) != 10 or not isinstance(rows, list):
        return _bad("classId, date and records are required")
    clean = [
        {"studentId": str(r["studentId"]), "status": r["status"]}
        for r in rows
        if isinstance(r, dict) and r.get("studentId") and r.get("status") in ATTENDANCE_STATUSES
    ]
    key = attendance_id(class_id, date)
    before = attendance_table.get_item(Key={"id": key}).get("Item") or {}
    was_absent = {r["studentId"] for r in before.get("records", []) if r.get("status") == "absent"}
    item = {"id": key, "classId": str(class_id), "date": date, "records": clean}
    attendance_table.put_item(Item=item)
    for r in clean:
        if r["status"] == "absent" and r["studentId"] not in was_absent:
            onethread.emit(
                "attendance.absent",
                {"child_id": r["studentId"], "date": date},
                f"absent-{r['studentId']}-{date}",
            )
    return _ok({"record": item})


def mark_leave(child_id, class_id, from_date, to_date):
    """A parent's confirmed leave (from OneThread) becomes 'leave' in the register."""
    from datetime import date, timedelta

    start, end = date.fromisoformat(from_date), date.fromisoformat(to_date)
    day = start
    while day <= end and (day - start).days <= 31:
        key = attendance_id(class_id, day.isoformat())
        item = attendance_table.get_item(Key={"id": key}).get("Item") or {
            "id": key,
            "classId": class_id,
            "date": day.isoformat(),
            "records": [],
        }
        records = [r for r in item.get("records", []) if r.get("studentId") != child_id]
        records.append({"studentId": child_id, "status": "leave"})
        item["records"] = records
        attendance_table.put_item(Item=item)
        day += timedelta(days=1)


ACTIONS = {
    "list_fees": list_fees,
    "create_fee": create_fee,
    "mark_fee_paid": mark_fee_paid,
    "list_attendance": list_attendance,
    "save_attendance": save_attendance,
}


def lambda_handler(event, context):
    if _http_method(event) == "OPTIONS":
        return {"statusCode": 200, "headers": CORS_HEADERS, "body": ""}
    action = (event.get("queryStringParameters") or {}).get("action")
    if not action:
        try:
            action = _body(event).get("action")
        except Exception:
            action = None
    claims, denied = security.check(event, action, CORS_HEADERS, parent_ok={'list_fees', 'list_attendance'}, admin_only=set())
    if denied:
        return denied

    handler = ACTIONS.get(action)
    if not handler:
        return _bad(f"Unknown action. Use: {', '.join(ACTIONS)}")
    try:
        return handler(event)
    except Exception as e:
        logger.error("school_ops %s failed: %s", action, e)
        return _bad("Request failed", 500)
