import { describe, expect, it, vi } from "vitest";
import { extensionInput, TelephonyDirectoryService } from "../src/services/telephony-directory.service";
import type { ExecuteQuery } from "../src/services/crm-catalogs/tenant-query.client";

describe("telephony directory", () => {
  it.each(["101@other.example", "101\r\nRefer-To:x", "+5511999999999", "*72", "1".repeat(17)])("accepts only internal digit extensions: %s", extension => {
    expect(() => extensionInput({ name: "Recepção", extension })).toThrow();
  });
  it("preserves leading zeros and rejects unrecognized data", () => {
    expect(extensionInput({ name: " Recepção ", extension: "0200" })).toEqual({ name: "Recepção", extension: "0200" });
    expect(() => extensionInput({ name: "Recepção", extension: "200", password: "not-allowed" })).toThrow();
  });
  it("projects only names and extensions, hides inactive operators in SQL and deduplicates the combined list", async () => {
    const query = vi.fn(async (_instance: string, sql: string) => sql.includes("INNER JOIN") ? [{ id: 7, name: "Ana", extension: "101", SENHA_SIP: "NEVER" }] : [{ id: 1, name: "Alias", extension: "101", version: 1 }, { id: 2, name: "Recepção", extension: "0200", version: 1 }]);
    const service = new TelephonyDirectoryService(query as ExecuteQuery);
    expect(await service.options("tenant-a")).toEqual([{ key: "operator:7", name: "Ana", extension: "101", source: "operator" }, { key: "directory:2", name: "Recepção", extension: "0200", source: "directory" }]);
    expect(query.mock.calls[0]?.[1]).toContain("op.ATIVO='SIM'");
    expect(query.mock.calls[0]?.[1]).not.toMatch(/SELECT\s+\*|SENHA|LOGIN|CFG_CONFIG/);
    expect(query.mock.calls.every(([instance]) => instance === "tenant-a")).toBe(true);
  });
  it("uses version CAS and reports a concurrent change", async () => {
    const query = vi.fn(async () => ({ affectedRows: 0 }));
    await expect(new TelephonyDirectoryService(query as ExecuteQuery).change("a", 1, { name: "Nome", extension: "0200", version: 2 })).rejects.toMatchObject({ status: 409, code: "EXTENSION_CHANGED" });
    expect(query.mock.calls).toHaveLength(1);
  });
  it("never retries ambiguous writes or reflects SQL/credentials", async () => {
    const query = vi.fn(async () => { throw new Error("password=secret SQL query"); });
    await expect(new TelephonyDirectoryService(query as ExecuteQuery).create("a", { name: "Nome", extension: "200" })).rejects.toMatchObject({ code: "EXTENSION_WRITE_UNKNOWN", outcome: "UNKNOWN" });
    expect(query).toHaveBeenCalledTimes(1);
  });
});
