import { configuredCitizenIds, privateLogVisibility } from "./log-privacy.js";
import { cachedVerificationRoleId } from "./verification.js";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Express, Request } from "express";
import {
  ChannelType,
  Client,
  EmbedBuilder,
  PermissionFlagsBits,
  type Guild,
  type TextChannel,
} from "discord.js";
import { recordRobloxEvent } from "./persistence.js";

export type RobloxLogSeverity = "info" | "warning" | "suspicious" | "critical";
export type RobloxLogCategory =
  | "player"
  | "economy"
  | "combat"
  | "inventory"
  | "vehicle"
  | "staff"
  | "security"
  | "system";

export interface RobloxBridgeEvent {
  id: string;
  receivedAt: number;
  event: string;
  category: RobloxLogCategory;
  severity: RobloxLogSeverity;
  player?: {
    userId?: string;
    username?: string;
    displayName?: string;
  };
  server?: {
    jobId?: string;
    placeId?: string;
    name?: string;
  };
  data: Record<string, unknown>;
}

interface BridgeStats {
  received: number;
  rejected: number;
  deaths: number;
  economyAlerts: number;
  securityAlerts: number;
  lastEventAt: number | null;
  lastServerJobId: string | null;
}

const stats: BridgeStats = {
  received: 0,
  rejected: 0,
  deaths: 0,
  economyAlerts: 0,
  securityAlerts: 0,
  lastEventAt: null,
  lastServerJobId: null,
};

type RecentEvent = Omit<RobloxBridgeEvent, "data">;
const recentEvents: RecentEvent[] = [];
const dedupe = new Map<string, { at: number; id: string }>();
const pendingIds = new Set<string>();
const MAX_DEDUPE = 50_000;
const MAX_RATE_KEYS = 5_000;
const MAX_IN_FLIGHT = 64;
let inFlight = 0;
let lastCleanupAt = 0;
function cleanupCaches(now: number): void {
  if (now - lastCleanupAt < 15_000) return;
  lastCleanupAt = now;
  for (const [key, value] of dedupe) if (now - value.at >= 600_000) dedupe.delete(key);
  for (const [key, value] of serverRate) if (now - value.startedAt >= 60_000) serverRate.delete(key);
}
const serverRate = new Map<string, { startedAt: number; count: number }>();

const CATEGORY_COLOR: Record<RobloxLogCategory, number> = {
  player: 0x5865f2,
  economy: 0x57f287,
  combat: 0xed4245,
  inventory: 0xfee75c,
  vehicle: 0x3498db,
  staff: 0x9b59b6,
  security: 0xed4245,
  system: 0x747f8d,
};

const CATEGORY_LABEL: Record<RobloxLogCategory, string> = {
  player: "👤 PLAYER",
  economy: "💰 ECONOMIA",
  combat: "☠️ COMBATE",
  inventory: "🎒 INVENTÁRIO",
  vehicle: "🚗 VEÍCULO",
  staff: "👮 STAFF",
  security: "🚨 SEGURANÇA",
  system: "⚙️ SISTEMA",
};

function numberEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function normalizeString(value: unknown, max = 300): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).trim();
  return text ? text.slice(0, max) : undefined;
}

function normalizeNumber(value: unknown): number | undefined {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const numeric = typeof value === "number" ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : undefined;
}

function safeObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function severityRank(value: RobloxLogSeverity): number {
  return { info: 0, warning: 1, suspicious: 2, critical: 3 }[value];
}

function normalizeSeverity(value: unknown): RobloxLogSeverity {
  return value === "warning" || value === "suspicious" || value === "critical" ? value : "info";
}

function categoryForEvent(event: string): RobloxLogCategory {
  if (event.startsWith("economy.")) return "economy";
  if (event.startsWith("combat.") || event === "player.death") return "combat";
  if (event.startsWith("inventory.")) return "inventory";
  if (event.startsWith("vehicle.")) return "vehicle";
  if (event.startsWith("staff.")) return "staff";
  if (event.startsWith("security.")) return "security";
  if (event.startsWith("system.")) return "system";
  return "player";
}

