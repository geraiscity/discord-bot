import test from "node:test";
import assert from "node:assert/strict";
import { checkConfiguration } from "../src/config-check.ts";
test("detecta divergência entre servidores e não imprime credenciais", () => {
  const secret = "secret-fake-test";
  const issues = checkConfiguration({DISCORD_TOKEN:secret, DISCORD_GUILD_ID:"123456789012345678", SECURITY_GUILD_ID:"223456789012345678", DATABASE_URL:"postgresql://secret-fake-test"});
  assert.ok(issues.some(i=>i.level==="error" && i.key==="SECURITY_GUILD_ID"));
  assert.ok(!JSON.stringify(issues).includes(secret));
});
test("detecta IDs inválidos e aceita configuração mínima válida", () => {
  assert.ok(checkConfiguration({DISCORD_TOKEN:"fake", AUDIT_ROLES_CHANNEL_ID:"oops", MODERATION_ROLE_IDS:"123456789012345678,x"}).some(i=>i.level==="error" && i.key==="AUDIT_ROLES_CHANNEL_ID"));
  assert.ok(!checkConfiguration({DISCORD_TOKEN:"fake", DISCORD_GUILD_ID:"123456789012345678"}).some(i=>i.level==="error"));
});
