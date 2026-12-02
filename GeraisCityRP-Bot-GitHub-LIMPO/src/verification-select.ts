import { ChannelSelectMenuBuilder, ChannelType, LabelBuilder, ModalBuilder, RoleSelectMenuBuilder } from "discord.js";

export const VERIFICATION_SELECT_MODAL_ID = "shield_cfg_verification_select";
export function buildVerificationSelectModal(): ModalBuilder {
  const channel = new ChannelSelectMenuBuilder()
    .setCustomId("canal")
    .setPlaceholder("Escolha o canal de verificação")
    .setChannelTypes(ChannelType.GuildText)
    .setMinValues(1).setMaxValues(1).setRequired(true);
  const role = new RoleSelectMenuBuilder()
    .setCustomId("cargo")
    .setPlaceholder("Escolha o cargo Cidadão")
    .setMinValues(1).setMaxValues(1).setRequired(true);
  return new ModalBuilder()
    .setCustomId(VERIFICATION_SELECT_MODAL_ID)
    .setTitle("Publicar verificação")
    .addLabelComponents(
      new LabelBuilder().setLabel("Canal de verificação").setChannelSelectMenuComponent(channel),
      new LabelBuilder().setLabel("Cargo entregue após aprovação").setRoleSelectMenuComponent(role),
    );
}
