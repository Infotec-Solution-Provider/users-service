import { afterEach, expect, it, vi } from "vitest";
import { notifyOperatorAccessChanged } from "../src/services/access-notification.service";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

it("sends only the affected identity to both private revalidation routes", async () => {
	vi.stubEnv("SOCKET_API_URL", "http://socket.test/");
	vi.stubEnv("AI_API_URL", "http://assistant.test");
	vi.stubEnv("INTERNAL_SERVICE_TOKEN", "fixture");
	const request = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
	vi.stubGlobal("fetch", request);
	await notifyOperatorAccessChanged("tenant", 4);
	expect(request.mock.calls.map(call => call[0])).toEqual([
		"http://socket.test/api/ws/internal/operator-access",
		"http://assistant.test/api/ai/internal/operator-access",
	]);
	for (const [, init] of request.mock.calls) {
		expect(init).toMatchObject({
			method: "POST", headers: { "X-Internal-Service-Token": "fixture" },
			body: JSON.stringify({ instance: "tenant", userId: 4 }), redirect: "error",
		});
	}
});

it("reports failed socket delivery without exposing the upstream response", async () => {
	vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("internal error", { status: 500 }))
		.mockResolvedValueOnce(new Response(null, { status: 204 })));
	await expect(notifyOperatorAccessChanged("tenant", 4)).rejects.toThrow("Não foi possível notificar as sessões conectadas.");
});
