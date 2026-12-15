import { API_URLS } from "@/config/api";
import type { AttendanceRecord, FeeEntry } from "@/types";

/** Fees and attendance are saved by backend/school_ops.py when its URL is configured.
 * Without it the app keeps them in the browser, as before. */
export const schoolOpsEnabled = () => Boolean(API_URLS.schoolOps);

async function call<T>(action: string, payload: Record<string, unknown> = {}): Promise<T> {
  const res = await fetch(API_URLS.schoolOps, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, ...payload }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
  return body as T;
}

export const listFees = () => call<{ fees: FeeEntry[] }>("list_fees").then((r) => r.fees);
export const createFee = (fee: FeeEntry) => call<{ fee: FeeEntry }>("create_fee", { fee }).then((r) => r.fee);
export const markFeePaid = (id: string) => call<{ fee: FeeEntry }>("mark_fee_paid", { id }).then((r) => r.fee);
export const listAttendance = () =>
  call<{ attendance: AttendanceRecord[] }>("list_attendance").then((r) => r.attendance);
export const saveAttendance = (record: AttendanceRecord) =>
  call<{ record: AttendanceRecord }>("save_attendance", { record }).then((r) => r.record);
