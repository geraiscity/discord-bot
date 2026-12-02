import test from "node:test";
import assert from "node:assert/strict";
import { ComponentType, ChannelType } from "discord.js";
import { buildVerificationSelectModal, VERIFICATION_SELECT_MODAL_ID, VERIFICATION_SETTINGS_MODAL_ID, parseAccountAgeDays } from "../src/verification-select.ts";
test("modal apresenta exatamente um seletor de canal de texto e um seletor de cargo", () => {
  const modal = buildVerificationSelectModal().toJSON();
  assert.equal(modal.custom_id, VERIFICATION_SELECT_MODAL_ID);
  assert.equal(modal.components.length, 2);
  const [channel, role] = modal.components.map(label => label.component);
  assert.equal(channel.type, ComponentType.ChannelSelect);
  assert.deepEqual(channel.channel_types, [ChannelType.GuildText]);
  assert.equal(role.type, ComponentType.RoleSelect);
  for (const select of [channel, role]) {
    assert.equal(select.min_values, 1);
    assert.equal(select.max_values, 1);
    assert.equal(select.required, true);
  }
});

test("configuração de idade é limitada e mantém seletores nativos",()=>{
  const modal=buildVerificationSelectModal(30).toJSON();
  assert.equal(modal.custom_id,VERIFICATION_SETTINGS_MODAL_ID);
  assert.equal(modal.components.length,3);
  assert.equal(modal.components[2].component.value,"30");
  for(const value of ["0","3651","1.5","1e2","-1","abc",""])assert.equal(parseAccountAgeDays(value),null);
  assert.equal(parseAccountAgeDays("30"),30);
  assert.equal(parseAccountAgeDays("3650"),3650);
});
