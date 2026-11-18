import { afterEach, describe, expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
vi.mock("node:fs", () => ({ readFileSync: read }));
import { requireInfotecHomologEpoch } from "../src/services/infotec-homolog-auth-cutover";

afterEach(() => {
	vi.unstubAllEnvs();
	read.mockReset();
});

describe("Infotec homolog CRM cutover", () => {
	it("leaves production and other homolog tenants outside the cutover", () => {
		vi.stubEnv("ADMIN_ENVIRONMENT", "production");
		requireInfotecHomologEpoch("infotec", 100);
		vi.stubEnv("ADMIN_ENVIRONMENT", "homolog");
		requireInfotecHomologEpoch("suprimaxxi", 100);
		expect(read).not.toHaveBeenCalled();
	});

	it("blocks old, missing and pre-cutover sessions", () => {
		vi.stubEnv("ADMIN_ENVIRONMENT", "homolog");
		read.mockReturnValue("120");
		expect(() => requireInfotecHomologEpoch("infotec", 119)).toThrow();
		expect(() => requireInfotecHomologEpoch("infotec", Number.NaN)).toThrow();
		expect(() => requireInfotecHomologEpoch("infotec", 120)).not.toThrow();
		read.mockReturnValue("hold");
		expect(() => requireInfotecHomologEpoch("infotec")).toThrow();
	});
});
