import { ChannelSelectMenuBuilder, ChannelType, LabelBuilder, ModalBuilder, RoleSelectMenuBuilder, TextInputBuilder, TextInputStyle } from "discord.js";

export const VERIFICATION_SELECT_MODAL_ID = "shield_cfg_verification_select";
export const VERIFICATION_SETTINGS_MODAL_ID = "shield_cfg_verification_settings";
export function parseAccountAgeDays(value: string): number | null {
  const text = value.trim();
  if (!/^\d{1,4}$/.test(text)) return null;
  const n = Number(text);
  return n >= 1 && n <= 3650 ? n : null;
}
export function buildVerificationSelectModal(minDays?: number): ModalBuilder {
  const channel = new ChannelSelectMenuBuilder()
    .setCustomId("canal")
    .setPlaceholder("Escolha o canal de verificação")
    .setChannelTypes(ChannelType.GuildText)
    .setMinValues(1).setMaxValues(1).setRequired(true);
  const role = new RoleSelectMenuBuilder()
    .setCustomId("cargo")
    .setPlaceholder("Escolha o cargo Cidadão")
    .setMinValues(1).setMaxValues(1).setRequired(true);
  const modal = new ModalBuilder()
    .setCustomId(minDays === undefined ? VERIFICATION_SELECT_MODAL_ID : VERIFICATION_SETTINGS_MODAL_ID)
    .setTitle("Publicar verificação")
    .addLabelComponents(
      new LabelBuilder().setLabel("Canal de verificação").setChannelSelectMenuComponent(channel),
      new LabelBuilder().setLabel("Cargo entregue após aprovação").setRoleSelectMenuComponent(role),
    );
  if (minDays !== undefined) modal.addLabelComponents(new LabelBuilder()
    .setLabel("Idade mínima da conta (dias)")
    .setTextInputComponent(new TextInputBuilder().setCustomId("idade").setStyle(TextInputStyle.Short)
      .setValue(String(minDays)).setMinLength(1).setMaxLength(4).setRequired(true)));
  return modal;
}
