import {
  AuditLogEvent,
  ChannelType,
  ChatInputCommandInteraction,
  Client,
  EmbedBuilder,
  Guild,
  GuildMember,
  Invite,
  Message,
  PermissionFlagsBits,
  PermissionsBitField,
  Role,
  TextChannel,
  type GuildBasedChannel,
  type PartialGuildMember,
} from "discord.js";
import { randomUUID } from "node:crypto";
import { WorkLimit, readBoundedBody } from "./resource-limits.js";
import { configuredCitizenIds, privateLogVisibility } from "./log-privacy.js";
import { initialAutomationApproval, automaticInterventionsAllowed } from "./security-policy.js";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  AuditEntryDeduper,
  SingleFlight,
  auditRoleDeltaMatches,
  auditPermissionChangeMatches,
  auditWebhookChannelMatches,
  shouldTimeoutJoinRisk,
  shouldExtendTimeout,
  detectSensitiveContent,
  isPrivilegedPermissionChange,
  isProtectedChannel,
  scoreJoinRisk,
  shouldQuarantineRoles,
  SlidingCounter,
  type SecurityMode,
} from "./security-core.js";
import { parseTicketTopic } from "./ticket-meta.js";
import { createGuildSnapshot, loadGuildSnapshot, previewGuildRestore, restoreGuildSnapshot, snapshotFilePath } from "./security-snapshot.js";
import {
  loadRecentSecurityIncidents,
  loadStateFromDatabase,
  persistSecurityIncident,
  recordAuditEvent,
  persistenceMode,
  cachedPersistenceMode,
  persistenceQueueStats,
  verificationAttemptCounts,
  saveStateToDatabase,
} from "./persistence.js";
import {
  buildVerificationPanelEmbed,
  effectiveMinAccountDays,
  cachedVerificationRoleId,
  exactEmailVerificationEnabled,
  loadVerificationConfig,
  saveVerificationConfig,
  serverUsesNativeVerification,
  verificationButtonRow,
  verificationEnvironment,
  verificationStateFile,
} from "./verification.js";

type AuditEvidence = { id: string; createdAt: number; reason: string | null };
type AuditCategory = "CHANNELS" | "ROLES" | "MODERATION" | "MEMBERS" | "SYSTEM" | "SECURITY";
type AuditPresentation = {
  category?: AuditCategory;
  observedAt?: number;
  evidence?: AuditEvidence;
  fields?: Array<{ name: string; value: string; inline?: boolean }>;
  severity?: "info" | "warning" | "critical";
};
function permissionNames(bits: bigint): string {
  return new PermissionsBitField(bits).toArray().join(", ") || "Nenhuma";
}
function safeAuditReason(reason: string | null | undefined): string {
  if (!reason?.trim()) return "Não informado";
  if (detectSensitiveContent(reason, { blockInvites: false, allowedInviteCodes: [], protectedTerms: securityEnvironment.protectedTerms }) ||
      /(?:password|senha|secret|segredo|token|api[_ -]?key|authorization|bearer)/i.test(reason)) return "Omitido por segurança";
  return reason.slice(0, 500);
}

const CRITICAL_PERMISSIONS =
  PermissionFlagsBits.Administrator |
  PermissionFlagsBits.ManageGuild |
  PermissionFlagsBits.ManageChannels |
  PermissionFlagsBits.ManageRoles |
  PermissionFlagsBits.ManageWebhooks |
  PermissionFlagsBits.BanMembers |
  PermissionFlagsBits.KickMembers |
  PermissionFlagsBits.ModerateMembers |
  PermissionFlagsBits.ManageMessages |
  PermissionFlagsBits.MentionEveryone |
  PermissionFlagsBits.ViewAuditLog;

const LOCKDOWN_MILLISECONDS = 15 * 60_000;
const STATE_FILE = resolve(process.env.SECURITY_STATE_FILE || ".data/gerais-shield-final.json");
const OWNER_COMMANDS = new Set(["painel", "painel-tickets", "reaction-role", "anunciar", "divulgar", "seguranca"]);