function deriveSeverity(event: string, requested: RobloxLogSeverity, data: Record<string, unknown>): RobloxLogSeverity {
  if (event === "security.exploit") return "critical";
  if (event.startsWith("security.") && severityRank(requested) < severityRank("suspicious")) return "suspicious";
  if (event === "system.error" && requested === "info") return "warning";
  if (!event.startsWith("economy.")) return requested;

  const amount = Math.abs(
    normalizeNumber(data.delta) ??
    normalizeNumber(data.amount) ??
    0,
  );
  const warning = numberEnv("ROBLOX_MONEY_WARNING", 100_000);
  const suspicious = numberEnv("ROBLOX_MONEY_SUSPICIOUS", 500_000);
  const critical = numberEnv("ROBLOX_MONEY_CRITICAL", 1_000_000);
  if (amount >= critical) return "critical";
  if (amount >= suspicious && severityRank(requested) < severityRank("suspicious")) return "suspicious";
  if (amount >= warning && requested === "info") return "warning";
  return requested;
}

function makeId(): string {
  return `RBX-${Date.now().toString(36).toUpperCase()}-${randomBytes(3).toString("hex").toUpperCase()}`;
}

function constantTimeEqual(actual: string, expected: string): boolean {
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isAuthorized(req: Request): boolean {
  const expected = process.env.ROBLOX_BRIDGE_SECRET?.trim();
  if (!expected) return false;
  const supplied = String(req.header("x-gerais-bridge-key") ?? "").trim();
  return Boolean(supplied) && constantTimeEqual(supplied, expected);
}

function allowRate(serverKey: string): boolean {
  const now = Date.now();
  const max = numberEnv("ROBLOX_BRIDGE_MAX_EVENTS_PER_MINUTE", 180);
  cleanupCaches(now);
  const current = serverRate.get(serverKey);
  if (!current && serverRate.size >= MAX_RATE_KEYS) return false;
  if (!current || now - current.startedAt >= 60_000) {
    serverRate.set(serverKey, { startedAt: now, count: 1 });
    return true;
  }
  current.count += 1;
  return current.count <= max;
}

function remember(event: RobloxBridgeEvent): void {
  const { data: _payload, ...summary } = event;
  recentEvents.unshift(summary);
  if (recentEvents.length > 250) recentEvents.length = 250;
  stats.received += 1;
  stats.lastEventAt = event.receivedAt;
  stats.lastServerJobId = event.server?.jobId ?? stats.lastServerJobId;
  if (event.event === "player.death") stats.deaths += 1;
  if (event.category === "economy" && severityRank(event.severity) >= severityRank("warning")) stats.economyAlerts += 1;
  if (event.category === "security" || severityRank(event.severity) >= severityRank("suspicious")) stats.securityAlerts += 1;
}

function formatMoney(value: unknown): string | null {
  const amount = normalizeNumber(value);
  if (amount === undefined) return null;
  const sign = amount > 0 ? "+" : amount < 0 ? "-" : "";
  return `${sign}R$ ${Math.abs(amount).toLocaleString("pt-BR", { maximumFractionDigits: 2 })}`;
}

function fieldValue(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "boolean") return value ? "Sim" : "Não";
  if (typeof value === "string") return value.slice(0, 900);
  try {
    return JSON.stringify(value).slice(0, 900);
  } catch {
    return null;
  }
}

function eventTitle(event: RobloxBridgeEvent): string {
  const known: Record<string, string> = {
    "player.join": "Jogador entrou",
    "player.leave": "Jogador saiu",
    "player.death": "Morte registrada",
    "economy.transaction": "Movimentação financeira",
    "economy.balance": "Alteração de saldo",
    "inventory.change": "Alteração de inventário",
    "vehicle.event": "Evento de veículo",
    "staff.action": "Ação administrativa",
    "security.exploit": "Possível exploit detectado",
    "system.error": "Erro do servidor Roblox",
  };
  return known[event.event] ?? event.event.replace(/[._-]+/g, " ");
}

