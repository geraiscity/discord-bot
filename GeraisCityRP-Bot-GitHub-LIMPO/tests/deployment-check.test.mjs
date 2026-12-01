import test from "node:test";
import assert from "node:assert/strict";
import { ChannelType, PermissionFlagsBits as P, PermissionsBitField } from "discord.js";
import { inspectGuildConfiguration } from "../src/deployment-check.ts";

function fixture({ publicLog = false, citizenLog = false, attach = true, citizenAdmin = false } = {}) {
  const everyone = { id: "guild", name: "@everyone", permissions: new PermissionsBitField() };
  const citizen = { id: "citizen", name: "Cidadão", permissions: new PermissionsBitField(citizenAdmin ? P.ManageGuild : 0n) };
  const staff = { id: "staff", name: "Equipe", permissions: new PermissionsBitField() };
  const me = { id: "bot", permissions: new PermissionsBitField(P.Administrator) };
  const roles = new Map([[everyone.id,everyone],[citizen.id,citizen],[staff.id,staff]]);
  const log = { type: ChannelType.GuildText, permissionsFor(target) {
    const bits = target === me ? P.ViewChannel | P.SendMessages | P.EmbedLinks | (attach ? P.AttachFiles : 0n) :
      (target === everyone && publicLog) || (target === citizen && citizenLog) ? P.ViewChannel : 0n;
    return new PermissionsBitField(bits);
  }};
  return { id: "guild", roles: { everyone, fetch: async () => roles },
    members: { fetchMe: async () => me },
    channels: { fetch: async () => new Map([["logs",log],["category",{type:ChannelType.GuildCategory}]]) } };
}

test("aceita configuração privada completa sem modificar o servidor", async () => {
  const issues = await inspectGuildConfiguration(fixture(),[{name:"Histórico",id:"logs",transcript:true}],["staff"],"category",["citizen"]);
  assert.deepEqual(issues,[]);
});
test("detecta exposição ao cidadão, permissões administrativas e falta de anexos", async () => {
  const issues = await inspectGuildConfiguration(fixture({publicLog:true,citizenLog:true,attach:false,citizenAdmin:true}),[{name:"Histórico",id:"logs",transcript:true}],["staff"],"category",["citizen"]);
  assert.equal(issues.filter(i=>i.level==="error").length,4);
  assert.ok(issues.some(i=>i.message.includes("@everyone")));
  assert.ok(issues.some(i=>i.message.includes("visível ao cargo")));
  assert.ok(issues.some(i=>i.message.includes("administrativas")));
  assert.ok(issues.some(i=>i.message.includes("envio")));
});
test("detecta IDs inexistentes sem tentar criar canais ou cargos", async () => {
  const issues = await inspectGuildConfiguration(fixture(),[{name:"Histórico",id:"missing",transcript:true}],["missing-staff"],"missing-category",["missing-citizen"]);
  assert.equal(issues.filter(i=>i.level==="error").length,4);
});