function csv(name: string): string[] {
  return (process.env[name] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

function numberEnv(name: string, fallback: number, min: number, max: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (value === "true") return true;
  if (value === "false") return false;
  return fallback;
}

export const securityEnvironment = {
  ownerId: process.env.SECURITY_OWNER_ID?.trim() ?? "",
  guildId: process.env.SECURITY_GUILD_ID?.trim() || process.env.DISCORD_GUILD_ID?.trim() || "",
  maintenance: process.env.SECURITY_MAINTENANCE === "true" || process.env.SECURITY_MODE === "alerta",
  defaultLogChannelId: process.env.SECURITY_ALERT_CHANNEL_ID?.trim() || process.env.SECURITY_LOG_CHANNEL_ID?.trim() || "",
  restrictManagementCommands: process.env.SECURITY_OWNER_ONLY_COMMANDS !== "false",
  blockInvites: process.env.SECURITY_BLOCK_INVITES !== "false",
  allowedInviteCodes: csv("SECURITY_ALLOWED_INVITES").map((code) => code.replace(/^.*\//, "").toLowerCase()),
  protectedTerms: csv("SECURITY_PROTECTED_TERMS").filter((term) => term.length >= 5),
  protectedChannelIds: csv("SECURITY_PRIVATE_CHANNEL_IDS"),
  strictTicketAcl: process.env.SECURITY_LOCK_TICKET_ACL !== "false",
  allowedTicketRoleIds: (process.env.MODERATION_ROLE_IDS ? csv("MODERATION_ROLE_IDS") : csv("MODERATION_ROLE_ID")),
  allowedTicketRoleNames: csv("MODERATION_ROLE_NAMES").map((name) => name.toLowerCase()),
  blockUnauthorizedInvites: boolEnv("SECURITY_BLOCK_UNAUTHORIZED_INVITES", true),
  joinThreshold: numberEnv("SECURITY_JOIN_THRESHOLD", 8, 4, 100),
  spamThreshold: numberEnv("SECURITY_SPAM_THRESHOLD", 6, 3, 30),
  destructiveThreshold: numberEnv("SECURITY_DESTRUCTIVE_THRESHOLD", 3, 2, 20),
  creationThreshold: numberEnv("SECURITY_CREATION_THRESHOLD", 6, 3, 30),
  riskThreshold: numberEnv("SECURITY_RISK_THRESHOLD", 7, 3, 20),
  quarantineMinutes: numberEnv("SECURITY_QUARANTINE_MINUTES", 15, 1, 1440),
  antiCopy: boolEnv("SECURITY_ANTI_COPY", true),
  blockMassCreation: boolEnv("SECURITY_BLOCK_MASS_CREATION", true),
  autoRestore: boolEnv("SECURITY_AUTO_RESTORE", false),
  autoSnapshots: boolEnv("SECURITY_AUTO_SNAPSHOTS", true),
  snapshotIntervalMinutes: numberEnv("SECURITY_SNAPSHOT_INTERVAL_MINUTES", 360, 30, 1440),
  allowedBotIds: csv("SECURITY_ALLOWED_BOT_IDS"),
  trustedAdminIds: csv("SECURITY_TRUSTED_ADMIN_IDS"),
};

interface Lockdown {
  guildId: string;
  previousLevel: number;
  expiresAt: number;
}

interface Incident {
  id: string;
  guildId: string;
  createdAt: number;
  title: string;
  details: string;
  urgent: boolean;
}

interface PersistedState {
  updatedAt?: number;
  enabled?: boolean;
  mode?: SecurityMode;
  logChannelId?: string;
  lockdown?: Lockdown | null;
  allowedBotIds?: string[];
  trustedAdminIds?: string[];
  incidents?: Incident[];
  safeMode?: boolean;
}

function validSnowflake(value: string): boolean { return /^\d{15,22}$/.test(value); }

function databaseStateKey(): string {
  return `security:${securityEnvironment.guildId || "default"}`;
}

export function isDangerousSelfRole(role: Role): boolean {
  return role.id === role.guild.id || role.managed ||
    securityEnvironment.allowedTicketRoleIds.includes(role.id) ||
    securityEnvironment.allowedTicketRoleNames.includes(role.name.toLowerCase()) ||
    (role.permissions.bitfield & CRITICAL_PERMISSIONS) !== 0n;
}

export class GeraisShield {
  private initialized = false;
  private automaticApproved = false;
  private activatingProtection = false;
  get enabled(): boolean { return this.initialized && validSnowflake(securityEnvironment.ownerId); }
  get mode(): SecurityMode { return this.canAutomate() ? "proteger" : "alerta"; }
  get safeMode(): boolean { return !this.canAutomate(); }
  logChannelId = securityEnvironment.defaultLogChannelId;
  private lockdown: Lockdown | null = null;
  private readonly joins = new SlidingCounter(20_000);
  private readonly messages = new SlidingCounter(10_000);
  private readonly violations = new SlidingCounter(60_000);
  private readonly destructive = new SlidingCounter(30_000);
  private readonly creations = new SlidingCounter(30_000);
  private readonly cooldown = new Map<string, number>();
  private lastCooldownCleanup = 0;
  private readonly auditRequests = new SingleFlight<Awaited<ReturnType<Guild['fetchAuditLogs']>>>();
  private readonly containmentInProgress = new Set<string>();
  private readonly auditDeduper = new AuditEntryDeduper();
  private pendingLockdown = false;
  private recoveringLockdown = false;
  private readonly observedPrivateChannels = new Set<string>();
  private readonly allowedBotIds = new Set(securityEnvironment.allowedBotIds);
  private readonly trustedAdminIds = new Set(securityEnvironment.trustedAdminIds);
  private incidents: Incident[] = [];
  private saveTimer: NodeJS.Timeout | null = null;
  private saveRunning: Promise<void> | null = null;
  private saveDirty = false;
  private lastStateSaveOk = false;
  private recoveryTimer: NodeJS.Timeout | null = null;
  private readonly auditDelivery = new WorkLimit(12);
  private readonly alertDelivery = new WorkLimit(8);
  private readonly urgentDelivery = new WorkLimit(4);
  resourceStats() { return { auditDelivery: this.auditDelivery.stats(), alertDelivery: this.alertDelivery.stats(), urgentDelivery: this.urgentDelivery.stats() }; }
  private readonly snapshotTimers = new Map<string, NodeJS.Timeout>();
  private lastUrgentAt = 0;
  private backupFailure = false;
  private backupInProgress = false;
  private lastBackupAt: number | null = null;
  private lastStorageCondition: string | null = null;
  private operationalTimer: NodeJS.Timeout | null = null;
  private operationalRunning = false;
  private lastRejectedWrites = 0;
  private autoRestoreRunning = false;

  constructor(private readonly client: Client) {}

  isOwner(userId: string): boolean { return Boolean(securityEnvironment.ownerId) && userId === securityEnvironment.ownerId; }
  isTargetGuild(guildId: string): boolean {
    return securityEnvironment.guildId ? securityEnvironment.guildId === guildId : this.client.guilds.cache.size === 1 && this.client.guilds.cache.has(guildId);
  }
  shouldRestrictCommand(name: string): boolean { return name === "seguranca" || (securityEnvironment.restrictManagementCommands && OWNER_COMMANDS.has(name)); }
  isActive(guildId: string): boolean { return Boolean(validSnowflake(securityEnvironment.ownerId) && this.enabled && this.isTargetGuild(guildId)); }
  isAllowedBot(userId: string): boolean { return userId === this.client.user?.id || this.allowedBotIds.has(userId); }
  isTrustedAdmin(userId: string): boolean { return this.isOwner(userId) || this.trustedAdminIds.has(userId); }
  private missingProtectionPermissions(guild: Guild): string[] {
    const required = [
      ["Ver registro de auditoria", PermissionFlagsBits.ViewAuditLog],
      ["Gerenciar servidor", PermissionFlagsBits.ManageGuild],
      ["Gerenciar canais", PermissionFlagsBits.ManageChannels],
      ["Gerenciar mensagens", PermissionFlagsBits.ManageMessages],
      ["Moderar membros", PermissionFlagsBits.ModerateMembers],
      ["Expulsar membros", PermissionFlagsBits.KickMembers],
      ["Banir membros", PermissionFlagsBits.BanMembers],
      ["Gerenciar cargos", PermissionFlagsBits.ManageRoles],
      ["Gerenciar webhooks", PermissionFlagsBits.ManageWebhooks],
    ] as const;
    return required.filter(([,flag]) => !guild.members.me?.permissions.has(flag)).map(([label]) => label);
  }
  citizenRoleIds(guildId: string): string[] {
    const role = cachedVerificationRoleId(guildId);
    return [...new Set([...configuredCitizenIds(), ...(role ? [role] : [])])];
  }
  private privateAlertChannelReady(guild: Guild): boolean {
    const channel = guild.channels.cache.get(this.logChannelId);
    const me = guild.members.me;
    return channel?.type === ChannelType.GuildText && !!me &&
      privateLogVisibility(channel, guild, this.citizenRoleIds(guild.id)) &&
      channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks]) === true;
  }
  private canAutomate(): boolean {
    const guild = securityEnvironment.guildId ? this.client.guilds.cache.get(securityEnvironment.guildId) :
      this.client.guilds.cache.size === 1 ? this.client.guilds.cache.first() : undefined;
    return automaticInterventionsAllowed(this.automaticApproved && !this.activatingProtection, securityEnvironment.maintenance,
      this.enabled && !!guild && this.missingProtectionPermissions(guild).length === 0 && this.privateAlertChannelReady(guild));
  }


  panelState() {
    return {
      enabled: this.enabled,
      mode: this.mode,
      safeMode: this.safeMode,
      automationApproved: this.automaticApproved,
      maintenance: securityEnvironment.maintenance,
      backupFailure: this.backupFailure,
      antiCopy: securityEnvironment.antiCopy,
      autoSnapshots: securityEnvironment.autoSnapshots,
      autoRestore: securityEnvironment.autoRestore,
      strictTicketAcl: securityEnvironment.strictTicketAcl,
      lastBackupAt: this.lastBackupAt,
      logChannelId: this.logChannelId || null,
      incidentCount: this.incidents.length,
      allowedBotCount: this.allowedBotIds.size,
      trustedAdminCount: this.trustedAdminIds.size,
    };
  }

  private panelDenied(userId: string, guild: Guild): string | null {
    if (!this.isOwner(userId)) return "⛔ Apenas o proprietário configurado pode controlar o Shield.";
    if (!this.isTargetGuild(guild.id)) return "O Shield só pode ser administrado no servidor configurado.";
    return null;
  }

  async panelAction(
    guild: Guild,
    userId: string,
    action: string,
    params: { targetId?: string; channelId?: string; roleId?: string; incidentId?: string; minAccountDays?: number } = {},
  ): Promise<{ content?: string; embeds?: EmbedBuilder[] }> {
    const denied = this.panelDenied(userId, guild);
    if (denied) return { content: denied };

    if (action === "status") {
      const perms = guild.members.me?.permissions;
      const needed = [
        ["Ver Registro de Auditoria", PermissionFlagsBits.ViewAuditLog],
        ["Gerenciar Servidor", PermissionFlagsBits.ManageGuild],
        ["Gerenciar Canais", PermissionFlagsBits.ManageChannels],
        ["Gerenciar Mensagens", PermissionFlagsBits.ManageMessages],
        ["Moderar Membros", PermissionFlagsBits.ModerateMembers],
        ["Expulsar Membros", PermissionFlagsBits.KickMembers],
        ["Banir Membros", PermissionFlagsBits.BanMembers],
        ["Gerenciar Cargos", PermissionFlagsBits.ManageRoles],
        ["Gerenciar Webhooks", PermissionFlagsBits.ManageWebhooks],
      ] as const;
      const missing = needed.filter(([, bit]) => !perms?.has(bit)).map(([name]) => name);
      const snapshot = await loadGuildSnapshot(guild.id);
      const verification = await loadVerificationConfig();
      const storage = cachedPersistenceMode();
      const queue = persistenceQueueStats();
      return {
        embeds: [new EmbedBuilder()
          .setColor(this.enabled ? (this.safeMode ? 0xfee75c : 0x57f287) : 0x747f8d)
          .setTitle("🛡️ Shield • Status")
          .addFields(
            { name: "Estado", value: this.enabled ? "🟢 Ligado" : "🔴 Desligado", inline: true },
            { name: "Modo", value: this.mode === "proteger" ? "Proteção automática" : "Somente alertas", inline: true },
            
            { name: "Anti-cópia", value: securityEnvironment.antiCopy ? "Ativo" : "Desativado", inline: true },
            { name: "Risk Score", value: `Limite: **${securityEnvironment.riskThreshold}**`, inline: true },
            { name: "Anti-nuke", value: `${securityEnvironment.destructiveThreshold} ações / 30s`, inline: true },
            { name: "Logs", value: this.logChannelId ? `<#${this.logChannelId}>` : "Canal privado não configurado", inline: false },
            { name: "Snapshot", value: snapshot ? `Salvo <t:${Math.floor(snapshot.createdAt / 1000)}:R> • ${snapshot.roles.length} cargos • ${snapshot.channels.length} canais` : "Nenhum snapshot salvo", inline: false },
            { name: "Verificação", value: verification?.enabled ? `Ativa em <#${verification.channelId}> → <@&${verification.roleId}>` : "Não configurada/desativada", inline: false },
            { name: "Persistência", value: storage === "postgresql" ? "PostgreSQL + fallback local" : "Arquivo local", inline: true },
            { name: "Permissões faltantes", value: missing.length ? missing.join(", ") + "\nCorrija em Configurações → Cargos → cargo do bot." : "Nenhuma detectada", inline: false },
            { name: "Canal privado", value: this.privateAlertChannelReady(guild) ? "Acesso confirmado pelo cache" : "Revise canal de logs, @everyone e permissões de envio.", inline: false },
            { name: "Fila de registros", value: `${queue.pending ?? "Ainda não carregada"} pendentes • ${queue.rejectedWrites} recusas nesta sessão`, inline: false },
            { name: "Intervenções", value: this.canAutomate() ? "Habilitadas; sujeitas à hierarquia e regras" : "Aguardam confirmação, permissões ou manutenção.", inline: false },
          )
          .setTimestamp()],
      };
    }

    if (["toggle", "mode", "safe"].includes(action)) return { content: "O monitoramento do Shield é permanente. Use o novo painel." };

    if (action === "protection_confirm") {
      if (this.automaticApproved) return { content: "A proteção automática já foi aprovada. Consulte o diagnóstico." };
      if (!this.enabled) return { content: "A configuração do proprietário ainda não está válida." };
      if (securityEnvironment.maintenance) return { content: "Manutenção definida no host. Revise SECURITY_MAINTENANCE e SECURITY_MODE antes de concluir." };
      if (this.activatingProtection) return { content: "Já existe uma validação de proteção em andamento." };
      this.activatingProtection = true;
      try {
        await guild.members.fetchMe({ force: true });
        await guild.roles.fetch();
        await loadVerificationConfig();
        if (!this.citizenRoleIds(guild.id).length) return { content: "Configure primeiro a verificação de membros ou CITIZEN_ROLE_IDS para validar a privacidade do cargo Cidadão." };
        const missing = this.missingProtectionPermissions(guild);
        if (missing.length) return { content: "Permissões faltantes: " + missing.join(", ") };
        if (!this.logChannelId) return { content: "Configure primeiro um canal privado de segurança." };
        const refreshed = await guild.channels.fetch(this.logChannelId, { force: true }).catch(() => null);
        if (!refreshed || !this.privateAlertChannelReady(guild)) return { content: "Canal privado de segurança indisponível. Revise as permissões." };
        const delivered = await this.alert(guild, "Validação da proteção automática", "Teste de entrega antes da conclusão da configuração.");
        if (!delivered) return { content: "A entrega do alerta falhou. A configuração não foi concluída." };
        this.automaticApproved = true;
        this.queueSave();
        await this.flushState();
        if (!this.lastStateSaveOk) {
          this.automaticApproved = false;
          this.queueSave();
          return { content: "Não foi possível gravar a autorização localmente. Monitoramento continua ativo; intervenções aguardam armazenamento." };
        }
        return { content: "✅ Configuração concluída. O Shield seguirá monitorando e aplicando intervenções conforme as regras e permissões disponíveis." };
      } finally { this.activatingProtection = false; }
    }

    if (action === "release") {
      const restored = await this.restoreLockdown(guild);
      return { content: restored ? "🔓 Bloqueio de raid revertido." : "Não existe bloqueio automático ativo." };
    }

    if (action === "test") {
      const delivered = await this.alert(guild, "Alerta de teste", "Teste de entrega do canal privado de segurança.");
      return { content: delivered ? "📣 Alerta de teste enviado." : "⚠️ Alerta registrado, mas não entregue. Confira o canal privado e as permissões do bot." };
    }

    if (action === "incidents") {
      const latest = this.incidents.filter(item => item.guildId === guild.id).slice(-10).reverse();
      const text = latest.length
        ? latest.map((item) => `**${item.urgent ? "🚨" : "🛡️"} ${item.title}** • <t:${Math.floor(item.createdAt / 1000)}:R>\n\`${item.id}\` • ${item.details.slice(0, 220)}`).join("\n\n")
        : "Nenhum incidente armazenado.";
      return { embeds: [new EmbedBuilder().setTitle("📋 Últimos incidentes").setDescription(text.slice(0, 3900)).setColor(0x5865f2)] };
    }

    if (action === "incident") {
      const id = params.incidentId?.trim() ?? "";
      const incident = this.incidents.find((item) => item.id === id && item.guildId === guild.id);
      if (!incident) return { content: "Incidente não encontrado no histórico local." };
      return {
        embeds: [new EmbedBuilder()
          .setColor(incident.urgent ? 0xed4245 : 0x5865f2)
          .setTitle(`${incident.urgent ? "🚨" : "🛡️"} Incidente ${incident.id}`)
          .setDescription(incident.details.slice(0, 3900))
          .addFields(
            { name: "Tipo", value: incident.title, inline: true },
            { name: "Data", value: `<t:${Math.floor(incident.createdAt / 1000)}:F>`, inline: true },
            { name: "Urgência", value: incident.urgent ? "Crítica" : "Normal", inline: true },
          )],
      };
    }

    if (action === "snapshot_create") {
      const snapshot = await createGuildSnapshot(guild);
      this.lastBackupAt = snapshot.createdAt;
      this.backupFailure = false;
      await this.alert(guild, "Snapshot atualizado", "O proprietário atualizou manualmente o backup estrutural do servidor.");
      return { content: `✅ Snapshot criado: **${snapshot.roles.length} cargos** e **${snapshot.channels.length} canais**.` };
    }

    if (action === "snapshot_preview") {
      const snapshot = await loadGuildSnapshot(guild.id);
      if (!snapshot) return { content: "Nenhum snapshot válido foi encontrado para este servidor." };
      const preview = await previewGuildRestore(guild, snapshot);
      const roleNames = preview.missingRoles.slice(0, 12).map((item) => `• ${item.name}`).join("\n") || "Nenhum";
      const channelNames = preview.missingChannels.slice(0, 12).map((item) => `• ${item.name}`).join("\n") || "Nenhum";
      return {
        embeds: [new EmbedBuilder()
          .setColor(0xfee75c)
          .setTitle("♻️ Prévia de restauração")
          .setDescription("Nenhuma alteração foi feita.")
          .addFields(
            { name: `Cargos ausentes (${preview.missingRoles.length})`, value: roleNames.slice(0, 1000) },
            { name: `Canais ausentes (${preview.missingChannels.length})`, value: channelNames.slice(0, 1000) },
            { name: "Tipos não suportados", value: `${preview.unsupportedChannels}`, inline: true },
          )],
      };
    }

    if (action === "snapshot_restore") {
      const snapshot = await loadGuildSnapshot(guild.id);
      if (!snapshot) return { content: "Nenhum snapshot válido foi encontrado para este servidor." };
      const report = await restoreGuildSnapshot(guild, snapshot);
      await this.alert(guild, "Restauração de snapshot executada", `Cargos: ${report.rolesCreated} • canais: ${report.channelsCreated} • ignorados: ${report.skipped}.`, true);
      return { content: `♻️ Restauração concluída. Cargos: **${report.rolesCreated}** • canais: **${report.channelsCreated}** • ignorados: **${report.skipped}**.` };
    }

    if (action === "bot_list") {
      return { content: this.allowedBotIds.size ? `Bots permitidos:\n${[...this.allowedBotIds].map((id) => `• <@${id}> (\`${id}\`)`).join("\n")}` : "Nenhum bot adicional está na allowlist." };
    }

    if (action === "bot_add" || action === "bot_remove") {
      const targetId = params.targetId?.trim() ?? "";
      if (!validSnowflake(targetId)) return { content: "Informe um ID de usuário válido." };
      const user = await this.client.users.fetch(targetId).catch(() => null);
      if (!user?.bot) return { content: "O ID informado não pertence a uma conta de bot." };
      if (action === "bot_add") this.allowedBotIds.add(targetId); else this.allowedBotIds.delete(targetId);
      this.queueSave();
      return { content: action === "bot_add" ? `✅ <@${targetId}> entrou na allowlist anti-cópia.` : `🗑️ <@${targetId}> foi removido da allowlist.` };
    }

    if (action === "team_list") {
      return { content: this.trustedAdminIds.size ? `Equipe confiável:\n${[...this.trustedAdminIds].map((id) => `• <@${id}> (\`${id}\`)`).join("\n")}` : "Nenhum administrador adicional está marcado como confiável." };
    }

    if (action === "team_add" || action === "team_remove") {
      const targetId = params.targetId?.trim() ?? "";
      if (!validSnowflake(targetId)) return { content: "Informe um ID de usuário válido." };
      const user = await this.client.users.fetch(targetId).catch(() => null);
      if (!user || user.bot) return { content: "Informe o ID de uma pessoa válida." };
      if (action === "team_add") this.trustedAdminIds.add(targetId); else this.trustedAdminIds.delete(targetId);
      this.queueSave();
      return { content: action === "team_add" ? `✅ <@${targetId}> adicionado à equipe confiável.` : `🗑️ <@${targetId}> removido da equipe confiável.` };
    }

    if (action === "log_channel") {
      const channelId = params.channelId?.trim() ?? "";
      if (!validSnowflake(channelId)) return { content: "Informe um ID de canal válido." };
      const channel = await guild.channels.fetch(channelId, { force: true }).catch(() => null);
      if (!channel || channel.type !== ChannelType.GuildText || !privateLogVisibility(channel, guild, this.citizenRoleIds(guild.id))) {
        return { content: "Escolha um canal privado, invisível para @everyone e cargos Cidadão conhecidos." };
      }
      this.logChannelId = channel.id;
      this.queueSave();
      const delivered = await this.alert(guild, "Canal de segurança configurado", "Este canal receberá os incidentes privados do Shield.");
      return { content: delivered ? `✅ Canal de segurança configurado: <#${channel.id}>.` : "Canal selecionado, mas alerta não entregue. Confira permissões." };
    }

    if (action === "verification_status") {
      const current = await loadVerificationConfig();
      const counts = await verificationAttemptCounts(guild.id);
      return {
        embeds: [new EmbedBuilder()
          .setColor(current?.enabled ? 0x57f287 : 0x747f8d)
          .setTitle("✅ Verificação de membros")
          .addFields(
            { name: "Estado", value: current?.enabled ? "Ativa" : "Desativada/não configurada", inline: true },
            { name: "Idade mínima", value: `${effectiveMinAccountDays(current)} dias`, inline: true },
            { name: "E-mail", value: exactEmailVerificationEnabled() ? "OAuth2 exato" : serverUsesNativeVerification(guild) ? "Verificação nativa" : "Sem checagem exata", inline: false },
            { name: "Canal", value: current?.channelId ? `<#${current.channelId}>` : "—", inline: true },
            { name: "Cargo", value: current?.roleId ? `<@&${current.roleId}>` : "—", inline: true },
            { name: "Tentativas gravadas no PostgreSQL", value: counts ? `Aprovadas: ${counts.approved} • Recusadas: ${counts.denied}` : "Banco indisponível; totais não confirmados", inline: false },
          )],
      };
    }

    if (action === "verification_disable") {
      const current = await loadVerificationConfig();
      if (!current) return { content: "Nenhuma verificação estava configurada." };
      await saveVerificationConfig({ ...current, enabled: false, updatedAt: Date.now() });
      return { content: "⛔ Verificação automática desativada." };
    }

    if (action === "verification_publish") {
      const channelId = params.channelId?.trim() ?? "";
      const roleId = params.roleId?.trim() ?? "";
      if (!validSnowflake(channelId) || !validSnowflake(roleId)) return { content: "Informe IDs válidos de canal e cargo." };
      const current = await loadVerificationConfig();
      const minDays = params.minAccountDays ?? effectiveMinAccountDays(current);
      if (!Number.isInteger(minDays) || minDays < 1 || minDays > 3650) return { content: "Idade mínima deve ser de 1 a 3650 dias." };
      const channel = await guild.channels.fetch(channelId, { force: true }).catch(() => null);
      const role = await guild.roles.fetch(roleId, { force: true }).catch(() => null);
      if (!channel || channel.type !== ChannelType.GuildText) return { content: "Escolha um canal de texto válido." };
      if (!role) return { content: "Não foi possível consultar o cargo." };
      if (role.id === guild.id || role.managed || securityEnvironment.allowedTicketRoleIds.includes(role.id) || securityEnvironment.allowedTicketRoleNames.includes(role.name.toLowerCase()) || isDangerousSelfRole(role)) return { content: "Por segurança, o cargo de verificação não pode possuir permissões administrativas/moderação." };
      if (!role.editable) return { content: "Coloque o cargo do bot acima do cargo de verificação na hierarquia." };
      if (!exactEmailVerificationEnabled() && verificationEnvironment.requireNativeDiscordVerification && !serverUsesNativeVerification(guild)) {
        return { content: "Ative pelo menos o nível Baixo de verificação nativa do Discord ou configure o OAuth2 antes de publicar." };
      }
      const me = guild.members.me;
      const permissions = me ? channel.permissionsFor(me) : null;
      if (!permissions?.has(PermissionFlagsBits.ViewChannel) || !permissions.has(PermissionFlagsBits.SendMessages) || !permissions.has(PermissionFlagsBits.EmbedLinks)) {
        return { content: "O bot precisa de Ver Canal, Enviar Mensagens e Incorporar Links nesse canal." };
      }
      const posted = await channel.send({ embeds: [buildVerificationPanelEmbed(role, minDays)], components: [verificationButtonRow()], allowedMentions: { parse: [] } });
      try { await saveVerificationConfig({ enabled: true, guildId: guild.id, channelId: channel.id, roleId: role.id, minAccountDays: minDays, updatedAt: Date.now() }); }
      catch (error) { await posted.delete().catch(() => undefined); throw error; }
      return { content: `✅ Painel de verificação publicado em <#${channel.id}> com o cargo <@&${role.id}>.` };
    }

    return { content: "Ação de segurança desconhecida." };
  }

  private isCooling(key: string, intervalMs: number): boolean {
    const now = Date.now();
    if ((this.cooldown.get(key) ?? 0) > now) return true;
    if (now - this.lastCooldownCleanup >= 15_000) {
      for (const [id, expires] of this.cooldown) if (expires <= now) this.cooldown.delete(id);
      this.lastCooldownCleanup = now;
    }
    // Limite de memória: mantém cooldowns existentes; ações novas seguem sem cache.
    if (this.cooldown.size < 20_000 || this.cooldown.has(key)) this.cooldown.set(key, now + intervalMs);
    return false;
  }

  async initialize(): Promise<void> {
    let stored = await loadStateFromDatabase<PersistedState>(databaseStateKey());
    {
      try {
        const local = JSON.parse(await readFile(STATE_FILE, "utf8")) as PersistedState;
        if (local && (!stored || (local.updatedAt ?? 0) > (stored.updatedAt ?? 0))) stored = local;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("Shield: estado anterior inválido ou inacessível:", error);
      }
    }
    if (stored) {
      this.automaticApproved = initialAutomationApproval(stored);
      if (typeof stored.logChannelId === "string" && (!stored.logChannelId || validSnowflake(stored.logChannelId))) this.logChannelId = stored.logChannelId;
      if (stored.lockdown && this.isTargetGuild(stored.lockdown.guildId) && Number.isFinite(stored.lockdown.expiresAt) && Number.isInteger(stored.lockdown.previousLevel) && stored.lockdown.previousLevel >= 0 && stored.lockdown.previousLevel < 4) this.lockdown = stored.lockdown;
      for (const id of Array.isArray(stored.allowedBotIds) ? stored.allowedBotIds : []) if (typeof id === "string" && validSnowflake(id)) this.allowedBotIds.add(id);
      for (const id of Array.isArray(stored.trustedAdminIds) ? stored.trustedAdminIds : []) if (typeof id === "string" && validSnowflake(id)) this.trustedAdminIds.add(id);
      this.incidents = (Array.isArray(stored.incidents) ? stored.incidents : [])
        .filter((item) => item && typeof item.id === "string" && typeof item.title === "string" && typeof item.details === "string" && Number.isFinite(item.createdAt))
        .map((item) => ({ ...item, guildId: item.guildId || securityEnvironment.guildId || "unknown" }))
        .slice(-200);
    }
    if (securityEnvironment.guildId) {
      const databaseIncidents = await loadRecentSecurityIncidents(securityEnvironment.guildId, 200);
      this.incidents = [...new Map([...databaseIncidents, ...this.incidents].map(item => [item.id, item])).values()].sort((a,b) => a.createdAt - b.createdAt).slice(-200);
    }
    if (!securityEnvironment.ownerId || !validSnowflake(securityEnvironment.ownerId)) {
      console.error("SHIELD: configure SECURITY_OWNER_ID para autorizar a proteção.");
    }
    await loadVerificationConfig();
    this.initialized = true;
    if (!this.logChannelId) console.warn("Shield: sem canal de logs; alertas ficarão registrados sem envio por DM.");

    for (const guild of this.client.guilds.cache.values()) {
      if (!this.isTargetGuild(guild.id)) continue;
      for (const channel of guild.channels.cache.values()) {
        if ("topic" in channel && typeof channel.topic === "string" && channel.topic.startsWith("ticket:")) this.observedPrivateChannels.add(channel.id);
      }
      if (securityEnvironment.autoSnapshots) this.startSnapshotLoop(guild);
      this.startOperationalMonitor(guild);
    }
    if (this.lockdown) {
      const guild = this.client.guilds.cache.get(this.lockdown.guildId);
      if (guild) this.scheduleRecovery(guild);
    }
  }

  private queueSave(): void {
    this.saveDirty = true;
    if (this.saveTimer || this.saveRunning) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.drainState();
    }, 1500);
    this.saveTimer.unref();
  }

  private drainState(): Promise<void> {
    if (this.saveRunning) return this.saveRunning;
    if (!this.saveDirty) return Promise.resolve();
    this.saveRunning = (async () => {
      while (this.saveDirty) {
        this.saveDirty = false;
        await this.save();
      }
    })().finally(() => { this.saveRunning = null; if (this.saveDirty) this.queueSave(); });
    return this.saveRunning;
  }

  async flushState(): Promise<void> {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    await this.drainState();
    if (this.saveDirty) await this.drainState();
  }

  private async save(): Promise<void> {
    try {
      await mkdir(dirname(STATE_FILE), { recursive: true });
      const tempfile = `${STATE_FILE}.${process.pid}.tmp`;
      const state: PersistedState = {
        updatedAt: Date.now(),
        enabled: true,
        mode: this.automaticApproved ? "proteger" : "alerta",
        logChannelId: this.logChannelId,
        lockdown: this.lockdown,
        allowedBotIds: [...this.allowedBotIds],
        trustedAdminIds: [...this.trustedAdminIds],
        incidents: this.incidents.slice(-200),
        safeMode: !this.automaticApproved,
      };
      await writeFile(tempfile, JSON.stringify(state, null, 2), { mode: 0o600 });
      await rename(tempfile, STATE_FILE);
      this.lastStateSaveOk = true;
      await saveStateToDatabase(databaseStateKey(), state);
    } catch (error) {
      this.lastStateSaveOk = false;
      console.error("Shield: não foi possível persistir o estado.", error);
    }
  }

  private recordIncident(guildId: string, title: string, details: string, urgent: boolean): Incident {
    const incident: Incident = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      guildId,
      createdAt: Date.now(),
      title,
      details: details.slice(0, 1500),
      urgent,
    };
    this.incidents.push(incident);
    if (this.incidents.length > 200) this.incidents.splice(0, this.incidents.length - 200);
    if (urgent) this.lastUrgentAt = Date.now();
    this.queueSave();
    void persistSecurityIncident(incident);
    return incident;
  }

  private async auditLog(guild: Guild, title: string, details: string, presentation: AuditPresentation = {}): Promise<void> {
    const observedAt = presentation.observedAt ?? Date.now();
    const eventId = randomUUID();
    const id = (presentation.category && process.env[`AUDIT_${presentation.category}_CHANNEL_ID`]?.trim()) || process.env.GERAIS_LOG_CHANNEL_ID?.trim() || process.env.TICKET_LOG_CHANNEL_ID?.trim() || this.logChannelId;
    if (!this.isTargetGuild(guild.id)) return;
    await recordAuditEvent({ id: eventId, guildId: guild.id, category: presentation.category ?? "SYSTEM", title, createdAt: observedAt,
      payload: { details, fields: presentation.fields ?? [], severity: presentation.severity ?? "info", evidence: presentation.evidence ? { ...presentation.evidence, reason: safeAuditReason(presentation.evidence.reason) } : null } });
    if (!id) return;
    const release = this.auditDelivery.acquire();
    if (!release) {
      if (!this.isCooling(`audit-overload:${guild.id}`, 60_000)) console.warn("[AUDITORIA] Limite de entrega simultânea; confira a fila de persistência.");
      return;
    }
    try {
    const channel = await guild.channels.fetch(id).catch(() => null);
    const me = guild.members.me;
    if (channel?.type !== ChannelType.GuildText ||
        !privateLogVisibility(channel, guild, this.citizenRoleIds(guild.id)) ||
        !me || !channel.permissionsFor(me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])) {
      if (!this.isCooling(`audit-log-failure:${guild.id}:${id}`, 60_000)) console.warn("[AUDITORIA] Canal privado de logs indisponível:", guild.id);
      return;
    }
    const embed = new EmbedBuilder()
      .setColor(presentation.severity === "critical" ? 0xed4245 : presentation.severity === "warning" ? 0xfaa61a : 0x5865f2)
      .setTitle(`AUDITORIA | ${title}`.slice(0, 256))
      .setDescription(details.slice(0, 1800))
      .addFields(
        { name: "Servidor", value: `${guild.name} (\`${guild.id}\`)`, inline: true },
        { name: "Evento observado", value: `<t:${Math.floor(observedAt / 1000)}:F> • ${new Date(observedAt).toISOString()}`, inline: false },
        { name: "Origem", value: presentation.evidence ? `Audit Log do Discord • \`${presentation.evidence.id}\` • <t:${Math.floor(presentation.evidence.createdAt / 1000)}:F>` : "Evento recebido do Discord; registro de auditoria específico não confirmado", inline: false },
        { name: "Motivo registrado", value: presentation.evidence ? safeAuditReason(presentation.evidence.reason) : "Indisponível", inline: false },
      )
      .setFooter({ text: `Evento ${eventId} • auditoria privada` })
      .setTimestamp(observedAt);
    let budget = 2300;
    let count = 0;
    let truncated = false;
    for (const field of presentation.fields ?? []) {
      if (count++ >= 20) { truncated = true; break; }
      const name = field.name.slice(0, 256);
      const limit = Math.min(1024, budget - name.length);
      if (limit < 1) { truncated = true; break; }
      const value = field.value.length > limit ? field.value.slice(0, limit - 1) + "…" : field.value;
      if (!value) continue;
      if (value !== field.value || name !== field.name) truncated = true;
      embed.addFields({ ...field, name, value });
      budget -= name.length + value.length;
    }
    if (truncated) embed.addFields({ name: "Limite de exibição", value: "Parte dos detalhes foi abreviada para respeitar os limites do Discord." });
    await channel.send({ embeds: [embed], allowedMentions: { parse: [] } }).catch(() => {
      if (!this.isCooling(`audit-log-send:${guild.id}:${id}`, 60_000)) console.warn("[AUDITORIA] Falha ao enviar log:", guild.id);
    });
    } finally { release(); }
  }

  private async actorLabel(actorId: string | null): Promise<string> {
    if (!actorId) return "Não confirmado pelo Audit Log";
    const user = this.client.users.cache.get(actorId) ?? await this.client.users.fetch(actorId, { cache: false }).catch(() => null);
    return `${user?.tag ?? "Nome indisponível"} (\`${actorId}\`)`;
  }

  private async alert(guild: Guild, title: string, details: string, urgent = false): Promise<boolean> {
    const incident = this.recordIncident(guild.id, title, details, urgent);
    const release = (urgent ? this.urgentDelivery : this.alertDelivery).acquire();
    if (!release) {
      if (!this.isCooling(`alert-overload:${guild.id}`, 60_000)) console.warn("[Shield] Limite de entrega de alertas; incidentes registrados localmente quando possível.");
      return false;
    }
    try {
    const embed = new EmbedBuilder()
      .setColor(urgent ? 0xed4245 : 0xfaa61a)
      .setTitle(`${urgent ? "🚨" : "🛡️"} ${title}`)
      .setDescription(details.slice(0, 3800))
      .addFields({ name: "Incidente", value: `\`${incident.id}\``, inline: true })
      .setFooter({ text: "Shield • logs privados • conteúdo sensível não é reproduzido" })
      .setTimestamp();
    if (this.logChannelId) {
      const channel = await guild.channels.fetch(this.logChannelId).catch(() => null);
      if (channel?.type === ChannelType.GuildText) {
        if (privateLogVisibility(channel, guild, this.citizenRoleIds(guild.id))) {
          const ok = await channel.send({ embeds: [embed], allowedMentions: { parse: [] } }).then(() => true).catch(() => false);
          if (ok) return true;
        } else if (!this.isCooling(`public_logs:${guild.id}`, 3600_000)) {
          console.error("Shield: privacidade de logs não confirmada. Recusando publicar nele.");
        }
      }
    }
    // Sem fallback por DM: o incidente permanece registrado e a falha é sinalizada no console.
    if (!this.isCooling(`alert-delivery:${guild.id}`, 60_000)) console.warn(`[Shield] ${guild.id}: alerta privado não entregue.`);
    return false;
    } finally { release(); }
  }

  async auditPanelAction(guild: Guild, userId: string, action: string, outcome: string, targetId?: string): Promise<void> {
    if (!this.isOwner(userId) || !this.isTargetGuild(guild.id)) return;
    await this.auditLog(guild, "Ação no painel administrativo", `Responsável: ${await this.actorLabel(userId)}\nAção: ${action}\nAlvo: ${targetId ?? "Não informado"}\nResposta: ${outcome.slice(0,500)}`, { category:"SECURITY" });
  }

  private startOperationalMonitor(guild: Guild): void {
    if (this.operationalTimer) return;
    const check = async () => {
      if (this.operationalRunning || !this.isActive(guild.id)) return;
      this.operationalRunning = true;
      try {
        const queue = persistenceQueueStats();
        const condition = !process.env.DATABASE_URL?.trim() ? "local" : queue.databaseHealthy ? "online" : "offline";
        if (condition !== this.lastStorageCondition) {
          const previous = this.lastStorageCondition;
          this.lastStorageCondition = condition;
          if (condition === "offline") await this.alert(guild,"Banco indisponível","Registros usam fila local limitada. Revise a conexão do PostgreSQL.");
          else if (condition === "online" && previous === "offline") await this.alert(guild,"Banco reconectado","A conexão voltou; confira os registros pendentes.");
        }
        if (queue.rejectedWrites > this.lastRejectedWrites) {
          const delta=queue.rejectedWrites-this.lastRejectedWrites;
          this.lastRejectedWrites=queue.rejectedWrites;
          await this.alert(guild,"Falha de armazenamento",`${delta} novas gravações recusadas. Confira espaço e permissões do volume local.`,true);
        }
      } finally { this.operationalRunning=false; }
    };
    this.operationalTimer=setInterval(()=>{void check().catch(()=>console.warn("[Shield] Diagnóstico operacional indisponível."));},60_000);
    this.operationalTimer.unref();
  }

  private startSnapshotLoop(guild: Guild): void {
    if (this.snapshotTimers.has(guild.id)) return;
    const interval = securityEnvironment.snapshotIntervalMinutes * 60_000;
    const takeSafeSnapshot = async () => {
      if (!this.isActive(guild.id) || this.backupInProgress || this.autoRestoreRunning || this.lockdown || Date.now()-this.lastUrgentAt<10*60_000) return;
      this.backupInProgress=true;
      try {
        const existing=await loadGuildSnapshot(guild.id);
        this.lastBackupAt=existing?.createdAt??null;
        if (!existing || Date.now()-existing.createdAt>=interval) {
          const snapshot=await createGuildSnapshot(guild);
          this.lastBackupAt=snapshot.createdAt;
          if(this.backupFailure) await this.alert(guild,"Backup recuperado","Novo backup estrutural salvo.");
          this.backupFailure=false;
        }
      } catch {
        if(!this.backupFailure) {
          this.backupFailure=true;
          await this.alert(guild,"Falha no backup automático","Revise permissões e armazenamento. O backup anterior foi preservado quando disponível.",true);
        }
      } finally {this.backupInProgress=false;}
    };
    const run=()=>{void takeSafeSnapshot().catch(()=>console.warn("[Shield] Falha no diagnóstico de backup."));};
    setTimeout(run,15_000).unref();
    const timer=setInterval(run,Math.min(interval,5*60_000));
    timer.unref();
    this.snapshotTimers.set(guild.id,timer);
  }

  async handleCommand(interaction: ChatInputCommandInteraction): Promise<void> {
    if (!this.isOwner(interaction.user.id)) {
      await interaction.reply({ content: "⛔ Apenas o proprietário configurado pode controlar o Shield.", ephemeral: true });
      return;
    }
    if (!interaction.guild || !this.isTargetGuild(interaction.guild.id)) {
      await interaction.reply({ content: "O Shield só pode ser administrado no servidor configurado.", ephemeral: true });
      return;
    }

    const group = interaction.options.getSubcommandGroup(true);
    const subcommand = interaction.options.getSubcommand(true);

    if (group === "bots") {
      if (subcommand === "listar") {
        await interaction.reply({
          content: this.allowedBotIds.size
            ? `Bots permitidos:\n${[...this.allowedBotIds].map((id) => `• <@${id}> (\`${id}\`)`).join("\n")}`
            : "Nenhum bot adicional está na allowlist.",
          ephemeral: true,
        });
        return;
      }
      const user = interaction.options.getUser("usuario", true);
      if (!user.bot) {
        await interaction.reply({ content: "Escolha uma conta de bot.", ephemeral: true });
        return;
      }
      if (subcommand === "permitir") this.allowedBotIds.add(user.id);
      else this.allowedBotIds.delete(user.id);
      this.queueSave();
      await interaction.reply({
        content: subcommand === "permitir"
          ? `✅ ${user} entrou na allowlist anti-cópia.`
          : `🗑️ ${user} foi removido da allowlist anti-cópia.`,
        ephemeral: true,
      });
      return;
    }

    if (group === "equipe") {
      if (subcommand === "listar") {
        await interaction.reply({
          content: this.trustedAdminIds.size
            ? `Administradores confiáveis:\n${[...this.trustedAdminIds].map((id) => `• <@${id}> (\`${id}\`)`).join("\n")}`
            : "Nenhum administrador adicional está marcado como confiável.",
          ephemeral: true,
        });
        return;
      }
      const user = interaction.options.getUser("usuario", true);
      if (subcommand === "adicionar") this.trustedAdminIds.add(user.id);
      else this.trustedAdminIds.delete(user.id);
      this.queueSave();
      await interaction.reply({
        content: subcommand === "adicionar"
          ? `✅ ${user} marcado como confiável para alterações administrativas isoladas.`
          : `🗑️ ${user} removido da lista de confiáveis.`,
        ephemeral: true,
      });
      return;
    }

    if (group === "geral") {
      if (subcommand === "status") {
        const perms = interaction.guild.members.me?.permissions;
        const needed = [
          ["Ver Registro de Auditoria", PermissionFlagsBits.ViewAuditLog],
          ["Gerenciar Servidor", PermissionFlagsBits.ManageGuild],
          ["Gerenciar Canais", PermissionFlagsBits.ManageChannels],
          ["Gerenciar Mensagens", PermissionFlagsBits.ManageMessages],
          ["Moderar Membros", PermissionFlagsBits.ModerateMembers],
          ["Expulsar Membros", PermissionFlagsBits.KickMembers],
          ["Banir Membros", PermissionFlagsBits.BanMembers],
          ["Gerenciar Cargos", PermissionFlagsBits.ManageRoles],
          ["Gerenciar Webhooks", PermissionFlagsBits.ManageWebhooks],
        ] as const;
        const missing = needed.filter(([, bit]) => !perms?.has(bit)).map(([name]) => name);
        const snapshot = await loadGuildSnapshot(interaction.guild.id);
        const verification = await loadVerificationConfig();
        const storage = await persistenceMode();
        await interaction.reply({
          ephemeral: true,
          embeds: [new EmbedBuilder()
            .setColor(this.enabled ? (this.safeMode ? 0xfee75c : 0x57f287) : 0x747f8d)
            .setTitle("🛡️ Shield • Central Final de Defesa")
            .addFields(
              { name: "Estado", value: this.enabled ? "🟢 Ligado" : "🔴 Desligado", inline: true },
              { name: "Modo", value: this.mode === "proteger" ? "Proteção automática" : "Somente alertas", inline: true },
              
              { name: "Anti-cópia", value: securityEnvironment.antiCopy ? "Ativo" : "Desativado", inline: true },
              { name: "Risk Score", value: `Limite: **${securityEnvironment.riskThreshold}**`, inline: true },
              { name: "Anti-nuke", value: `${securityEnvironment.destructiveThreshold} ações / 30s`, inline: true },
              { name: "Anti-clone", value: `${securityEnvironment.creationThreshold} criações / 30s`, inline: true },
              { name: "2FA da moderação", value: Number(interaction.guild.mfaLevel) >= 1 ? "Exigido pelo servidor" : "Não exigido — recomendado ativar no Discord", inline: false },
              { name: "Logs", value: this.logChannelId ? `<#${this.logChannelId}>` : "Canal privado não configurado", inline: false },
              { name: "Snapshot", value: snapshot ? `Salvo <t:${Math.floor(snapshot.createdAt / 1000)}:R> • ${snapshot.roles.length} cargos • ${snapshot.channels.length} canais` : "Nenhum snapshot salvo", inline: false },
              { name: "Verificação", value: verification?.enabled ? `Ativa em <#${verification.channelId}> → <@&${verification.roleId}>` : "Não configurada/desativada", inline: false },
              { name: "Bots permitidos", value: `${this.allowedBotIds.size}`, inline: true },
              { name: "Incidentes armazenados", value: `${this.incidents.length}`, inline: true },
              { name: "Persistência", value: storage === "postgresql" ? "PostgreSQL + fallback local" : "Arquivo local (configure DATABASE_URL para PostgreSQL)", inline: false },
              { name: "Permissões faltantes", value: missing.length ? missing.join(", ") : "Nenhuma detectada", inline: false },
            )],
        });
        return;
      }

      if (["ativar", "desativar", "modo", "safemode"].includes(subcommand)) {
        await interaction.reply({ content: "O Shield monitora continuamente. Configure a proteção em /painel-admin.", ephemeral: true });
        return;
      }

      if (subcommand === "liberar") {
        const restored = await this.restoreLockdown(interaction.guild);
        await interaction.reply({ content: restored ? "Bloqueio de raid revertido." : "Não existe bloqueio automático ativo.", ephemeral: true });
        return;
      }

      if (subcommand === "teste") {
        await interaction.deferReply({ ephemeral: true });
        const delivered = await this.alert(interaction.guild, "Alerta de teste", "Teste de entrega do canal privado de segurança.");
        await interaction.editReply(delivered ? "Alerta enviado. Confira o canal de segurança." : "Alerta registrado, mas não entregue. Confira o canal privado e as permissões do bot.");
        return;
      }
    }

    if (group === "logs") {
      if (subcommand === "canal") {
        const channel = interaction.options.getChannel("canal", true);
        const resolved = await interaction.guild.channels.fetch(channel.id).catch(() => null);
        if (!resolved || resolved.type !== ChannelType.GuildText || resolved.permissionsFor(interaction.guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel) !== false) {
          await interaction.reply({ content: "Escolha um canal de texto privado, invisível para @everyone.", ephemeral: true });
          return;
        }
        this.logChannelId = resolved.id;
        this.queueSave();
        await interaction.reply({ content: `Canal de segurança configurado: <#${resolved.id}>.`, ephemeral: true });
        await this.alert(interaction.guild, "Canal de segurança configurado", "Este canal receberá os incidentes privados do Shield.");
        return;
      }

      if (subcommand === "incidentes") {
        const latest = this.incidents.filter(item => item.guildId === interaction.guild!.id).slice(-10).reverse();
        const text = latest.length
          ? latest.map((item) => `**${item.urgent ? "🚨" : "🛡️"} ${item.title}** • <t:${Math.floor(item.createdAt / 1000)}:R>\n\`${item.id}\` • ${item.details.slice(0, 220)}`).join("\n\n")
          : "Nenhum incidente armazenado.";
        await interaction.reply({ ephemeral: true, embeds: [new EmbedBuilder().setTitle("📋 Últimos incidentes").setDescription(text.slice(0, 3900)).setColor(0x5865f2)] });
        return;
      }

      if (subcommand === "incidente") {
        const id = interaction.options.getString("id", true).trim();
        const incident = this.incidents.find((item) => item.id === id && item.guildId === interaction.guild!.id);
        if (!incident) {
          await interaction.reply({ content: "Incidente não encontrado no histórico local.", ephemeral: true });
          return;
        }
        await interaction.reply({
          ephemeral: true,
          embeds: [new EmbedBuilder()
            .setColor(incident.urgent ? 0xed4245 : 0x5865f2)
            .setTitle(`${incident.urgent ? "🚨" : "🛡️"} Incidente ${incident.id}`)
            .setDescription(incident.details.slice(0, 3900))
            .addFields(
              { name: "Tipo", value: incident.title, inline: true },
              { name: "Data", value: `<t:${Math.floor(incident.createdAt / 1000)}:F>`, inline: true },
              { name: "Urgência", value: incident.urgent ? "Crítica" : "Normal", inline: true },
            )],
        });
        return;
      }
    }

    if (group === "backup") {
      if (subcommand === "criar") {
        await interaction.deferReply({ ephemeral: true });
        const snapshot = await createGuildSnapshot(interaction.guild);
        await interaction.editReply(`✅ Snapshot protegido criado: **${snapshot.roles.length} cargos** e **${snapshot.channels.length} canais**. A versão mais recente fica em \`${snapshotFilePath()}\` e o histórico mantém até 10 versões.`);
        await this.alert(interaction.guild, "Snapshot atualizado", "O proprietário atualizou manualmente o backup estrutural do servidor.");
        return;
      }

      if (subcommand === "preview") {
        const snapshot = await loadGuildSnapshot(interaction.guild.id);
        if (!snapshot) {
          await interaction.reply({ content: "Nenhum snapshot válido foi encontrado para este servidor.", ephemeral: true });
          return;
        }
        await interaction.deferReply({ ephemeral: true });
        const preview = await previewGuildRestore(interaction.guild, snapshot);
        const roleNames = preview.missingRoles.slice(0, 12).map((item) => `• ${item.name}`).join("\n") || "Nenhum";
        const channelNames = preview.missingChannels.slice(0, 12).map((item) => `• ${item.name}`).join("\n") || "Nenhum";
        await interaction.editReply({
          embeds: [new EmbedBuilder()
            .setColor(0xfee75c)
            .setTitle("♻️ Prévia de restauração")
            .setDescription("Nenhuma alteração foi feita. Esta é apenas a comparação com o último snapshot.")
            .addFields(
              { name: `Cargos ausentes (${preview.missingRoles.length})`, value: roleNames.slice(0, 1000) },
              { name: `Canais ausentes (${preview.missingChannels.length})`, value: channelNames.slice(0, 1000) },
              { name: "Tipos não suportados", value: `${preview.unsupportedChannels}`, inline: true },
            )],
        });
        return;
      }

      if (subcommand === "restaurar") {
        if (interaction.options.getString("confirmacao", true) !== "RESTAURAR") {
          await interaction.reply({ content: "Confirmação inválida. Digite exatamente **RESTAURAR**.", ephemeral: true });
          return;
        }
        const snapshot = await loadGuildSnapshot(interaction.guild.id);
        if (!snapshot) {
          await interaction.reply({ content: "Nenhum snapshot válido foi encontrado para este servidor.", ephemeral: true });
          return;
        }
        await interaction.deferReply({ ephemeral: true });
        const report = await restoreGuildSnapshot(interaction.guild, snapshot);
        await interaction.editReply(`Restauração concluída. Cargos recriados: **${report.rolesCreated}** • canais recriados: **${report.channelsCreated}** • itens ignorados/falhos: **${report.skipped}**.`);
        await this.alert(interaction.guild, "Restauração de snapshot executada", `Cargos: ${report.rolesCreated} • canais: ${report.channelsCreated} • ignorados: ${report.skipped}.`, true);
        return;
      }
    }

    if (group === "verificacao") {
      if (subcommand === "painel") {
        const selected = interaction.options.getChannel("canal", true);
        const channel = await interaction.guild.channels.fetch(selected.id).catch(() => null);
        const selectedRole = interaction.options.getRole("cargo", true);
        const role = await interaction.guild.roles.fetch(selectedRole.id).catch(() => null);
        if (!role) {
          await interaction.reply({ content: "Não foi possível consultar o cargo no servidor. Tente novamente.", ephemeral: true });
          return;
        }
        if (!channel || channel.type !== ChannelType.GuildText) {
          await interaction.reply({ content: "Escolha um canal de texto válido.", ephemeral: true });
          return;
        }
        if (isDangerousSelfRole(role)) {
          await interaction.reply({ content: "Por segurança, o cargo de verificação não pode possuir permissões administrativas/moderação.", ephemeral: true });
          return;
        }
        if (!role.editable) {
          await interaction.reply({ content: "Coloque o cargo do bot acima do cargo de verificação na hierarquia.", ephemeral: true });
          return;
        }
        if (!exactEmailVerificationEnabled() && verificationEnvironment.requireNativeDiscordVerification && !serverUsesNativeVerification(interaction.guild)) {
          await interaction.reply({
            content: "Antes de publicar o painel, ative pelo menos o nível **Baixo** de verificação nativa do Discord em Configurações do servidor → Segurança. Isso faz o Discord aplicar sua própria exigência de conta verificada.",
            ephemeral: true,
          });
          return;
        }
        const me = interaction.guild.members.me;
        const permissions = me ? channel.permissionsFor(me) : null;
        if (!permissions?.has(PermissionFlagsBits.ViewChannel) || !permissions.has(PermissionFlagsBits.SendMessages) || !permissions.has(PermissionFlagsBits.EmbedLinks)) {
          await interaction.reply({ content: "O bot precisa de Ver Canal, Enviar Mensagens e Incorporar Links nesse canal.", ephemeral: true });
          return;
        }
        await channel.send({ embeds: [buildVerificationPanelEmbed(role)], components: [verificationButtonRow()] });
        await saveVerificationConfig({
          enabled: true,
          guildId: interaction.guild.id,
          channelId: channel.id,
          roleId: role.id,
          updatedAt: Date.now(),
        });
        await interaction.reply({ content: `✅ Painel publicado em <#${channel.id}>. Cargo aprovado: ${role}.`, ephemeral: true });
        return;
      }

      if (subcommand === "status") {
        const current = await loadVerificationConfig();
        await interaction.reply({
          ephemeral: true,
          embeds: [new EmbedBuilder()
            .setColor(current?.enabled ? 0x57f287 : 0x747f8d)
            .setTitle("✅ Verificação de membros")
            .addFields(
              { name: "Estado", value: current?.enabled ? "Ativa" : "Desativada/não configurada", inline: true },
              { name: "Idade mínima", value: `${verificationEnvironment.minAccountDays} dias`, inline: true },
              { name: "Triagem", value: verificationEnvironment.requireMembershipScreening ? "Obrigatória quando pendente" : "Não exigida pelo bot", inline: true },
              { name: "E-mail", value: exactEmailVerificationEnabled() ? "OAuth2 exato (endereço não armazenado)" : serverUsesNativeVerification(interaction.guild) ? "Protegido pela verificação nativa" : "Sem checagem exata; configure OAuth2 ou verificação nativa", inline: false },
              { name: "Verificação nativa", value: serverUsesNativeVerification(interaction.guild) ? "Ativa no servidor" : "Desativada no servidor", inline: true },
              { name: "Canal", value: current?.channelId ? `<#${current.channelId}>` : "—", inline: true },
              { name: "Cargo", value: current?.roleId ? `<@&${current.roleId}>` : "—", inline: true },
              { name: "Estado local", value: `\`${verificationStateFile()}\``, inline: false },
            )],
        });
        return;
      }

      if (subcommand === "desativar") {
        const current = await loadVerificationConfig();
        if (!current) {
          await interaction.reply({ content: "Nenhuma verificação estava configurada.", ephemeral: true });
          return;
        }
        await saveVerificationConfig({ ...current, enabled: false, updatedAt: Date.now() });
        await interaction.reply({ content: "Verificação automática desativada. O painel antigo continuará visível, mas o botão recusará novas verificações.", ephemeral: true });
        return;
      }
    }
  }

  async memberJoin(member: GuildMember): Promise<void> {
    if (!this.isTargetGuild(member.guild.id)) return;
    void this.auditLog(member.guild, "Entrada de membro", `Usuário: ${member.user.tag} (\`${member.id}\`) • ${member.user.bot ? "Bot" : "Pessoa"}\nConta criada: <t:${Math.floor(member.user.createdTimestamp / 1000)}:F>`, { category: "MEMBERS", fields: [{ name: "Entrada no servidor", value: member.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:F>` : "Não informado" }, { name: "Total de membros", value: String(member.guild.memberCount) }] }).catch(error => console.error("[AUDITORIA] Entrada:", error));
    if (!this.isActive(member.guild.id)) return;
    if (member.user.bot) {
      await this.handleBotJoin(member);
      return;
    }

    const count = this.joins.record(member.guild.id);
    const riskInput = {
      accountAgeMs: Math.max(0, Date.now() - member.user.createdTimestamp),
      defaultAvatar: member.user.avatar === null,
      username: member.user.username,
      joinsInWindow: count,
      raidThreshold: securityEnvironment.joinThreshold,
      isBot: false,
      botAllowed: true,
    };
    const risk = scoreJoinRisk(riskInput);
    if (risk.score >= securityEnvironment.riskThreshold && !this.isCooling(`risk:${member.guild.id}:${member.id}`, 5 * 60_000)) {
      await this.alert(member.guild, "Entrada com Risk Score elevado", `Membro: <@${member.id}> • Score: **${risk.score}**/${securityEnvironment.riskThreshold}. Sinais: ${risk.factors.join(", ") || "nenhum"}.`, count >= securityEnvironment.joinThreshold);
      const duration = securityEnvironment.quarantineMinutes * 60_000;
      if (this.canAutomate() && shouldTimeoutJoinRisk(riskInput, securityEnvironment.riskThreshold) && member.moderatable && shouldExtendTimeout(member.communicationDisabledUntilTimestamp, duration)) {
        const applied = await member.timeout(duration, `Shield: Risk Score ${risk.score}`).then(() => true).catch(() => false);
        if (!applied) await this.alert(member.guild, "Falha ao restringir entrada suspeita", `Membro: <@${member.id}>. Revise permissões e hierarquia.`, true);
      }
    }

    if (count < securityEnvironment.joinThreshold || this.isCooling(`raid:${member.guild.id}`, 60_000)) return;
    await this.alert(member.guild, "Possível raid: entradas em massa", `${count} contas entraram em até 20 segundos. ${this.canAutomate() ? "Elevando a verificação por 15 minutos." : "Monitoramento: nenhuma restrição aplicada."}`, true);
    if (!this.canAutomate() || this.lockdown || this.pendingLockdown) return;
    this.pendingLockdown = true;
    try {
      const prior = member.guild.verificationLevel;
      if (prior < 4) {
        await member.guild.setVerificationLevel(4 as Guild["verificationLevel"], "Shield: possível raid");
        this.lockdown = { guildId: member.guild.id, previousLevel: prior, expiresAt: Date.now() + LOCKDOWN_MILLISECONDS };
        this.queueSave();
        this.scheduleRecovery(member.guild);
      }
    } catch (error) {
      console.error("Shield: falha ao elevar verificação", error);
      await this.alert(member.guild, "Falha ao aplicar proteção contra raid", "Verifique a permissão Gerenciar Servidor.", true);
    } finally { this.pendingLockdown = false; }
  }

  private async handleBotJoin(member: GuildMember): Promise<void> {
    if (!securityEnvironment.antiCopy || this.isAllowedBot(member.id)) return;
    const actorId = await this.executorFromAudit(member.guild, AuditLogEvent.BotAdd, member.id);
    await this.alert(member.guild, "Bot não autorizado detectado", `Bot: <@${member.id}> • adicionado por: ${actorId ? `<@${actorId}>` : "não identificado"}. O bot não está na allowlist anti-cópia.`, true);
    if (!this.canAutomate()) return;
    const removed = member.kickable && await member.kick("Shield: bot não autorizado / proteção anti-cópia").then(() => true).catch(() => false);
    if (!removed) await this.alert(member.guild, "Bot não autorizado permanece no servidor", `Bot: <@${member.id}>. Remoção não confirmada; revise manualmente.`, true);
    if (actorId && !this.isTrustedAdmin(actorId) && actorId !== member.guild.ownerId && actorId !== this.client.user?.id) await this.contain(member.guild, actorId, "adição de bot não autorizado");
  }

  private scheduleRecovery(guild: Guild): void {
    const current = this.lockdown;
    if (!current || current.guildId !== guild.id) return;
    const remaining = Math.max(0, current.expiresAt - Date.now());
    this.scheduleLockdownTimer(guild, current, remaining);
  }

  private scheduleLockdownTimer(guild: Guild, current: Lockdown, delay: number): void {
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (this.lockdown === current) void this.restoreLockdown(guild).catch(() => console.warn("Shield: falha de recuperação."));
    }, delay);
    this.recoveryTimer.unref();
  }

  private async restoreLockdown(guild: Guild): Promise<boolean> {
    const current = this.lockdown;
    if (!current || current.guildId !== guild.id || this.recoveringLockdown) return false;
    this.recoveringLockdown = true;
    try {
      const latest = await guild.fetch();
      const restored = latest.verificationLevel === 4;
      if (restored) await latest.setVerificationLevel(current.previousLevel as Guild["verificationLevel"], "Shield: fim do bloqueio emergencial");
      this.lockdown = null;
      if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
      this.recoveryTimer = null;
      this.queueSave();
      await this.alert(guild, "Fim do bloqueio emergencial", restored ? "Nível de verificação anterior restaurado." : "A verificação foi modificada externamente; configuração atual preservada.");
      return true;
    } catch (error) {
      console.error("Shield: falha ao restaurar verificação", error);
      this.scheduleLockdownTimer(guild, current, 60_000);
      return false;
    } finally { this.recoveringLockdown = false; }
  }

  async message(message: Message): Promise<void> {
    if (!message.inGuild() || !this.isActive(message.guildId) || message.author.bot || this.isOwner(message.author.id)) return;
    const detection = detectSensitiveContent(message.content, {
      blockInvites: securityEnvironment.blockInvites,
      allowedInviteCodes: securityEnvironment.allowedInviteCodes,
      protectedTerms: securityEnvironment.protectedTerms,
    });
    const mentions = message.mentions.users.size + message.mentions.roles.size;
    const spamCount = this.messages.record(`${message.guildId}:${message.author.id}`);
    const reason = detection ?? (mentions >= 6 ? "menções em massa" : spamCount >= securityEnvironment.spamThreshold ? "flood" : null);
    if (!reason) return;
    const removalAttempted = this.canAutomate();
    const removed = removalAttempted && await message.delete().then(() => true).catch(() => false);
    const violationCount = this.violations.record(`${message.guildId}:${message.author.id}`);
    if (!this.isCooling(`msg:${message.guildId}:${message.author.id}:${reason}`, 20_000)) {
      await this.alert(message.guild, "Mensagem suspeita identificada", `Autor: <@${message.author.id}> • canal: <#${message.channelId}> • tipo: **${reason}**. ${removed ? "Mensagem removida." : removalAttempted ? "Falha na remoção; revise as permissões." : "Somente alerta."}\nO conteúdo original não é copiado para os logs.`, detection === "possivel_token");
    }
    if (this.canAutomate() && violationCount >= 3 && !this.isCooling(`spam-timeout:${message.guildId}:${message.author.id}`, 60_000)) {
      const member = await message.guild.members.fetch({ user: message.author.id, force: true }).catch(() => null);
      if (this.canAutomate() && member?.moderatable && shouldExtendTimeout(member.communicationDisabledUntilTimestamp, 10 * 60_000)) {
        const applied = await member.timeout(10 * 60_000, "Shield: 3 infrações em 60 segundos").then(() => true).catch(() => false);
        if (!applied) await this.alert(message.guild, "Falha ao restringir flood", `Membro: <@${member.id}>.`, true);
      }
    }
  }

  async channelUpdate(oldChannel: GuildBasedChannel, newChannel: GuildBasedChannel): Promise<void> {
    if (!this.isTargetGuild(newChannel.guild.id)) return;
    const observedAt = Date.now();
    const changed: string[] = [];
    const aclFields: Array<{name: string; value: string}> = [];
    if (oldChannel.name !== newChannel.name) changed.push(`Nome: ${oldChannel.name} → ${newChannel.name}`);
    if (oldChannel.parentId !== newChannel.parentId) changed.push(`Categoria: ${oldChannel.parentId ?? "sem categoria"} → ${newChannel.parentId ?? "sem categoria"}`);
    if ("topic" in oldChannel && "topic" in newChannel && oldChannel.topic !== newChannel.topic) changed.push("Tópico alterado (conteúdo omitido por privacidade)");
    if ("permissionOverwrites" in oldChannel && "permissionOverwrites" in newChannel) {
      const before = oldChannel.permissionOverwrites.cache;
      const after = newChannel.permissionOverwrites.cache;
      const changedIds = [...new Set([...before.keys(), ...after.keys()])].filter(id => before.get(id)?.allow.bitfield !== after.get(id)?.allow.bitfield || before.get(id)?.deny.bitfield !== after.get(id)?.deny.bitfield);
      if (changedIds.length) {
        changed.push(`Permissões alteradas: ${changedIds.length} alvo(s)`);
        for (const id of changedIds.slice(0, 10)) {
          const oldAcl = before.get(id), newAcl = after.get(id);
          const oldAllow = oldAcl?.allow.bitfield ?? 0n, newAllow = newAcl?.allow.bitfield ?? 0n;
          const oldDeny = oldAcl?.deny.bitfield ?? 0n, newDeny = newAcl?.deny.bitfield ?? 0n;
          const target = newChannel.guild.roles.cache.get(id)?.name ?? newChannel.guild.members.cache.get(id)?.user.tag ?? "Nome indisponível";
          aclFields.push({ name: `${target} • ${id}`, value: [
            `Permitir (+): ${permissionNames(newAllow & ~oldAllow)}`,
            `Permitir (−): ${permissionNames(oldAllow & ~newAllow)}`,
            `Negar (+): ${permissionNames(newDeny & ~oldDeny)}`,
            `Negar (−): ${permissionNames(oldDeny & ~newDeny)}`,
          ].join("\n") });
        }
        if (changedIds.length > 10) changed.push("Exibição limitada aos 10 primeiros alvos.");
      }
    }
    if (changed.length) {
      void (async () => {
        // Overwrites usam eventos de auditoria separados; não atribuir a um ChannelUpdate antigo.
        let evidence: AuditEvidence | undefined;
        const actor = aclFields.length ? null : await this.executorFromAudit(newChannel.guild, AuditLogEvent.ChannelUpdate, newChannel.id, {
          evidence: value => { evidence = value; },
          matches: changes => changes.some(c =>
            (c.key === "name" && c.old === oldChannel.name && c.new === newChannel.name && oldChannel.name !== newChannel.name) ||
            (c.key === "parent_id" && (c.old ?? null) === oldChannel.parentId && (c.new ?? null) === newChannel.parentId && oldChannel.parentId !== newChannel.parentId)),
        });
        await this.auditLog(newChannel.guild, "Canal alterado", `Canal: ${newChannel.name} (\`${newChannel.id}\`)\n${changed.join("\n")}\nResponsável: ${await this.actorLabel(actor)}`,
          { category: "CHANNELS", observedAt, evidence, fields: aclFields });
      })().catch(error => console.error("[AUDITORIA] Canal:", error));
    }
    if (!this.isActive(newChannel.guild.id) || !("permissionOverwrites" in newChannel) || !("permissionOverwrites" in oldChannel)) return;
    const oldTopic = "topic" in oldChannel && typeof oldChannel.topic === "string" ? oldChannel.topic : null;
    const newTopic = "topic" in newChannel && typeof newChannel.topic === "string" ? newChannel.topic : null;
    const ticketMeta = parseTicketTopic(newTopic) ?? parseTicketTopic(oldTopic);
    if (ticketMeta) this.observedPrivateChannels.add(newChannel.id);
    if (!this.observedPrivateChannels.has(newChannel.id) && !isProtectedChannel(newChannel.id, newTopic, securityEnvironment.protectedChannelIds)) return;

    const everyoneVisible = newChannel.permissionsFor(newChannel.guild.roles.everyone)?.has(PermissionFlagsBits.ViewChannel);
    if (everyoneVisible) {
      if (this.canAutomate()) {
        await newChannel.permissionOverwrites.edit(newChannel.guild.roles.everyone, { ViewChannel: false }, { reason: "Shield: canal privado não pode ficar público" })
          .then(() => this.alert(newChannel.guild, "Exposição pública revertida", `O canal <#${newChannel.id}> foi novamente ocultado de @everyone.`, true))
          .catch(() => this.alert(newChannel.guild, "RISCO: canal privado exposto", `Não consegui reocultar <#${newChannel.id}>.`, true));
      } else if (!this.isCooling(`private:${newChannel.id}`, 60_000)) {
        await this.alert(newChannel.guild, "RISCO: canal privado exposto", `<#${newChannel.id}> ficou visível para @everyone.`, true);
      }
    }

    for (const current of newChannel.permissionOverwrites.cache.values()) {
      const before = oldChannel.permissionOverwrites.cache.get(current.id);
      if (!current.allow.has(PermissionFlagsBits.ViewChannel) || before?.allow.has(PermissionFlagsBits.ViewChannel)) continue;
      if (current.id === newChannel.guild.id) continue;
      const role = newChannel.guild.roles.cache.get(current.id);
      const allowed = current.id === ticketMeta?.ownerId || ticketMeta?.addedUserIds.includes(current.id) || current.id === this.client.user?.id ||
        current.id === securityEnvironment.ownerId || securityEnvironment.allowedTicketRoleIds.includes(current.id) ||
        Boolean(role && (securityEnvironment.allowedTicketRoleNames.includes(role.name.toLowerCase()) ||
          (process.env.TICKET_AUTO_INCLUDE_ADMIN_ROLES === "true" && (role.permissions.has(PermissionFlagsBits.Administrator) || role.permissions.has(PermissionFlagsBits.ManageChannels)))));
      if (allowed) continue;
      if (this.canAutomate() && securityEnvironment.strictTicketAcl && ticketMeta) {
        await newChannel.permissionOverwrites.edit(current.id, { ViewChannel: false }, { reason: "Shield: ACL de ticket" })
          .then(() => this.alert(newChannel.guild, "Acesso não autorizado a ticket revertido", `O ID \`${current.id}\` perdeu a nova permissão em <#${newChannel.id}>.`, true))
          .catch(() => this.alert(newChannel.guild, "Falha ao reverter acesso de ticket", `Revise o ID \`${current.id}\` em <#${newChannel.id}>.`, true));
      }
    }
  }

  private fetchAuditBatch(guild: Guild, type: AuditLogEvent) {
    return this.auditRequests.run(`${guild.id}:${type}`, () => guild.fetchAuditLogs({ type, limit: 10 }));
  }

  forgetChannel(channelId: string): void { this.observedPrivateChannels.delete(channelId); }

  private async executorFromAudit(
    guild: Guild, type: AuditLogEvent, targetId: string,
    options: { dedupe?: boolean; matches?: (changes: readonly { key: string; old?: unknown; new?: unknown }[]) => boolean; evidence?: (value: AuditEvidence) => void } = {},
  ): Promise<string | null> {
    try {
      const observedAt = Date.now();
      await new Promise((done) => setTimeout(done, 900));
      const entries = await this.fetchAuditBatch(guild, type);
      const matches = entries.entries.filter((item) => item.targetId === targetId &&
        item.createdTimestamp >= observedAt - 5_000 && item.createdTimestamp <= Date.now() &&
        (!options.matches || options.matches(item.changes)));
      // Vários executores plausíveis: não atribuir a ação a uma pessoa sem certeza.
      if (new Set(matches.map(item => item.executorId)).size !== 1) return null;
      const entry = matches.first();
      if (!entry?.executorId) return null;
      if (options.dedupe && !this.auditDeduper.accept(`${guild.id}:${entry.id}`)) return null;
      if (matches.size === 1) options.evidence?.({ id: entry.id, createdAt: entry.createdTimestamp, reason: entry.reason ?? null });
      return entry.executorId;
    } catch { return null; }
  }

  private async maybeAutoRestore(guild: Guild): Promise<void> {
    if (!securityEnvironment.autoRestore || this.autoRestoreRunning || !this.canAutomate()) return;
    this.autoRestoreRunning = true;
    try {
      const snapshot = await loadGuildSnapshot(guild.id);
      if (!snapshot || !this.canAutomate()) return;
      const report = await restoreGuildSnapshot(guild, snapshot);
      await this.alert(guild, "Auto-restauração anti-nuke", `Snapshot aplicado. Cargos: ${report.rolesCreated} • canais: ${report.channelsCreated} • ignorados: ${report.skipped}.`, true);
    } finally { this.autoRestoreRunning = false; }
  }

  private auditCategory(type: AuditLogEvent): AuditCategory {
    if ([AuditLogEvent.ChannelCreate, AuditLogEvent.ChannelDelete, AuditLogEvent.ChannelUpdate].includes(type)) return "CHANNELS";
    if ([AuditLogEvent.RoleCreate, AuditLogEvent.RoleDelete, AuditLogEvent.RoleUpdate].includes(type)) return "ROLES";
    if ([AuditLogEvent.MemberBanAdd, AuditLogEvent.MemberBanRemove, AuditLogEvent.MemberKick].includes(type)) return "MODERATION";
    return "SYSTEM";
  }

  async banRemoved(guild: Guild, userId: string, userName: string): Promise<void> {
    if (!this.isTargetGuild(guild.id)) return;
    const observedAt = Date.now();
    let evidence: AuditEvidence | undefined;
    const actor = await this.executorFromAudit(guild, AuditLogEvent.MemberBanRemove, userId, { dedupe: true, evidence: value => { evidence = value; } });
    await this.auditLog(guild, "Banimento removido", `Usuário: ${userName} (\`${userId}\`)\nResponsável: ${await this.actorLabel(actor)}`, { category: "MODERATION", observedAt, evidence });
  }

  async systemLog(guild: Guild, title: string, details: string, warning = false): Promise<void> {
    await this.auditLog(guild, title, details, { category: "SYSTEM", severity: warning ? "warning" : "info" });
  }

  async destructiveAction(guild: Guild, type: AuditLogEvent, targetId: string, label: string, targetName?: string): Promise<void> {
    if (!this.isTargetGuild(guild.id)) return;
    const observedAt = Date.now();
    let evidence: AuditEvidence | undefined;
    const actorId = await this.executorFromAudit(guild, type, targetId, { dedupe: true, evidence: value => { evidence = value; } });
    void this.actorLabel(actorId).then(actor => this.auditLog(guild, label, `Alvo: ${targetName ?? "Nome indisponível"} (\`${targetId}\`)\nResponsável: ${actor}`, { category: this.auditCategory(type), observedAt, evidence, severity: "warning" })).catch(error => console.error("[AUDITORIA] Ação:", error));
    if (!this.isActive(guild.id)) return;
    if (actorId && (this.isOwner(actorId) || actorId === guild.ownerId || actorId === this.client.user?.id)) return;
    const count = actorId ? this.destructive.record(`${guild.id}:${actorId}`) : 0;
    if (!actorId || count === 1 || count === securityEnvironment.destructiveThreshold || count % 5 === 0) {
      await this.alert(guild, `Ação administrativa: ${label}`, `Alvo: \`${targetId}\` • responsável: ${actorId ? `<@${actorId}>` : "não identificado"}.${actorId ? ` ${count} ação(ões) destrutiva(s) em 30 segundos.` : " Confira o Audit Log."}`, count >= securityEnvironment.destructiveThreshold);
    }
    if (actorId && count >= securityEnvironment.destructiveThreshold && this.canAutomate()) {
      const contained = await this.contain(guild, actorId, `${count} ações destrutivas em 30s`);
      if (contained && this.canAutomate()) await this.maybeAutoRestore(guild);
    }
  }

  async creationAction(guild: Guild, type: AuditLogEvent, targetId: string, label: string, remove?: () => Promise<unknown>, targetName?: string): Promise<void> {
    if (!this.isTargetGuild(guild.id)) return;
    const observedAt = Date.now();
    let evidence: AuditEvidence | undefined;
    const actorId = await this.executorFromAudit(guild, type, targetId, { dedupe: true, evidence: value => { evidence = value; } });
    void this.actorLabel(actorId).then(actor => this.auditLog(guild, label, `Alvo: ${targetName ?? "Nome indisponível"} (\`${targetId}\`)\nResponsável: ${actor}`, { category: this.auditCategory(type), observedAt, evidence, severity: "info" })).catch(error => console.error("[AUDITORIA] Criação:", error));
    if (!this.isActive(guild.id) || !securityEnvironment.antiCopy) return;
    if (actorId && (this.isOwner(actorId) || actorId === guild.ownerId || actorId === this.client.user?.id)) return;
    const count = actorId ? this.creations.record(`${guild.id}:${actorId}`) : 0;
    if (!actorId || count === 1 || count === securityEnvironment.creationThreshold) {
      await this.alert(guild, `Anti-cópia: ${label}`, `Alvo: \`${targetId}\` • responsável: ${actorId ? `<@${actorId}>` : "não identificado"}.${actorId ? ` ${count} criação(ões) em 30 segundos.` : ""}`, count >= securityEnvironment.creationThreshold);
    }
    if (actorId && count >= securityEnvironment.creationThreshold && this.canAutomate()) {
      await this.contain(guild, actorId, "criação em massa / possível clone");
      if (this.canAutomate() && securityEnvironment.blockMassCreation && remove) {
        const removed = await remove().then(() => true).catch(() => false);
        if (!removed) await this.alert(guild, "Falha ao remover criação não autorizada", `Alvo: \`${targetId}\`.`, true);
      }
    }
  }

  private async contain(guild: Guild, actorId: string, reason: string): Promise<boolean> {
    if (!this.canAutomate() || this.isOwner(actorId) || actorId === guild.ownerId || actorId === this.client.user?.id) return false;
    const key = `${guild.id}:${actorId}`;
    if (this.containmentInProgress.has(key) || this.isCooling(`contain:${key}`, 30_000)) return false;
    this.containmentInProgress.add(key);
    try {
      const member = await guild.members.fetch({ user: actorId, force: true }).catch(() => null);
      if (!member || !member.manageable || !this.canAutomate()) {
        await this.alert(guild, "Contenção manual necessária", `Não consigo conter <@${actorId}> automaticamente. Motivo detectado: ${reason}.`, true);
        return false;
      }
      const roles = member.roles.cache.filter((role) => !role.managed && role.editable && role.id !== guild.id && shouldQuarantineRoles(role.permissions.bitfield, CRITICAL_PERMISSIONS));
      const removed: string[] = [];
      for (const role of roles.values()) {
        if (!this.canAutomate()) break;
        if (await member.roles.remove(role, `Shield: ${reason}`).then(() => true).catch(() => false)) removed.push(role.id);
      }
      const timedOut = this.canAutomate() && member.moderatable && shouldExtendTimeout(member.communicationDisabledUntilTimestamp, 60 * 60_000)
        ? await member.timeout(60 * 60_000, `Shield: contenção (${reason})`).then(() => true).catch(() => false)
        : false;
      const success = removed.length > 0 || timedOut;
      const title = success ? "Medidas de contenção aplicadas" : "Contenção não aplicada — revisão manual";
      await this.alert(guild, title, `Responsável: <@${actorId}> • motivo: **${reason}** • cargos removidos: ${removed.length}/${roles.size}${removed.length ? " (" + removed.map(id => `<@&${id}>`).join(", ") + ")" : ""} • timeout: ${timedOut ? "aplicado" : "não aplicado"}. Verifique privilégios remanescentes.`, true);
      return success;
    } finally {
      this.containmentInProgress.delete(key);
    }
  }

  async memberRemove(member: GuildMember | PartialGuildMember): Promise<void> {
    if (!this.isTargetGuild(member.guild.id)) return;
    void this.auditLog(member.guild, "Saída de membro", `Usuário: ${member.user?.tag ?? "Nome indisponível"} (\`${member.id}\`)\nMotivo: não confirmado neste evento. Expulsões e banimentos são registrados separadamente.`, { category: "MEMBERS", fields: [{ name: "Entrada anterior", value: member.joinedTimestamp ? `<t:${Math.floor(member.joinedTimestamp / 1000)}:F>` : "Não informado" }, { name: "Total de membros", value: String(member.guild.memberCount) }] }).catch(error => console.error("[AUDITORIA] Saída:", error));
    if (member.user?.bot) return;
    const observedAt = Date.now();
    let evidence: AuditEvidence | undefined;
    const actorId = await this.executorFromAudit(member.guild, AuditLogEvent.MemberKick, member.id, { dedupe: true, evidence: value => { evidence = value; } });
    if (!actorId) return; // Sem confirmação de expulsão.
    void this.actorLabel(actorId).then(actor => this.auditLog(member.guild, "Expulsão de membro confirmada", `Membro: ${member.user?.tag ?? "Nome indisponível"} (\`${member.id}\`)\nResponsável: ${actor}`, { category: "MODERATION", observedAt, evidence, severity: "warning" })).catch(error => console.error("[AUDITORIA] Expulsão:", error));
    if (!this.isActive(member.guild.id)) return;
    if (this.isOwner(actorId) || actorId === member.guild.ownerId || actorId === this.client.user?.id) return;
    const count = this.destructive.record(`${member.guild.id}:${actorId}`);
    await this.alert(member.guild, "Expulsão de membro", `Membro: <@${member.id}> • executor: <@${actorId}> • ${count} expulsão(ões)/ações destrutivas recentes.`, count >= securityEnvironment.destructiveThreshold);
    if (count >= securityEnvironment.destructiveThreshold && this.canAutomate()) await this.contain(member.guild, actorId, "expulsões em massa");
  }

  private async logTimeoutChange(before: number | null, member: GuildMember): Promise<void> {
    const observedAt = Date.now();
    const after = member.communicationDisabledUntilTimestamp;
    const matchesTime = (value: unknown, expected: number | null) => expected === null ? value == null : typeof value === "string" && Date.parse(value) === expected;
    let evidence: AuditEvidence | undefined;
    const actor = await this.executorFromAudit(member.guild, AuditLogEvent.MemberUpdate, member.id, {
      matches: changes => changes.some(c => c.key === "communication_disabled_until" && matchesTime(c.old, before) && matchesTime(c.new, after)),
      evidence: value => { evidence = value; },
    });
    const format = (time: number | null) => time ? `<t:${Math.floor(time / 1000)}:F>` : "Sem restrição";
    await this.auditLog(member.guild, after && after > observedAt ? "Restrição de comunicação alterada" : "Restrição de comunicação encerrada",
      `Membro: ${member.user.tag} (\`${member.id}\`)\nResponsável: ${await this.actorLabel(actor)}`, {
      category: "MODERATION", observedAt, evidence, severity: "warning",
      fields: [{ name: "Antes", value: format(before) }, { name: "Depois", value: format(after) },
        { name: "Tempo restante no evento", value: after && after > observedAt ? `${Math.ceil((after - observedAt) / 1000)} segundos` : "Nenhum" }],
    });
  }

  async memberUpdate(oldMember: GuildMember | PartialGuildMember, newMember: GuildMember): Promise<void> {
    if (!this.isTargetGuild(newMember.guild.id)) return;
    if (!("roles" in oldMember) || !oldMember.roles) {
      if (!this.isCooling(`partial_member:${newMember.guild.id}:${newMember.id}`, 60_000)) await this.alert(newMember.guild, "Atualização de cargo parcialmente observada", `Não havia estado anterior completo para <@${newMember.id}>; consulte o Audit Log se a mudança for sensível.`);
      return;
    }
    const added = newMember.roles.cache.filter(role => !oldMember.roles.cache.has(role.id));
    const removed = oldMember.roles.cache.filter(role => !newMember.roles.cache.has(role.id));
    if ("communicationDisabledUntilTimestamp" in oldMember && oldMember.communicationDisabledUntilTimestamp !== newMember.communicationDisabledUntilTimestamp) {
      void this.logTimeoutChange(oldMember.communicationDisabledUntilTimestamp, newMember).catch(error => console.error("[AUDITORIA] Timeout:", error));
    }
    if (!added.size && !removed.size) return;
    const newlyPrivileged = added.filter(role => shouldQuarantineRoles(role.permissions.bitfield, CRITICAL_PERMISSIONS));
    const observedAt = Date.now();
    let evidence: AuditEvidence | undefined;
    const actorId = await this.executorFromAudit(newMember.guild, AuditLogEvent.MemberRoleUpdate, newMember.id, {
      evidence: value => { evidence = value; },
      matches: changes => auditRoleDeltaMatches(changes, [...added.keys()], [...removed.keys()]),
    });
    const grantedPermissions = newMember.permissions.bitfield & ~oldMember.permissions.bitfield;
    const removedPermissions = oldMember.permissions.bitfield & ~newMember.permissions.bitfield;
    const actor = await this.actorLabel(actorId);
    const formatRoles = (roles: typeof added) => roles.map(role => `${role.name} (\`${role.id}\`)`).join("\n").slice(0, 600) || "Nenhum";
    const logDetails = `Membro: ${newMember.user.tag} (\`${newMember.id}\`)\nResponsável: ${actor}`;
    let result = "Nenhuma intervenção: não houve adição de cargo crítico.";
    const reverted: string[] = [];
    const failed: string[] = [];
    if (newlyPrivileged.size) {
      if (!this.isActive(newMember.guild.id)) result = "Shield inativo: somente auditoria.";
      else if (!actorId) result = "Responsável não confirmado: revisão manual.";
      else if (!this.canAutomate()) result = "Somente alerta: proteção automática desativada.";
      else if (this.isOwner(newMember.id) || newMember.id === newMember.guild.ownerId || newMember.id === this.client.user?.id ||
        actorId === this.client.user?.id || actorId === newMember.guild.ownerId || this.isTrustedAdmin(actorId)) result = "Ação isenta de reversão pela política atual.";
      else {
        for (const role of newlyPrivileged.values()) {
          if (!this.canAutomate()) { failed.push(role.name); continue; }
          const ok = role.editable && newMember.manageable && await newMember.roles.remove(role, "Shield: promoção administrativa não autorizada").then(() => true).catch(() => false);
          (ok ? reverted : failed).push(role.name);
        }
        result = `Revertidos: ${reverted.join(", ") || "nenhum"}; não revertidos: ${failed.join(", ") || "nenhum"}.`;
      }
      if (this.isActive(newMember.guild.id)) await this.alert(newMember.guild, "Atribuição de cargo privilegiado", `${logDetails}\nAdicionados: ${formatRoles(added)}\nRemovidos: ${formatRoles(removed)}\nResultado: ${result}`, true);
    }
    await this.auditLog(newMember.guild, "Cargos de membro alterados", logDetails, {
      category: "ROLES", observedAt, evidence, severity: newlyPrivileged.size ? "warning" : "info",
      fields: [
        { name: `Cargos adicionados (${added.size})`, value: formatRoles(added) },
        { name: `Cargos removidos (${removed.size})`, value: formatRoles(removed) },
        { name: "Resultado da proteção", value: result.slice(0, 500) },
        { name: "Permissões gerais adquiridas", value: permissionNames(grantedPermissions).slice(0, 500) },
        { name: "Permissões gerais perdidas", value: permissionNames(removedPermissions).slice(0, 500) },
      ],
    });
  }

  async inviteCreate(invite: Invite): Promise<void> {
    if (!invite.guild || !this.isActive(invite.guild.id)) return;
    const guild = this.client.guilds.cache.get(invite.guild.id);
    if (!guild || !invite.inviterId || this.isOwner(invite.inviterId) || invite.inviterId === this.client.user?.id) return;
    await this.alert(guild, "Novo convite criado", `Criado por <@${invite.inviterId}> no canal ${invite.channelId ? `<#${invite.channelId}>` : "desconhecido"}.`);
    if (securityEnvironment.blockUnauthorizedInvites && this.canAutomate() && !this.isTrustedAdmin(invite.inviterId)) await invite.delete("Shield: convite não autorizado").catch(() => undefined);
  }

  async roleUpdate(oldRole: Role, newRole: Role): Promise<void> {
    if (!this.isTargetGuild(newRole.guild.id)) return;
    const changed = oldRole.name !== newRole.name || oldRole.permissions.bitfield !== newRole.permissions.bitfield || oldRole.color !== newRole.color || oldRole.hoist !== newRole.hoist || oldRole.mentionable !== newRole.mentionable;
    if (changed) void (async () => {
      const observedAt = Date.now();
      let evidence: AuditEvidence | undefined;
      const actor = await this.executorFromAudit(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id, {
        evidence: value => { evidence = value; },
        matches: changes => (oldRole.permissions.bitfield !== newRole.permissions.bitfield && auditPermissionChangeMatches(changes, oldRole.permissions.bitfield, newRole.permissions.bitfield)) ||
          changes.some(c => c.key === "name" && oldRole.name !== newRole.name && c.old === oldRole.name && c.new === newRole.name),
      });
      await this.auditLog(newRole.guild, "Cargo alterado", `Cargo: ${oldRole.name} → ${newRole.name} (\`${newRole.id}\`)\nResponsável: ${await this.actorLabel(actor)}`, {
        category: "ROLES", observedAt, evidence,
        fields: [
          { name: "Permissões adicionadas", value: permissionNames(newRole.permissions.bitfield & ~oldRole.permissions.bitfield) },
          { name: "Permissões removidas", value: permissionNames(oldRole.permissions.bitfield & ~newRole.permissions.bitfield) },
          { name: "Cor", value: `${oldRole.hexColor} → ${newRole.hexColor}` },
          { name: "Exibir separadamente", value: `${oldRole.hoist ? "Sim" : "Não"} → ${newRole.hoist ? "Sim" : "Não"}` },
          { name: "Mencionável", value: `${oldRole.mentionable ? "Sim" : "Não"} → ${newRole.mentionable ? "Sim" : "Não"}` },
        ],
      });
    })().catch(error => console.error("[AUDITORIA] Cargo:", error));
    if (!this.isActive(newRole.guild.id)) return;
    const dangerous = isPrivilegedPermissionChange(oldRole.permissions.bitfield, newRole.permissions.bitfield, CRITICAL_PERMISSIONS);
    const everyoneChanged = newRole.id === newRole.guild.id && oldRole.permissions.bitfield !== newRole.permissions.bitfield;
    if (!dangerous && !everyoneChanged) return;
    const actorId = await this.executorFromAudit(newRole.guild, AuditLogEvent.RoleUpdate, newRole.id, {
      matches: changes => auditPermissionChangeMatches(changes, oldRole.permissions.bitfield, newRole.permissions.bitfield),
    });
    if (actorId && this.isOwner(actorId)) return;
    await this.alert(newRole.guild, everyoneChanged ? "Permissões do @everyone alteradas" : "Elevação de permissões em cargo", `Cargo: <@&${newRole.id}> • responsável: ${actorId ? `<@${actorId}>` : "não confirmado"}.`, true);
    if (this.canAutomate() && actorId && actorId !== this.client.user?.id && !this.isTrustedAdmin(actorId)) {
      const latest = await newRole.guild.roles.fetch(newRole.id, { force: true }).catch(() => null);
      if (!this.canAutomate() || latest?.permissions.bitfield !== newRole.permissions.bitfield) return;
      const reverted = await latest.setPermissions(oldRole.permissions, "Shield: alteração privilegiada não autorizada").then(() => true).catch(() => false);
      if (!reverted) await this.alert(newRole.guild, "Falha ao reverter permissões", `Cargo: <@&${newRole.id}>.`, true);
    }
  }

  async guildUpdate(oldGuild: Guild, newGuild: Guild): Promise<void> {
    if (!this.isTargetGuild(newGuild.id)) return;
    const changed = oldGuild.name !== newGuild.name || oldGuild.icon !== newGuild.icon || oldGuild.verificationLevel !== newGuild.verificationLevel;
    if (!changed) return;
    const observedAt = Date.now();
    const nameBefore = oldGuild.name, nameAfter = newGuild.name;
    const iconBefore = oldGuild.icon, iconAfter = newGuild.icon;
    const levelBefore = oldGuild.verificationLevel, levelAfter = newGuild.verificationLevel;
    let evidence: AuditEvidence | undefined;
    const actorId = await this.executorFromAudit(newGuild, AuditLogEvent.GuildUpdate, newGuild.id, {
      evidence: value => { evidence = value; },
      matches: changes =>
        (nameBefore === nameAfter || changes.some(c => c.key === "name" && c.old === nameBefore && c.new === nameAfter)) &&
        (iconBefore === iconAfter || changes.some(c => c.key === "icon_hash" && (c.old ?? null) === iconBefore && (c.new ?? null) === iconAfter)) &&
        (levelBefore === levelAfter || changes.some(c => c.key === "verification_level" && c.old === levelBefore && c.new === levelAfter)),
    });
    void this.actorLabel(actorId).then(actor => this.auditLog(newGuild, "Configuração do servidor alterada", `Responsável: ${actor}`, {
      category: "SYSTEM", observedAt, evidence, severity: "warning",
      fields: [
        { name: "Nome", value: `${nameBefore} → ${nameAfter}` },
        { name: "Ícone", value: iconBefore === iconAfter ? "Sem alteração" : "Alterado" },
        { name: "Nível de verificação", value: `${levelBefore} → ${levelAfter}` },
      ],
    })).catch(error => console.error("[AUDITORIA] Configuração:", error));
    if (!this.isActive(newGuild.id)) return;
    if (actorId && this.isOwner(actorId)) return;
    await this.alert(newGuild, "Configuração principal do servidor alterada", `Responsável: ${actorId ? `<@${actorId}>` : "não confirmado"}. Nome/ícone/verificação foram modificados.`, true);
    if (!this.canAutomate() || !actorId || actorId === newGuild.ownerId || actorId === this.client.user?.id || this.isTrustedAdmin(actorId)) return;
    const latest = await newGuild.fetch().catch(() => null);
    if (!this.canAutomate() || !latest || latest.name !== nameAfter || latest.icon !== iconAfter || latest.verificationLevel !== levelAfter) return;
    if (oldGuild.name !== newGuild.name) await newGuild.setName(oldGuild.name, "Shield: reversão de nome").catch(() => undefined);
    if (oldGuild.verificationLevel !== newGuild.verificationLevel) await newGuild.setVerificationLevel(oldGuild.verificationLevel, "Shield: reversão de verificação").catch(() => undefined);
    if (oldGuild.icon !== newGuild.icon) {
      if (!oldGuild.icon) await newGuild.setIcon(null, "Shield: reversão de ícone").catch(() => undefined);
      else {
        const url = oldGuild.iconURL({ extension: "png", size: 512 });
        if (url) {
          const buffer = await fetch(url, { signal: AbortSignal.timeout(8000) }).then(r => readBoundedBody(r, 2 * 1024 * 1024)).catch(() => null);
          if (buffer) await newGuild.setIcon(buffer, "Shield: reversão de ícone").catch(() => undefined);
        }
      }
    }
  }

  async webhookUpdate(channel: TextChannel): Promise<void> {
    if (!this.isActive(channel.guild.id)) return;
    const observedAt = Date.now();
    await new Promise(done => setTimeout(done, 900));
    const logs = await this.fetchAuditBatch(channel.guild, AuditLogEvent.WebhookCreate).catch(() => null);
    const candidates = logs?.entries.filter(item =>
      item.createdTimestamp >= observedAt - 5_000 && item.createdTimestamp <= Date.now() &&
      auditWebhookChannelMatches(item.changes, channel.id));
    const recent = candidates?.size === 1 ? candidates.first() : undefined;
    if (!recent?.executorId || !recent.targetId) {
      if (!this.isCooling(`webhook-unknown:${channel.id}`, 5000)) await this.alert(channel.guild, "Alteração em webhook", `Canal: <#${channel.id}> • executor não confirmado. Nenhuma remoção automática sem auditoria compatível.`, true);
      return;
    }
    if (!this.auditDeduper.accept(`${channel.guild.id}:${recent.id}`)) return;
    const actorId = recent.executorId;
    await this.alert(channel.guild, "Webhook criado", `Canal: <#${channel.id}> • executor: <@${actorId}>.`, true);
    if (!this.canAutomate() || actorId === channel.guild.ownerId || actorId === this.client.user?.id || this.isTrustedAdmin(actorId)) return;
    const hooks = await channel.fetchWebhooks().catch(() => null);
    const hook = hooks?.get(recent.targetId);
    if (!this.canAutomate() || !hook || hook.channelId !== channel.id) return;
    const removed = await hook.delete("Shield: webhook não autorizado").then(() => true).catch(() => false);
    await this.alert(channel.guild, removed ? "Webhook não autorizado removido" : "Falha ao remover webhook não autorizado", `Canal: <#${channel.id}> • webhook: \`${recent.targetId}\`.`, !removed);
  }

  async integrationsUpdate(guild: Guild): Promise<void> {
    if (!this.isActive(guild.id) || this.isCooling(`integration:${guild.id}`, 10_000)) return;
    let actorId: string | null = null;
    for (const type of [AuditLogEvent.IntegrationCreate, AuditLogEvent.IntegrationUpdate, AuditLogEvent.IntegrationDelete]) {
      try {
        const logs = await this.fetchAuditBatch(guild, type);
        const entry = logs.entries.find((item) => Date.now() - item.createdTimestamp <= 15_000);
        if (entry) { actorId = entry.executorId ?? null; break; }
      } catch { /* ignore */ }
    }
    if (actorId && this.isOwner(actorId)) return;
    await this.alert(guild, "Integração do servidor alterada", `Executor: ${actorId ? `<@${actorId}>` : "não identificado"}. Revise Apps, integrações e bots autorizados.`, true);
  }
}
