import { ActionRowBuilder, EmbedBuilder, ModalBuilder, TextInputBuilder, TextInputStyle, escapeMarkdown } from "discord.js";

export type ClosingReport = { reason: string; outcome: string };

export function closingModal(channelId: string) {
  const modal = new ModalBuilder().setCustomId("ticket_finish:" + channelId).setTitle("Confirmar encerramento");
  const fields = [
    ["reason", "Qual foi o motivo do ticket?", "Ex.: O veículo comprado não apareceu na garagem."],
    ["outcome", "Como terminou o atendimento?", "Ex.: Compra conferida e veículo entregue."],
  ];
  for (const [key, label, example] of fields) {
    const input = new TextInputBuilder().setCustomId(key).setLabel(label).setPlaceholder(example)
      .setStyle(TextInputStyle.Short).setRequired(true).setMinLength(3).setMaxLength(140);
    modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(input));
  }
  return modal;
}

export function cleanReport(reason: string, outcome: string): ClosingReport {
  const clean = (value: string) => {
    const line = value.replace(/[\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, "").replace(/\s+/gu, " ").trim();
    if (line.length < 3 || line.length > 140) throw new Error("Preencha motivo e desfecho com 3 a 140 caracteres cada.");
    return escapeMarkdown(line.replace(/@/g, "@\u200b").replace(/</g, "‹").replace(/>/g, "›"));
  };
  return { reason: clean(reason), outcome: clean(outcome) };
}

export function closingEmbed(data: {
  category: string; report: ClosingReport; channelId: string; channelName: string;
  ownerId: string; actorId: string; claimedBy?: string; guests: number;
  opened: number; archived: number; messages: number; attachments: number;
}) {
  const minutes = Math.max(0, Math.floor((data.archived - data.opened) / 60000));
  const duration = minutes >= 60 ? Math.floor(minutes / 60) + "h " + minutes % 60 + "min" : minutes ? minutes + "min" : "<1min";
  const attendant = data.claimedBy ? "<@" + data.claimedBy + ">" : "Não assumido";
  return new EmbedBuilder().setColor(0x5865f2).setTitle(data.category + " • Resumo do atendimento")
    .setDescription([
      "**Motivo** · " + data.report.reason,
      "**Desfecho** · " + data.report.outcome,
      "",
      "**Titular** <@" + data.ownerId + "> · **Atendente** " + attendant,
      "**Encerramento solicitado por** <@" + data.actorId + ">",
      "Aberto <t:" + Math.floor(data.opened / 1000) + ":t> · " + duration + " · " + data.messages + " msg · " + data.attachments + " anexos" +
        (data.guests ? " · " + data.guests + " convidados" : ""),
    ].join("\n"))
    .setFooter({ text: "#" + data.channelName + " • " + data.channelId }).setTimestamp(data.archived);
}
