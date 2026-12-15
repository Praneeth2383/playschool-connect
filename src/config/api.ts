const LIVE_URLS = {
  auth: "https://lecw7brtgb.execute-api.ap-south-1.amazonaws.com/default/auth",
  users: "https://lecw7brtgb.execute-api.ap-south-1.amazonaws.com/default/users",
  curriculum: "https://lecw7brtgb.execute-api.ap-south-1.amazonaws.com/default/circullam",
  reports: "https://lecw7brtgb.execute-api.ap-south-1.amazonaws.com/default/reports",
  seed: "https://lecw7brtgb.execute-api.ap-south-1.amazonaws.com/default/seed_data",
  gallery: "https://lecw7brtgb.execute-api.ap-south-1.amazonaws.com/default/gallery",
  lessons: "https://lecw7brtgb.execute-api.ap-south-1.amazonaws.com/default/lessons",
  notifications: "https://lecw7brtgb.execute-api.ap-south-1.amazonaws.com/default/notification",
};

/** Set VITE_API_BASE (e.g. http://localhost:8010 for local/server.py) to use one API for
 * every service. Without it the deployed AWS endpoints above are used. */
const BASE = (import.meta.env.VITE_API_BASE as string | undefined)?.replace(/\/+$/, "");

export const API_URLS = BASE
  ? {
      auth: `${BASE}/auth`,
      users: `${BASE}/users`,
      curriculum: `${BASE}/curriculum`,
      reports: `${BASE}/reports`,
      seed: `${BASE}/seed`,
      gallery: `${BASE}/gallery`,
      lessons: `${BASE}/lessons`,
      notifications: `${BASE}/notifications`,
      schoolOps: `${BASE}/school-ops`,
    }
  : {
      ...LIVE_URLS,
      /** Not deployed yet: deploy backend/school_ops.py and put its URL here. */
      schoolOps: (import.meta.env.VITE_SCHOOL_OPS_URL as string | undefined) ?? "",
    };
