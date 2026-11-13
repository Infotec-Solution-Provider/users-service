import "express-async-errors";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ recoverSessionData: vi.fn(), getEnabled: vi.fn() }));
vi.mock("../src/services/auth.service", () => ({ default: { recoverSessionData: mocks.recoverSessionData } }));
vi.mock("../src/services/webrtc-settings.service", () => ({ default: { getEnabled: mocks.getEnabled } }));
import { createTelephonyDirectoryRouter } from "../src/controllers/telephony-directory.controller";
import { TelephonyDirectoryService } from "../src/services/telephony-directory.service";
afterEach(() => vi.resetAllMocks());
async function request(method: string, path: string, role?: string, body?: unknown, headers: Record<string, string> = {}) {
  const service = { list: vi.fn(async () => []), create: vi.fn(async () => ({})), change: vi.fn(async () => ({})), options: vi.fn(async () => [{ key: "directory:1", name: "Recepção", extension: "0200", source: "directory" }]) };
  mocks.recoverSessionData.mockResolvedValue({ instance: "tenant-a", userId: 7, role });
  const app = express(); app.use(express.json()); app.use("/api", createTelephonyDirectoryRouter(service as unknown as TelephonyDirectoryService));
  app.use((error: { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error.status || 500).json({ error: "denied" }));
  const server = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => server.once("listening", resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api${path}`, { method, headers: { "Content-Type": "application/json", ...headers, ...(role ? { Authorization: "Bearer test" } : {}) }, ...(body && method !== "GET" ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, service, cache: response.headers.get("cache-control") };
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}
describe("extension directory access", () => {
  it.each([["GET", "/telephony/extensions"], ["POST", "/telephony/extensions"], ["PATCH", "/telephony/extensions/1"], ["DELETE", "/telephony/extensions/1"]])("rejects operator %s %s", async (method, path) => {
    const response = await request(method!, path!, "ATIVO", { name: "Nome", extension: "200", version: 1 });
    expect(response.status).toBe(403);
    expect(response.service.list).not.toHaveBeenCalled(); expect(response.service.create).not.toHaveBeenCalled(); expect(response.service.change).not.toHaveBeenCalled();
  });
  it("requires authentication even for the redacted selector", async () => {
    const response = await request("GET", "/telephony/transfer-options"); expect(response.status).toBe(401); expect(response.service.options).not.toHaveBeenCalled();
  });
  it("allows redacted options to operators only in the session tenant", async () => {
    mocks.getEnabled.mockResolvedValue({ enabled: true });
    const response = await request("GET", "/telephony/transfer-options?instance=tenant-b", "ATIVO");
    expect(response.status).toBe(200); expect(response.cache).toContain("no-store"); expect(response.service.options).toHaveBeenCalledWith("tenant-a");
  });
  it("allows administrators to maintain the directory", async () => {
    const response = await request("POST", "/telephony/extensions", "ADMIN", { name: "Nome", extension: "200" });
    expect(response.status).toBe(201); expect(response.service.create).toHaveBeenCalledWith("tenant-a", { name: "Nome", extension: "200" });
  });
  it.each([["POST","/telephony/extensions"],["PATCH","/telephony/extensions/1"],["DELETE","/telephony/extensions/1"]])("refuses tenant change before %s effects",async(method,path)=>{
    const response=await request(method!,path!,"ADMIN",{name:"Nome",extension:"200",version:1},{"x-crm-instance":"tenant-b"});
    expect(response.status).toBe(409);expect(response.service.create).not.toHaveBeenCalled();expect(response.service.change).not.toHaveBeenCalled();
  });

});
