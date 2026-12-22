import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import usersService from "./users.service";
import { getOperatorAccess } from "./operator-access.service";
vi.mock("./operator-access.service", () => ({ getOperatorAccess: vi.fn() }));
import { isSupportedPushSubscription } from "../utils/web-push-subscription";

const { executeQuery, sendNotification } = vi.hoisted(() => ({
  executeQuery: vi.fn(),
  sendNotification: vi.fn(),
}));

vi.mock("./instances.service", () => ({ default: { executeQuery } }));
vi.mock("web-push", () => ({ default: { sendNotification } }));

const subscription = {
  endpoint: "https://fcm.googleapis.com/wp/example",
  expirationTime: null,
  keys: { auth: "A".repeat(22), p256dh: "A".repeat(87) },
};
const notification = {
  event: "new_message" as const,
  title: "Nova mensagem de WhatsApp",
  body: "Abra o CRM para ler a mensagem.",
  url: "/tenant?pushChat=42",
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(getOperatorAccess).mockResolvedValue({ expiresAt: null, revokedThrough: 0, canChangePassword: false });
  vi.stubEnv("WEB_PUSH_VAPID_PUBLIC_KEY", "public");
  vi.stubEnv("WEB_PUSH_VAPID_PRIVATE_KEY", "private");
  vi.stubEnv("WEB_PUSH_VAPID_SUBJECT", "mailto:qa@example.org");
  vi.stubEnv("PUSH_NOTIFICATIONS_SECRET", "test");
  executeQuery.mockResolvedValue([]);
});

afterEach(() => { vi.unstubAllEnvs(); });

describe("Web Push device registration and delivery", () => {
  it("does not send push notifications to an expired operator", async () => {
    executeQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 1, subscription_json: JSON.stringify(subscription) }]);
    vi.mocked(getOperatorAccess).mockResolvedValue({ expiresAt: Date.now(), revokedThrough: 0, canChangePassword: false });
    await expect(usersService.sendPushNotification("tenant", 7, notification)).resolves.toBe(0);
    expect(sendNotification).not.toHaveBeenCalled();
  });
  it("stores the device for the authenticated tenant and user", async () => {
    await usersService.upsertPushSubscription("tenant", 7, subscription);
    expect(executeQuery).toHaveBeenLastCalledWith("tenant", expect.stringContaining("INSERT INTO user_push_subscriptions"),
      [7, expect.stringMatching(/^[a-f0-9]{64}$/), JSON.stringify(subscription)]);
  });

  it("validates new and stored subscriptions before network delivery", async () => {
    const unsupported = { ...subscription, endpoint: "https://push.example.org/subscription" };
    expect(isSupportedPushSubscription(unsupported)).toBe(false);
    await expect(usersService.upsertPushSubscription("tenant", 7, unsupported)).rejects.toThrow();
    expect(executeQuery).not.toHaveBeenCalled();
    executeQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: 1, subscription_json: JSON.stringify(unsupported) }]);
    await expect(usersService.sendPushNotification("tenant", 7, notification)).resolves.toBe(0);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it("respects the native-notification preference", async () => {
    executeQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([{
      preferences_json: JSON.stringify({ events: { new_message: { channels: { browser: false } } } }),
    }]);
    await expect(usersService.sendPushNotification("tenant", 7, notification)).resolves.toBe(0);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it("sends to registered devices and removes expired subscriptions by owner and value", async () => {
    const first = JSON.stringify(subscription);
    const second = JSON.stringify({ ...subscription, endpoint: "https://updates.push.services.mozilla.com/wpush/v2/example" });
    executeQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 1, subscription_json: first }, { id: 2, subscription_json: second }]);
    sendNotification.mockResolvedValueOnce(undefined).mockRejectedValueOnce({ statusCode: 410 });

    await expect(usersService.sendPushNotification("tenant", 7, notification)).resolves.toBe(1);
    expect(sendNotification).toHaveBeenCalledWith(subscription, JSON.stringify(notification), expect.objectContaining({
      TTL: 300,
      vapidDetails: { publicKey: "public", privateKey: "private", subject: "mailto:qa@example.org" },
    }));
    expect(executeQuery).toHaveBeenLastCalledWith("tenant", expect.stringMatching(/delete.+user_push_subscriptions.+user_id/),
      [2, 7, second]);
  });
});
