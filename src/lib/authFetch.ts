import { API_URLS } from "@/config/api";

/** Adds the signed-in user's token to every request to the school API, so the backend can
 * check who is asking. Installed once in main.tsx; other requests are left untouched. */
export function installAuthFetch(storageKey = "playschool_token") {
  const bases = Object.values(API_URLS).filter(Boolean);
  const original = window.fetch.bind(window);
  window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const token = localStorage.getItem(storageKey);
    if (!token || !bases.some((b) => url.startsWith(b))) return original(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    if (!headers.has("Authorization")) headers.set("Authorization", `Bearer ${token}`);
    return original(input, { ...init, headers });
  };
}
