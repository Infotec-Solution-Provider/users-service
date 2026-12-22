import "express-async-errors";
import express from "express";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import controller from "../src/controllers/online-sessions.controller";

vi.mock("../src/services/auth.service", () => {
  const session = { instance: "tenant", userId: 4, role: "USER", sectorId: 1 };
  return { default: {
    recoverSessionData: async () => session,
    recoverSessionDataForPresenceCleanup: async () => session,
  } };
});

it("preserves the online count and disconnect cleanup without publishing bearer tokens", async () => {
  const app = express();
  app.use("/api", controller.router);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/api/online-sessions?instance=tenant";
    const request = (method: string, token: string) => fetch(url, { method, headers: { Authorization: "Bearer " + token } });
    const read = async () => (await (await fetch(url)).json()).data;
    await request("POST", "first-secret");
    await request("POST", "second-secret");
    const data = await read();
    expect(data[0].onlineTokens).toEqual(["online", "online"]);
    expect(JSON.stringify(data)).not.toContain("secret");
    await request("DELETE", "first-secret");
    expect((await read())[0].onlineTokens).toHaveLength(1);
    await request("DELETE", "second-secret");
    expect(await read()).toEqual([]);
  } finally { server.close(); }
});
