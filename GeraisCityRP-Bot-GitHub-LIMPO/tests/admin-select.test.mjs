import test from "node:test";
import assert from "node:assert/strict";
import { ComponentType, ChannelType } from "discord.js";
import { buildAdminSelect,NATIVE_ADMIN_ACTIONS } from "../src/admin-select.ts";
test("seletores administrativos exigem uma escolha",()=>{
  for(const action of NATIVE_ADMIN_ACTIONS){
    const modal=buildAdminSelect(action).toJSON();
    assert.equal(modal.custom_id,"shield_cfg_select_"+action);
    const item=modal.components[0].component;
    assert.equal(item.type,action==="log_channel"?ComponentType.ChannelSelect:ComponentType.UserSelect);
    assert.equal(item.min_values,1);assert.equal(item.max_values,1);
    if(action==="log_channel")assert.deepEqual(item.channel_types,[ChannelType.GuildText]);
  }
});
