import test from "node:test";
import assert from "node:assert/strict";
import { ChannelType, PermissionFlagsBits } from "discord.js";
import { cleanReport, closingModal, closingEmbed } from "../src/closing-report.ts";
import { silentOptions, startVoicePresence } from "../src/voice-presence.ts";

test("Fechamento vinculado ao canal com duas respostas curtas", () => {
  const form = closingModal("123").toJSON();
  assert.equal(form.custom_id, "ticket_finish:123");
  assert.deepEqual(form.components.map(row => row.components[0].custom_id), ["reason","outcome"]);
  for (const row of form.components) assert.equal(row.components[0].max_length, 140);
});
test("Impede texto vazio, excessivo, formatação e menções do formulário", () => {
  assert.throws(() => cleanReport("   ", "Resolvido"));
  assert.throws(() => cleanReport("Compra", "a".repeat(141)));
  const report = cleanReport("  @everyone\n<@123> ", "**teste**");
  assert.doesNotMatch(report.reason, /@everyone|<@|\n/);
  assert.doesNotMatch(report.outcome, /\*\*/);
});
test("Resumo deixa explícito quando não houve atendimento", () => {
  const embed = closingEmbed({report:cleanReport("Compra VIP","Aguardando comprovante"), category:"Compras",
    channelId:"88", channelName:"compras", ownerId:"22", actorId:"22", guests:0,
    opened:100000, archived:3760000, messages:4, attachments:1}).toJSON();
  for(const detail of ["Compra VIP","Aguardando comprovante","Não assumido","1h 1min","4 msg"]) assert.ok(embed.description.includes(detail));
});
test("Sem canal configurado não tenta acessar o Discord", () => {
  startVoicePresence(null, "   ")();
});
test("Presença silenciada e ensurdecida, sem exigir Falar", () => {
  const channel = {type:ChannelType.GuildVoice,guildId:"guild",joinable:true,permissionsFor:()=>({has:bits=>
    bits.every(bit=>[PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect].includes(bit))})};
  const guild = {id:"guild",channels:{cache:new Map([["voice",channel]])},members:{me:{}},voiceAdapterCreator:()=>{}};
  const opts = silentOptions(guild,"voice");
  assert.equal(opts.selfMute,true);
  assert.equal(opts.selfDeaf,true);
  assert.throws(()=>silentOptions(guild,"missing"));
  channel.joinable=false;
  assert.throws(()=>silentOptions(guild,"voice"));
  channel.joinable=true;
  channel.permissionsFor=()=>({has:()=>false});
  assert.throws(()=>silentOptions(guild,"voice"));
  channel.type=ChannelType.GuildText;
  assert.throws(()=>silentOptions(guild,"voice"), /canal de voz/);
});
