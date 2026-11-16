// Validation only. This does not install gateway routes, sign tokens or start telephony.
interface Network { address: number; prefix: number }
interface Address { host: string; port: number }
function ipv4(value: string): number | null {
  const parts = value.split(".");
  if (parts.length !== 4 || !parts.every(part => /^(0|[1-9][0-9]{0,2})$/.test(part) && Number(part) <= 255)) return null;
  return parts.reduce((total, part) => total * 256 + Number(part), 0);
}
function network(value: string): Network | null {
  const [host, bits = "32", extra] = value.trim().split("/");
  const address = ipv4(host ?? ""), prefix = Number(bits);
  return address === null || extra !== undefined || !/^\d{1,2}$/.test(bits) || prefix < 8 || prefix > 32 ? null : { address, prefix };
}
export function parsePbxAddress(value: string): Address | null {
  const match = /^([0-9.]+)(?::([0-9]{1,5}))?$/.exec(value.trim());
  if (!match || ipv4(match[1]!) === null) return null;
  const port = match[2] === undefined ? 5060 : Number(match[2]);
  return port < 1 || port > 65535 ? null : { host: match[1]!, port };
}
export function isPbxAllowed(address: Address, networks: Network[]): boolean {
  const value = ipv4(address.host);
  return value !== null && networks.some(item => Math.floor(value / 2 ** (32 - item.prefix)) === Math.floor(item.address / 2 ** (32 - item.prefix)));
}
/** Mirrors the existing gateway readiness checks, retaining only the validation allowlist. */
export function readGatewayEnvironment(env: NodeJS.ProcessEnv = process.env): { allowedNetworks: Network[] } | null {
  const websocketUrl = env["TELEPHONY_GATEWAY_WSS_URL"]?.trim() ?? "";
  const tokenSecret = env["TELEPHONY_GATEWAY_TOKEN_SECRET"]?.trim() ?? "";
  const apiKey = env["TELEPHONY_GATEWAY_API_KEY"]?.trim() ?? "";
  const networks = (env["TELEPHONY_GATEWAY_ALLOWED_NETWORKS"] ?? "").split(",").filter(value => value.trim()).map(network);
  if (!websocketUrl || tokenSecret.length < 32 || apiKey.length < 32 || !networks.length || networks.some(item => item === null)) return null;
  try {
    const url = new URL(websocketUrl), loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (!(url.protocol === "wss:" || (url.protocol === "ws:" && loopback)) || url.search || url.hash || url.username || url.password) return null;
  } catch { return null; }
  return { allowedNetworks: networks as Network[] };
}