function buildEventEmbed(event: RobloxBridgeEvent): EmbedBuilder {
  const playerName = event.player?.displayName || event.player?.username || "Não informado";
  const embed = new EmbedBuilder()
    .setColor(event.severity === "critical" ? 0xed4245 : event.severity === "suspicious" ? 0xf47b20 : CATEGORY_COLOR[event.category])
    .setAuthor({ name: `ROBLOX • ${CATEGORY_LABEL[event.category]}` })
    .setTitle(`${event.severity === "critical" ? "🚨 " : event.severity === "suspicious" ? "⚠️ " : ""}${eventTitle(event)}`)
    .setFooter({ text: `Evento ${event.id} • ${event.severity.toUpperCase()}` })
    .setTimestamp(event.receivedAt);

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: "Tipo de evento", value: event.event, inline: true },
    { name: "Recebido em", value: `<t:${Math.floor(event.receivedAt / 1000)}:F>`, inline: true },
  ];
  if (event.player?.userId || event.player?.username || event.player?.displayName) {
    fields.push({ name: "Jogador", value: `${playerName}${event.player?.username && event.player.username !== playerName ? ` (@${event.player.username})` : ""}`, inline: true });
    if (event.player.userId) fields.push({ name: "UserId", value: `\`${event.player.userId}\``, inline: true });
  }
  if (event.server?.name || event.server?.jobId) {
    fields.push({ name: "Servidor", value: event.server?.name || "Nome indisponível", inline: true });
  }

  if (event.server?.jobId) fields.push({ name: "JobId", value: `\`${event.server.jobId}\`` });
  if (event.server?.placeId) fields.push({ name: "PlaceId", value: `\`${event.server.placeId}\``, inline: true });

  const data = event.data;
  if (event.category === "economy") {
    const delta = formatMoney(data.delta ?? data.amount);
    const before = formatMoney(data.balanceBefore);
    const after = formatMoney(data.balanceAfter);
    if (delta) fields.push({ name: "Alteração", value: `**${delta}**`, inline: true });
    if (before) fields.push({ name: "Saldo anterior", value: before, inline: true });
    if (after) fields.push({ name: "Saldo atual", value: after, inline: true });
  }
  if (event.event === "player.death") {
    const killer = fieldValue(data.killerName ?? data.killerUsername ?? data.killerUserId);
    const weapon = fieldValue(data.weapon);
    const cause = fieldValue(data.cause);
    const location = fieldValue(data.location);
    if (killer) fields.push({ name: "Responsável", value: killer, inline: true });
    if (weapon) fields.push({ name: "Arma", value: weapon, inline: true });
    if (cause) fields.push({ name: "Causa", value: cause, inline: true });
    if (location) fields.push({ name: "Local", value: location, inline: false });
  }

  const preferredKeys = ["action", "reason", "source", "item", "quantity", "vehicle", "vehicleId", "speed", "distance", "location", "remote", "targetUserId", "targetUsername", "transactionId", "sessionSeconds", "result"];
  const labels: Record<string, string> = { action: "Ação", reason: "Motivo", source: "Origem", item: "Item", quantity: "Quantidade", vehicle: "Veículo", vehicleId: "ID do veículo", speed: "Velocidade", distance: "Distância", location: "Local", remote: "Remote", targetUserId: "ID do alvo", targetUsername: "Nome do alvo", transactionId: "ID da transação", sessionSeconds: "Sessão (segundos)", result: "Resultado informado" };
  for (const key of preferredKeys) {
    if (fields.length >= 20) break;
    const raw = data[key];
    if (raw !== null && typeof raw === "object") continue; // Não expor payloads arbitrários.
    const value = fieldValue(raw);
    if (value) fields.push({ name: labels[key] ?? key, value: /(?:senha|password|token|secret|segredo|bearer|api[_ -]?key)/i.test(value) ? "Omitido por segurança" : value, inline: value.length < 60 });
  }

  if (!fields.length) {
    embed.setDescription("Evento recebido do servidor Roblox.");
  } else {
    let remaining = 5_000;
    for (const field of fields.slice(0, 20)) {
      const value = field.value.slice(0, Math.min(1024, remaining - field.name.length));
      if (!value || remaining <= field.name.length) break;
      embed.addFields({ ...field, value });
      remaining -= field.name.length + value.length;
    }
  }
  return embed;
}

