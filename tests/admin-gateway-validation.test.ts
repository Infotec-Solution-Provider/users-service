import { describe, expect, it } from "vitest";
import { isPbxAllowed, parsePbxAddress, readGatewayEnvironment } from "../src/admin/webrtc-gateway-validation";
const configured = { TELEPHONY_GATEWAY_WSS_URL: "wss://gateway.example.test/voice", TELEPHONY_GATEWAY_TOKEN_SECRET: "fixture-only".repeat(4), TELEPHONY_GATEWAY_API_KEY: "fixture-only".repeat(4), TELEPHONY_GATEWAY_ALLOWED_NETWORKS: "172.22.0.0/16" };
describe("administrative gateway validation without installing gateway", () => {
  it("refuses missing settings, broad networks, remote plain WS, URL credentials and query tokens", () => {
    expect(readGatewayEnvironment({})).toBeNull();
    for (const override of [{ TELEPHONY_GATEWAY_ALLOWED_NETWORKS: "0.0.0.0/0" }, { TELEPHONY_GATEWAY_WSS_URL: "ws://remote.example.test" }, { TELEPHONY_GATEWAY_WSS_URL: "wss://a:b@gateway.example.test" }, { TELEPHONY_GATEWAY_WSS_URL: "wss://gateway.example.test/?token=fixture" }])
      expect(readGatewayEnvironment({ ...configured, ...override })).toBeNull();
  });
  it("validates numeric PBX destination and retains no key/token in its capability", () => {
    const environment = readGatewayEnvironment(configured)!;
    expect(Object.keys(environment)).toEqual(["allowedNetworks"]);
    expect(isPbxAllowed(parsePbxAddress("172.22.10.20:5061")!, environment.allowedNetworks)).toBe(true);
    expect(isPbxAllowed(parsePbxAddress("192.168.1.1")!, environment.allowedNetworks)).toBe(false);
    expect(parsePbxAddress("hostname.example.test")).toBeNull();
    expect(parsePbxAddress("172.22.10.20:65536")).toBeNull();
    expect(parsePbxAddress("0172.22.10.20")).toBeNull();
  });
});
