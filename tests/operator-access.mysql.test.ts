import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { TenantQueryError, type ExecuteQuery } from "../src/services/crm-catalogs/tenant-query.client";
import { OperatorAccessService, expiresAfter } from "../src/services/operator-access.service";
import { UserRegistrationService } from "../src/services/user-registration.service";

it("includes the last day in Brasília, independent of the Node time zone", () => {
  expect(expiresAfter("2028-02-29")).toBe(Date.parse("2028-03-01T03:00:00Z"));
  expect(expiresAfter("2026-12-31")).toBe(Date.parse("2027-01-01T03:00:00Z"));
  expect(() => expiresAfter("2026-02-29")).toThrow();
});

it("allows active sessions but refuses validity and password changes before migration", async () => {
  const session = { instance: "legacy", userId: 1, role: "ADMIN" };
  const access = new OperatorAccessService(async <T>(_instance: string, sql: string) => {
    if (sql.includes("information_schema.COLUMNS")) {
      return [{ name: "CODIGO" }, { name: "ALTERA_SENHA" }, { name: "EXPIRA_EM" }] as T;
    }
    expect(sql).toContain("NULL AS canChange");
    expect(sql).not.toMatch(/crm_operator_validity|CRM_REVOGADO_ATE|UPDATE|INSERT/);
    return [{ active: "SIM", legacyDate: "2020-03-01", validUntil: null, canChange: null, revokedThrough: 0 }] as T;
  });
  await expect(access.forSession(session.instance,2)).resolves.toEqual({
    expiresAt: null, canChangePassword: false, revokedThrough: 0,
  });
  await expect(access.validity(session,2)).rejects.toMatchObject({ status: 503 });
  await expect(access.changePassword(session,{})).rejects.toMatchObject({ status: 403 });
});

