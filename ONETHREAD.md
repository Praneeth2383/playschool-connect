# OneThread connection and security fixes

This branch (`onethread-connect`) connects the school app to OneThread, which sends school
messages to parents on WhatsApp and answers their questions. It also fixes security problems.

## What changed

### Security (please read first)
- **Login is now required for every API call.** Logins now get a signed token
  (`backend/security.py`), and each Lambda checks it. Parents can only see their own children,
  can only edit their own profile, and can only mark notifications read. Admin-only actions
  (campuses, teachers, classes) refuse teachers.
- **Passwords are stored hashed** (PBKDF2). Existing plain-text passwords still work once and
  are replaced with a hash at that login, so nobody has to reset.
- Error messages no longer return internal error text.

### Saved on the server (were browser-only)
- Fees and attendance are saved by the new `backend/school_ops.py`. Attendance has a new
  "leave" status for absences the parent reported in advance.

### OneThread
- `backend/onethread.py` sends signed events to OneThread: new or changed parent and child,
  removed child, fee due, fee paid, announcement, absent child, new gallery album. If OneThread
  cannot be reached, events wait in `Playschool_OneThreadOutbox`; `POST /onethread/flush` (or a
  scheduled call to `onethread.flush_outbox()`) sends them later.
- `backend/onethread_hooks.py` receives what parents do on WhatsApp: leave requests (marked on
  the register, staff notified), STOP (WhatsApp turned off for that parent), fees paid online,
  and questions for the office. It also answers OneThread's lookups for a parent's question:
  fees, attendance, progress and today's activities.
- The Add Student form asks for the parent's WhatsApp number, message language, and consent.
  Nothing is sent to a parent without that consent.

## Running it on your computer

```bash
docker run -d --name playschool-dynamo -p 8001:8000 amazon/dynamodb-local
```

```bash
python3 local/server.py
```

```bash
VITE_API_BASE=http://localhost:8010 npm run dev
```

`local/server.py` runs every Lambda against local DynamoDB and loads the demo data the first
time. Settings go in `local/.env` (never commit it):

```
SESSION_SECRET=<32+ random characters>
ONETHREAD_EVENTS_URL=...
ONETHREAD_SCHOOL_KEY=...
ONETHREAD_SIGNING_SECRET=...
```

## Deploying to AWS (not done yet)
1. Set `SESSION_SECRET` on every Lambda (the same value on all). Without it nobody can log in.
2. Zip `security.py` with every Lambda, and `onethread.py` with users, notifications, gallery,
   school_ops and onethread_hooks (school_ops.py also goes with onethread_hooks).
3. Create Lambdas and API routes for `school_ops.py` (POST) and `onethread_hooks.py`
   (`POST /onethread/webhooks`, `POST /onethread/lookups/{name}`), and put the school_ops URL in
   `VITE_SCHOOL_OPS_URL`.
4. Set the three `ONETHREAD_*` values from the school's OneThread key.
5. Deploy the front end and the Lambdas together: the new front end sends the token, and the new
   Lambdas require it.
