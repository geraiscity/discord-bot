import { ChannelSelectMenuBuilder, ChannelType, LabelBuilder, ModalBuilder, UserSelectMenuBuilder } from "discord.js";
export const NATIVE_ADMIN_ACTIONS = ["log_channel","bot_add","bot_remove","team_add","team_remove"] as const;
export type NativeAdminAction = typeof NATIVE_ADMIN_ACTIONS[number];
export function isNativeAdminAction(action:string): action is NativeAdminAction { return (NATIVE_ADMIN_ACTIONS as readonly string[]).includes(action); }
export function buildAdminSelect(action:NativeAdminAction):ModalBuilder {
  const label=new LabelBuilder().setLabel(action==="log_channel"?"Canal privado":"Conta do Discord");
  if(action==="log_channel") label.setChannelSelectMenuComponent(new ChannelSelectMenuBuilder().setCustomId("selected").setChannelTypes(ChannelType.GuildText).setMinValues(1).setMaxValues(1).setRequired(true));
  else label.setUserSelectMenuComponent(new UserSelectMenuBuilder().setCustomId("selected").setMinValues(1).setMaxValues(1).setRequired(true));
  const title={log_channel:"Canal de segurança",bot_add:"Permitir bot",bot_remove:"Remover bot permitido",team_add:"Adicionar equipe confiável",team_remove:"Remover equipe confiável"}[action];
  return new ModalBuilder().setCustomId("shield_cfg_select_"+action).setTitle(title).addLabelComponents(label);
}