const migration = process.env["USER_ACCESS_MIGRATION"];
const port = Number(process.env["USER_REGISTRATION_MYSQL_TEST_PORT"]);
describe.skipIf(!migration || !port)("operator permissions on disposable MySQL", () => {
  const instance = "access_qa_" + randomBytes(8).toString("hex");
  const actor = { instance, userId: 1, role: "ADMIN" };
  let db: any;
  let now = Date.parse("2026-05-03T15:00:00Z");
  const sql: ExecuteQuery = async <T>(name: string, query: string, params: unknown[]): Promise<T> => {
    expect(name).toBe(instance);
    try { return (await db.query(query, params))[0]; }
    catch (err: any) { if (err.code === "ER_DUP_ENTRY") throw new TenantQueryError("TENANT_DUPLICATE_KEY"); throw err; }
  };
  const access = new OperatorAccessService(sql, () => now);
  const registration = new UserRegistrationService(sql);
  beforeAll(async () => {
    if (!Number.isInteger(port) || port < 1024 || [3306,3307].includes(port)) throw Error("Disposable loopback MySQL only");
    const mysql = createRequire(import.meta.url)(process.env["USER_REGISTRATION_MYSQL_MODULE"] || "mysql2/promise");
    db = await mysql.createConnection({host:"127.0.0.1",port,user:"root",password:"",dateStrings:true});
    await db.query("CREATE DATABASE ?? CHARACTER SET latin1", [instance]);
    await db.query("USE ??", [instance]);
    await db.query("SET sql_mode='NO_ENGINE_SUBSTITUTION'");
    await db.query(`CREATE TABLE operadores (
      CODIGO INT PRIMARY KEY, LOGIN VARCHAR(30), NOME VARCHAR(50), SENHA VARCHAR(30),
      NIVEL ENUM('ADMIN','ATIVO'), ATIVO ENUM('SIM','NAO') DEFAULT 'SIM', EXPIRA_EM DATE DEFAULT '0000-00-00',
      EDITA_CONTATOS ENUM('SIM','NAO'), CADASTRO ENUM('TOTAL','NULOS'), ALTERA_SENHA ENUM('SIM','NAO')
    ) ENGINE=InnoDB`);
    await db.query(`INSERT INTO operadores(CODIGO,LOGIN,NOME,SENHA,NIVEL,EXPIRA_EM) VALUES
      (1,'supervisor','Admin','first','ADMIN',NULL),
      (2,'operator','Agente','before','ATIVO','2022-02-11'),
      (3,'infotec','Supervisor','other','ADMIN','2021-12-31'),
      (4,'extra','Extra','fourth','ADMIN','0000-00-00')`);
    const ddl = readFileSync(migration!, "utf8").replace(/^--.*$/gm,"");
    for (let pass = 0; pass < 2; pass++) for (const statement of ddl.split(";").filter(s => s.trim())) await db.query(statement);
  });
  afterAll(async () => {
    if (!db) return;
    try { await db.query("DROP DATABASE ??", [instance]); } finally { await db.end(); }
  });
  it("does not activate legacy dates through an unrelated change or an unconfirmed repeat", async () => {
    const old = await access.validity(actor,2);
    expect(old).toMatchObject({status:"pending",date:"2022-02-11"});
    expect((await access.forSession(instance,2)).expiresAt).toBeNull();
    const user = await registration.detail(actor,"2");
    await registration.patch(actor,"2",{version:user.version,changes:{NOME:"Updated",EXPIRA_EM:old.date}});
    expect(await access.validity(actor,2)).toEqual(old);
    await expect(access.decide(actor,2,{...{version:old.version,date:old.date},action:"set"})).rejects.toMatchObject({status:400});
    const form = await registration.detail(actor,"2");
    const expired = await access.decide(actor,2,{action:"confirm",version:old.version,date:old.date});
    expect(expired.status).toBe("expired");
    expect((await registration.detail(actor,"2")).version).toEqual(form.version);
    await expect(access.decide(actor,2,{action:"clear",date:null,version:old.version})).rejects.toMatchObject({status:409});
    const renewed = await access.decide(actor,2,{action:"set",version:expired.version,date:"2026-05-03"});
    expect(renewed.status).toBe("valid");
    expect(await access.forSession(instance,2)).toMatchObject({revokedThrough:now/1000,expiresAt:Date.parse("2026-05-04T03:00:00Z")});
    now = Date.parse("2026-05-04T03:00:00Z");
    expect((await access.validity(actor,2)).status).toBe("expired");
    await access.decide(actor,2,{action:"clear",version:renewed.version,date:null});
    expect(await access.forSession(instance,2)).toMatchObject({expiresAt:null,revokedThrough:now/1000});
    expect((await db.query("SELECT revision,actor_id,decision FROM crm_operator_validity WHERE operator_id=2 ORDER BY revision"))[0])
      .toEqual(["confirm","set","clear"].map((decision,i)=>({revision:i+1,actor_id:1,decision})));
  });
  it("isolates the supervisor exception and rejects inactive and unauthorized users", async () => {
    expect((await access.validity(actor,3)).status).toBe("exempt");
    await expect(access.decide(actor,3,{action:"set",date:"2026-01-01",version:""})).rejects.toMatchObject({status:403});
    await db.query("UPDATE operadores SET NIVEL='ATIVO' WHERE CODIGO=3");
    expect((await access.validity(actor,3)).status).toBe("pending");
    await db.query("UPDATE operadores SET ATIVO='NAO', NIVEL='ADMIN' WHERE CODIGO=3");
    await expect(access.forSession(instance,3)).rejects.toMatchObject({status:403});
    await expect(access.validity({...actor,role:"ATIVO"},4)).rejects.toMatchObject({status:403});
  });
  it("does not exempt the last active administrator in the absence of INFOTEC", async () => {
    await db.beginTransaction();
    try {
      await db.query("UPDATE operadores SET ATIVO='NAO' WHERE NIVEL='ADMIN' AND CODIGO<>1");
      const last = await access.validity(actor,1);
      const result = await access.decide(actor,1,{action:"set",version:last.version,date:"2026-01-01"});
      expect(result.status).toBe("expired");
      expect((await access.forSession(instance,1)).expiresAt).toBeLessThan(now);
    } finally {
      await db.rollback();
    }
  });
  it("uses one decision per revision when two administrators race", async () => {
    const original = await access.validity(actor,4);
    expect(original.status).toBe("none");
    const results = await Promise.allSettled(["2027-01-01","2027-02-01"].map(date =>
      access.decide(actor,4,{action:"set",date,version:original.version})));
    expect(results.filter(r=>r.status === "fulfilled")).toHaveLength(1);
    expect(results.find(r=>r.status==="rejected")).toMatchObject({reason:{status:409}});
  });
  it("applies defaults, checks the current credential and revokes previous sessions", async () => {
    const user = await registration.create(actor,{NOME:"Test",LOGIN:"new",SENHA:"initial",NIVEL:"ATIVO"});
    expect(user.validityAvailable).toBe(true);
    expect(user.record).toMatchObject({EXCLUI_CONTATOS:"NAO",EDITA_CONTATOS:"SIM",CADASTRO:"TOTAL",ALTERA_SENHA:"NAO"});
    const self={instance,userId:5};
    const input={currentPassword:"initial",newPassword:"updated",confirmPassword:"updated"};
    await expect(access.changePassword(self,input)).rejects.toMatchObject({status:403});
    await registration.patch(actor,"5",{version:user.version,changes:{ALTERA_SENHA:"SIM"}});
    await expect(access.changePassword({...self,impersonatorId:1},input)).rejects.toMatchObject({status:403});
    await expect(access.changePassword(self,{...input,confirmPassword:"wrong"})).rejects.toMatchObject({status:400});
    await expect(access.changePassword(self,{...input,currentPassword:"wrong"})).rejects.toMatchObject({status:400});
    await access.changePassword(self,input);
    expect((await access.forSession(instance,5)).revokedThrough).toBe(now/1000);
    expect((await db.query("SELECT COUNT(*) AS n FROM operadores WHERE CODIGO=5 AND SENHA='updated'"))[0][0].n).toBe(1);
    const admin = await registration.detail(actor,"1");
    await expect(registration.patch(actor,"1",{version:admin.version,changes:{SENHA:"bypass"}})).rejects.toMatchObject({status:403});
  });
});
