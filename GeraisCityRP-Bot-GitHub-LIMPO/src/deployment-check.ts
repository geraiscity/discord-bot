import { ChannelType, PermissionFlagsBits, type Guild } from "discord.js";

export type LogDestination = { name: string; id: string; transcript?: boolean };
export type DeploymentIssue = { level: "error" | "warning"; message: string };
export async function inspectGuildConfiguration(
  guild: Guild,
  destinations: readonly LogDestination[],
  staffIds: readonly string[],
  categoryId?: string,
  citizenIds: readonly string[] = [],
): Promise<DeploymentIssue[]> {
  const issues: DeploymentIssue[] = [];
  const add = (level: DeploymentIssue["level"], message: string) => issues.push({ level, message });
  const [roles, channels, me] = await Promise.all([
    guild.roles.fetch(), guild.channels.fetch(), guild.members.fetchMe({ force: true }),
  ]);
  const required = [
    [PermissionFlagsBits.ViewAuditLog, "Ver registro de auditoria"],
    [PermissionFlagsBits.ManageChannels, "Gerenciar canais"],
    [PermissionFlagsBits.ManageRoles, "Gerenciar cargos"],
    [PermissionFlagsBits.ModerateMembers, "Moderar membros"],
    [PermissionFlagsBits.KickMembers, "Expulsar membros"],
    [PermissionFlagsBits.BanMembers, "Banir membros"],
    [PermissionFlagsBits.ManageGuild, "Gerenciar servidor"],
    [PermissionFlagsBits.ManageWebhooks, "Gerenciar webhooks"],
    [PermissionFlagsBits.ManageMessages, "Gerenciar mensagens"],
  ] as const;
  for (const [flag, label] of required) if (!me.permissions.has(flag)) add("warning", "Permissão geral ausente: " + label);
  if (categoryId && channels.get(categoryId)?.type !== ChannelType.GuildCategory) add("error", "Categoria de tickets não encontrada: " + categoryId);
  if (!staffIds.length) add("warning", "Nenhum cargo de atendimento identificado.");
  for (const id of staffIds) {
    if (id === guild.id || !roles.has(id)) add("error", "Cargo de atendimento inválido: " + id);
    if (citizenIds.includes(id)) add("error", "Cargo Cidadão também foi configurado como equipe: " + id);
  }
  const citizens = citizenIds.map(id => roles.get(id)).filter(role => role !== undefined);
  for (const id of citizenIds) if (id === guild.id || !roles.has(id)) add("error", "Cargo Cidadão inválido: " + id);
  for (const role of citizens) {
    if (role.permissions.has(PermissionFlagsBits.Administrator) || role.permissions.has(PermissionFlagsBits.ManageGuild) ||
        role.permissions.has(PermissionFlagsBits.ManageRoles) || role.permissions.has(PermissionFlagsBits.ManageChannels) ||
        role.permissions.has(PermissionFlagsBits.ManageMessages)) add("error", "Cargo Cidadão tem permissões administrativas: " + role.name);
  }
  for (const destination of destinations) {
    if (!destination.id) { add("warning", destination.name + ": não configurado."); continue; }
    const channel = channels.get(destination.id);
    if (!channel || (channel.type !== ChannelType.GuildText && !(destination.transcript && channel.type === ChannelType.GuildAnnouncement))) {
      add("error", destination.name + ": canal inexistente ou tipo inválido (" + destination.id + ").");
      continue;
    }
    if (channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) !== false)
      add("error", destination.name + ": visibilidade de @everyone não bloqueada.");
    for (const role of citizens) if (channel.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel))
      add("error", destination.name + ": visível ao cargo " + role.name + ".");
    const flags = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks, ...(destination.transcript ? [PermissionFlagsBits.AttachFiles] : [])];
    if (!channel.permissionsFor(me)?.has(flags)) add("error", destination.name + ": bot não tem todas as permissões de envio necessárias.");
  }
  return issues;
}