async function resolveTextChannel(client: Client, guild: Guild, id: string | undefined): Promise<TextChannel | null> {
  if (!id) return null;
  const channel = await guild.channels.fetch(id).catch(() => null);
  if (channel?.type !== ChannelType.GuildText) return null;
  const verificationRole = cachedVerificationRoleId(guild.id);
  if (!privateLogVisibility(channel,guild,[...configuredCitizenIds(),...(verificationRole?[verificationRole]:[])])) {
    console.warn(`[ROBLOX] Canal de logs ${id} sem privacidade confirmada; envio recusado.`);
    return null;
  }
  const me = guild.members.me;
  const permissions = me ? channel.permissionsFor(me) : null;
  if (!permissions?.has(PermissionFlagsBits.ViewChannel) || !permissions.has(PermissionFlagsBits.SendMessages) || !permissions.has(PermissionFlagsBits.EmbedLinks)) return null;
  return channel;
}

async function targetGuild(client: Client): Promise<Guild | null> {
  const preferred = process.env.ROBLOX_BRIDGE_GUILD_ID?.trim() || process.env.DISCORD_GUILD_ID?.trim();
  if (preferred) return client.guilds.cache.get(preferred) ?? null;
  return client.guilds.cache.size === 1 ? client.guilds.cache.first() ?? null : null;
}

function shouldSendGeneral(event: RobloxBridgeEvent): boolean {
  if (process.env.ROBLOX_LOG_VERBOSE === "true") return severityRank(event.severity) < severityRank("suspicious");
  if (["player.join", "player.leave", "player.death"].includes(event.event) || event.category === "staff") return true;
  if (event.category === "system" && severityRank(event.severity) <= severityRank("warning")) return true;
  return false;
}

function shouldSendSecurity(event: RobloxBridgeEvent): boolean {
  if (event.category === "security") return true;
  if (event.category === "economy" && severityRank(event.severity) >= severityRank("warning")) return true;
  return severityRank(event.severity) >= severityRank("suspicious");
}

async function dispatch(client: Client, event: RobloxBridgeEvent): Promise<void> {
  const guild = await targetGuild(client);
  if (!guild) throw new Error("Servidor Discord do Roblox Bridge indisponível.");
  const generalId = process.env.ROBLOX_LOG_CHANNEL_ID?.trim() || process.env.GERAIS_LOG_CHANNEL_ID?.trim();
  const securityId = process.env.SECURITY_ALERT_CHANNEL_ID?.trim() || process.env.SECURITY_LOG_CHANNEL_ID?.trim();
  const specificId = process.env[`ROBLOX_LOG_${event.category.toUpperCase()}_CHANNEL_ID`]?.trim();
  if (!shouldSendSecurity(event) && !shouldSendGeneral(event) && !specificId) return;
  const embed = buildEventEmbed(event);

  if (shouldSendSecurity(event)) {
    const channel = await resolveTextChannel(client, guild, securityId || (event.category === "security" ? specificId : undefined));
    if (!channel) throw new Error("Canal privado de segurança Roblox indisponível.");
    await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
    return;
  }
  if (shouldSendGeneral(event) || specificId) {
    const channel = await resolveTextChannel(client, guild, specificId || generalId);
    if (!channel) throw new Error("Canal privado de logs Roblox indisponível.");
    await channel.send({ embeds: [embed], allowedMentions: { parse: [] } });
  }
}

function normalizeIncoming(body: unknown): RobloxBridgeEvent | null {
  const input = safeObject(body);
  const eventName = normalizeString(input.event, 80);
  if (!eventName || !/^[a-z0-9_.-]{3,80}$/i.test(eventName)) return null;
  const playerRaw = safeObject(input.player);
  const serverRaw = safeObject(input.server);
  const data = safeObject(input.data);
  const category = categoryForEvent(eventName.toLowerCase());
  const requestedSeverity = normalizeSeverity(input.severity);
  return {
    id: makeId(),
    receivedAt: Date.now(),
    event: eventName.toLowerCase(),
    category,
    severity: deriveSeverity(eventName.toLowerCase(), requestedSeverity, data),
    player: Object.keys(playerRaw).length ? {
      userId: normalizeString(playerRaw.userId, 24),
      username: normalizeString(playerRaw.username, 40),
      displayName: normalizeString(playerRaw.displayName, 40),
    } : undefined,
    server: Object.keys(serverRaw).length ? {
      jobId: normalizeString(serverRaw.jobId, 80),
      placeId: normalizeString(serverRaw.placeId, 30),
      name: normalizeString(serverRaw.name, 80),
    } : undefined,
    data,
  };
}

