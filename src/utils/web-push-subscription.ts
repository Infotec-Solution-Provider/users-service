import type { PushSubscriptionPayload } from "../types/push-notification.type";

const pushHosts = new Set([
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
]);

export function isSupportedPushSubscription(value: unknown): value is PushSubscriptionPayload {
  if (!value || typeof value !== "object") return false;
  const { endpoint, keys, expirationTime } = value as Partial<PushSubscriptionPayload>;
  if (typeof endpoint !== "string" || endpoint.length > 4096 ||
      !keys || typeof keys.auth !== "string" || typeof keys.p256dh !== "string" ||
      !/^[\w-]{22}(?:==)?$/.test(keys.auth) ||
      !/^[\w-]{87}=?$/.test(keys.p256dh) ||
      (expirationTime != null && !Number.isFinite(expirationTime))) return false;

  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && !url.username && !url.password &&
      !url.port && !url.hash && url.pathname !== "/" &&
      (pushHosts.has(url.hostname) || url.hostname.endsWith(".notify.windows.com") ||
        url.hostname.endsWith(".push.apple.com"));
  } catch {
    return false;
  }
}
