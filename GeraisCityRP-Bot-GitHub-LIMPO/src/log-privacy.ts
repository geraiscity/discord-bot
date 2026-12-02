import { PermissionFlagsBits, type Guild, type GuildChannel } from "discord.js";

export function configuredCitizenIds(env: Readonly<Record<string,string|undefined>> = process.env): string[] {
  return [...new Set((env.CITIZEN_ROLE_IDS ?? "").split(",").map(id=>id.trim()).filter(Boolean))];
}

/** Nega publicação quando um cargo de acesso conhecido enxerga logs.
 * Não demonstra privacidade para todos os membros e combinações de cargos. */
export function privateLogVisibility(channel: Pick<GuildChannel,"permissionsFor">, guild: Guild, citizenIds: readonly string[]): boolean {
  if (channel.permissionsFor(guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) !== false) return false;
  for (const id of citizenIds) {
    const role = guild.roles.cache.get(id);
    if (!role || channel.permissionsFor(role)?.has(PermissionFlagsBits.ViewChannel) !== false) return false;
  }
  return true;
}