export function robloxBridgeConfigured(): boolean {
  return Boolean(process.env.ROBLOX_BRIDGE_SECRET?.trim());
}

export function getRobloxBridgeStats(): Readonly<BridgeStats> {
  return { ...stats };
}

export function getRecentRobloxEvents(limit = 10): RecentEvent[] {
  return recentEvents.slice(0, Math.max(1, Math.min(50, limit)));
}

export function registerRobloxBridgeRoutes(app: Express, client: Client): void {
  app.post("/api/roblox/events", async (req, res) => {
    if (!robloxBridgeConfigured()) {
      res.status(503).json({ ok: false, error: "bridge_not_configured" });
      return;
    }
    if (!isAuthorized(req)) {
      stats.rejected += 1;
      res.status(401).json({ ok: false, error: "unauthorized" });
      return;
    }
    const event = normalizeIncoming(req.body);
    if (!event) {
      stats.rejected += 1;
      res.status(400).json({ ok: false, error: "invalid_event" });
      return;
    }
    const now = Date.now();
    cleanupCaches(now);
    const serverKey = event.server?.jobId || "unknown";
    const externalId = normalizeString(safeObject(req.body).eventId, 120);
    const dedupeKey = externalId ? JSON.stringify([serverKey, externalId]) : null;
    const previous = dedupeKey ? dedupe.get(dedupeKey) : undefined;
    if (previous && now - previous.at < 600_000) {
      res.status(202).json({ ok: true, duplicate: true, id: previous.id });
      return;
    }
    if ((dedupeKey && pendingIds.has(dedupeKey)) || inFlight >= MAX_IN_FLIGHT || (dedupeKey && !previous && dedupe.size >= MAX_DEDUPE)) {
      stats.rejected += 1;
      res.set("Retry-After", "5").status(503).json({ ok: false, error: "bridge_busy" });
      return;
    }
    if (!allowRate(serverKey)) {
      stats.rejected += 1;
      res.set("Retry-After", "60").status(429).json({ ok: false, error: "rate_limited" });
      return;
    }
    if (dedupeKey) pendingIds.add(dedupeKey);
    inFlight++;
    try {
      await recordRobloxEvent({
      id: event.id,
      guildId: process.env.ROBLOX_BRIDGE_GUILD_ID?.trim() || process.env.DISCORD_GUILD_ID?.trim() || "auto",
      eventType: event.event,
      category: event.category,
      severity: event.severity,
      userId: event.player?.userId ?? null,
      username: event.player?.username ?? null,
      jobId: event.server?.jobId ?? null,
      payload: { player: event.player ?? null, server: event.server ?? null, data: event.data },
      createdAt: event.receivedAt,
      });
    } catch {
      inFlight--;
      stats.rejected++;
      res.set("Retry-After", "5").status(503).json({ ok: false, error: "storage_unavailable" });
      return;
    } finally { if (dedupeKey) pendingIds.delete(dedupeKey); }
    if (dedupeKey) dedupe.set(dedupeKey, { at: now, id: event.id });
    remember(event);
    void dispatch(client, event).catch(() => console.error("[ROBLOX] Falha de entrega", event.id)).finally(() => { inFlight--; });
    res.status(202).json({ ok: true, id: event.id, severity: event.severity });
  });

  app.get("/api/roblox/status", (_req, res) => {
    res.json({
      enabled: robloxBridgeConfigured(),
      received: stats.received,
      rejected: stats.rejected,
      lastEventAt: stats.lastEventAt,
    });
  });
}
