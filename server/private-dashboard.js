import { readFileSync } from "node:fs";

// Serve connects from loopback and supplies these identity headers on private HTTPS requests.
export function createPrivateDashboard({ settingsPath, localAuthorities, now = Date.now }) {
  let cached, checkedAt = -Infinity;
  function settings() {
    if (!settingsPath) return null;
    if (now() - checkedAt < 1000) return cached;
    checkedAt = now();
    cached = null;
    try {
      const { host, logins } = JSON.parse(readFileSync(settingsPath, "utf8"));
      if (typeof host === "string" && /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net$/.test(host) &&
          Array.isArray(logins) && logins.some((login) => typeof login === "string" && login.includes("@"))) {
        cached = { host, logins: new Set(logins.filter((login) => typeof login === "string").map((login) => login.toLowerCase())) };
      }
    } catch { /* Missing or invalid local configuration leaves private access disabled. */ }
    return cached;
  }
  function origin(request) {
    const h = request.headers;
    if (h["tailscale-funnel-request"] !== undefined) return null;
    if (h["x-forwarded-host"] === undefined && h["x-forwarded-proto"] === undefined && h["tailscale-user-login"] === undefined) {
      return localAuthorities.has(h.host) ? `http://${h.host}` : null;
    }
    if (request.socket.remoteAddress !== "127.0.0.1" && request.socket.remoteAddress !== "::ffff:127.0.0.1") return null;
    const config = settings();
    return config && h["x-forwarded-host"] === config.host && h["x-forwarded-proto"] === "https" &&
      typeof h["tailscale-user-login"] === "string" && config.logins.has(h["tailscale-user-login"].toLowerCase())
      ? `https://${config.host}` : null;
  }
  function permits(request, access) {
    if (!access.startsWith("https://")) return true;
    const method = request.method;
    if (!["GET", "HEAD"].includes(method) && request.headers.origin !== access) return false;
    const path = new URL(request.url, access).pathname.toLowerCase();
    if (path === "/api/live/status" || path === "/api/schwab/status") return ["GET", "HEAD"].includes(method);
    return !/^\/api\/(?:live(?:\/|$)|schwab(?:\/|$)|keys(?:\/|$)|log-viewer(?:\/|$)|ai\/provider-key(?:\/|$)|options\/live(?:\/|$))/.test(path);
  }
  return { origin, permits };
}
