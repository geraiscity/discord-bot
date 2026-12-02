import test from "node:test";
import assert from "node:assert/strict";
import { ComponentType, ChannelType } from "discord.js";
import { buildVerificationSelectModal, VERIFICATION_SELECT_MODAL_ID } from "../src/verification-select.ts";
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
