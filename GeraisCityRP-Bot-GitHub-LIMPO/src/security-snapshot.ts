import {
  ChannelType,
  Guild,
  OverwriteType,
  type GuildBasedChannel,
} from "discord.js";
import { mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { loadLatestSnapshotFromDatabase, saveSnapshotToDatabase } from "./persistence.js";

const SNAPSHOT_FILE = resolve(process.env.SECURITY_SNAPSHOT_FILE || ".data/gerais-snapshot.json");
const HISTORY_DIR = resolve(process.env.SECURITY_SNAPSHOT_HISTORY_DIR || ".data/gerais-snapshots");
const MAX_HISTORY = 10;
const busyGuilds = new Set<string>();
interface RestoreJournal {
  roles: Record<string, string>;
  channels: Record<string, string>;
  pending: string | null;
}
function journalPath(snapshot: GuildSnapshot): string {
  return join(HISTORY_DIR, snapshot.guildId, `restore-${snapshot.createdAt}.json`);
}
async function readJournal(snapshot: GuildSnapshot): Promise<RestoreJournal> {
  try {
    const journal = JSON.parse(await readFile(journalPath(snapshot), "utf8")) as RestoreJournal;
    const validMap = (value: unknown): boolean => Boolean(value && typeof value === "object" && !Array.isArray(value) && Object.entries(value).every(([key, target]) => /^\d{15,22}$/.test(key) && typeof target === "string" && /^\d{15,22}$/.test(target)));
    if (!journal || !validMap(journal.roles) || !validMap(journal.channels) ||
        (journal.pending !== null && (typeof journal.pending !== "string" || !/^(role|channel):\d{15,22}$/.test(journal.pending)))) throw new Error("Journal de restauração inválido.");
    return journal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { roles: {}, channels: {}, pending: null };
  }
}
async function writeJournal(snapshot: GuildSnapshot, journal: RestoreJournal): Promise<void> {
  const path = journalPath(snapshot);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path + ".tmp", JSON.stringify(journal), { mode: 0o600 });
  await rename(path + ".tmp", path);
}
async function withGuildLock<T>(guild: Guild, action: () => Promise<T>): Promise<T> {
  if (busyGuilds.has(guild.id)) throw new Error("Já existe um backup ou restauração em execução para este servidor.");
  busyGuilds.add(guild.id);
  try { return await action(); }
  finally { busyGuilds.delete(guild.id); }
}

interface RoleSnapshot {
  id: string;
  name: string;
  color: number;
  hoist: boolean;
  position: number;
  permissions: string;
  mentionable: boolean;
}

interface OverwriteSnapshot {
  id: string;
  type: number;
  allow: string;
  deny: string;
}

interface ChannelSnapshot {
  id: string;
  name: string;
  type: number;
  parentId: string | null;
  position: number;
  topic?: string | null;
  nsfw?: boolean;
  rateLimitPerUser?: number;
  permissionOverwrites: OverwriteSnapshot[];
}

export interface GuildSnapshot {
  version: 3;
  guildId: string;
  createdAt: number;
  guildName: string;
  roles: RoleSnapshot[];
  channels: ChannelSnapshot[];
}

function snapshotChannel(channel: GuildBasedChannel): ChannelSnapshot {
  const permissionOverwrites = "permissionOverwrites" in channel
    ? channel.permissionOverwrites.cache.map((overwrite) => ({
        id: overwrite.id,
        type: overwrite.type,
        allow: overwrite.allow.bitfield.toString(),
        deny: overwrite.deny.bitfield.toString(),
      }))
    : [];
  return {
    id: channel.id,
    name: channel.name,
    type: channel.type,
    parentId: "parentId" in channel ? channel.parentId : null,
    position: "rawPosition" in channel ? channel.rawPosition : 0,
    topic: "topic" in channel && typeof channel.topic === "string" ? channel.topic : null,
    nsfw: "nsfw" in channel && typeof channel.nsfw === "boolean" ? channel.nsfw : undefined,
    rateLimitPerUser: "rateLimitPerUser" in channel && typeof channel.rateLimitPerUser === "number" ? channel.rateLimitPerUser : undefined,
    permissionOverwrites,
  };
}

async function rotateHistory(guildId: string): Promise<void> {
  const dir = join(HISTORY_DIR, guildId);
  const files = (await readdir(dir).catch(() => []))
    .filter((name) => /^snapshot-\d+\.json$/.test(name))
    .sort()
    .reverse();
  for (const stale of files.slice(MAX_HISTORY)) {
    await unlink(join(dir, stale)).catch(() => undefined);
  }
}

export async function createGuildSnapshot(guild: Guild): Promise<GuildSnapshot> {
  return withGuildLock(guild, () => createSnapshotUnlocked(guild));
}

async function createSnapshotUnlocked(guild: Guild): Promise<GuildSnapshot> {
  await guild.roles.fetch();
  await guild.channels.fetch();
  const snapshot: GuildSnapshot = {
    version: 3,
    guildId: guild.id,
    createdAt: Date.now(),
    guildName: guild.name,
    roles: guild.roles.cache
      .filter((role) => role.id !== guild.id && !role.managed)
      .sort((a, b) => a.position - b.position)
      .map((role) => ({
        id: role.id,
        name: role.name,
        color: role.color,
        hoist: role.hoist,
        position: role.position,
        permissions: role.permissions.bitfield.toString(),
        mentionable: role.mentionable,
      })),
    channels: guild.channels.cache
      .filter((channel) => !channel.isThread())
      .sort((a, b) => ("rawPosition" in a ? a.rawPosition : 0) - ("rawPosition" in b ? b.rawPosition : 0))
      .map(snapshotChannel),
  };

  await mkdir(dirname(SNAPSHOT_FILE), { recursive: true });
  const temp = `${SNAPSHOT_FILE}.${guild.id}.${process.pid}.tmp`;
  await writeFile(temp, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
  await rename(temp, SNAPSHOT_FILE);

  const historyDir = join(HISTORY_DIR, guild.id);
  await mkdir(historyDir, { recursive: true });
  const historyPath = join(historyDir, `snapshot-${snapshot.createdAt}.json`);
  await writeFile(historyPath + ".tmp", JSON.stringify(snapshot, null, 2), { mode: 0o600 });
  await rename(historyPath + ".tmp", historyPath);
  await rotateHistory(guild.id);
  await saveSnapshotToDatabase(guild.id, snapshot.createdAt, snapshot);
  return snapshot;
}

function normalizeSnapshot(parsed: GuildSnapshot | (Omit<GuildSnapshot, "version"> & { version: 2 }), guildId: string): GuildSnapshot | null {
  if (!parsed || (parsed.version !== 2 && parsed.version !== 3) || parsed.guildId !== guildId || !Number.isSafeInteger(parsed.createdAt) || parsed.createdAt <= 0 || !Array.isArray(parsed.roles) || !Array.isArray(parsed.channels)) return null;
  const id = (value: unknown): value is string => typeof value === "string" && /^\d{15,22}$/.test(value);
  const bits = (value: unknown): value is string => typeof value === "string" && /^\d{1,25}$/.test(value);
  const name = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 100;
  if (parsed.roles.some(r => !r || !id(r.id) || r.id === guildId || !name(r.name) || !bits(r.permissions) || !Number.isInteger(r.color) || r.color < 0 || r.color > 0xffffff || typeof r.hoist !== "boolean" || typeof r.mentionable !== "boolean")) return null;
  if (parsed.channels.some(c => !c || !id(c.id) || !name(c.name) || !Number.isInteger(c.type) || (c.parentId !== null && !id(c.parentId)) || !Array.isArray(c.permissionOverwrites) || c.permissionOverwrites.some(o => !o || !id(o.id) || ![OverwriteType.Member, OverwriteType.Role].includes(o.type) || !bits(o.allow) || !bits(o.deny)))) return null;
  if (new Set(parsed.roles.map(r => r.id)).size !== parsed.roles.length || new Set(parsed.channels.map(c => c.id)).size !== parsed.channels.length) return null;
  return { ...parsed, version: 3 } as GuildSnapshot;
}

export async function loadGuildSnapshot(guildId: string): Promise<GuildSnapshot | null> {
  const fromDatabase = await loadLatestSnapshotFromDatabase<GuildSnapshot | (Omit<GuildSnapshot, "version"> & { version: 2 })>(guildId);
  let latest = fromDatabase ? normalizeSnapshot(fromDatabase, guildId) : null;
  const dir = join(HISTORY_DIR, guildId);
  const history = (await readdir(dir).catch(() => [])).filter(name => /^snapshot-\d+\.json$/.test(name))
    .sort((a,b)=>Number(b.slice(9,-5))-Number(a.slice(9,-5)));
  // A cópia principal pode ser mais recente; histórico é ordenado pelo timestamp gravado.
  for (const path of [SNAPSHOT_FILE, ...history.map(name=>join(dir,name))]) {
    const stamp = path === SNAPSHOT_FILE ? null : Number(path.slice(path.lastIndexOf("snapshot-")+9,-5));
    if (stamp !== null && latest && stamp <= latest.createdAt) break;
    try {
      const parsed = normalizeSnapshot(JSON.parse(await readFile(path,"utf8")),guildId);
      if (parsed && (stamp===null || parsed.createdAt===stamp) && (!latest || parsed.createdAt>latest.createdAt)) latest=parsed;
    } catch { /* tenta a próxima cópia válida */ }
  }
  return latest;
}

function supportedChannelType(type: number): type is ChannelType {
  return [
    ChannelType.GuildCategory,
    ChannelType.GuildText,
    ChannelType.GuildAnnouncement,
    ChannelType.GuildVoice,
    ChannelType.GuildStageVoice,
    ChannelType.GuildForum,
  ].includes(type as ChannelType);
}

export interface RestorePreview {
  missingRoles: Array<{ id: string; name: string }>;
  missingChannels: Array<{ id: string; name: string; type: number }>;
  unsupportedChannels: number;
}

export async function previewGuildRestore(guild: Guild, snapshot: GuildSnapshot): Promise<RestorePreview> {
  if (!normalizeSnapshot(snapshot, guild.id)) throw new Error("Snapshot inválido ou de outro servidor.");
  const journal = await readJournal(snapshot);
  await guild.roles.fetch();
  await guild.channels.fetch();
  return {
    missingRoles: snapshot.roles
      .filter((role) => !guild.roles.cache.has(role.id) && !guild.roles.cache.has(journal.roles[role.id] ?? ""))
      .map((role) => ({ id: role.id, name: role.name })),
    missingChannels: snapshot.channels
      .filter((channel) => !guild.channels.cache.has(channel.id) && !guild.channels.cache.has(journal.channels[channel.id] ?? "") && supportedChannelType(channel.type))
      .map((channel) => ({ id: channel.id, name: channel.name, type: channel.type })),
    unsupportedChannels: snapshot.channels.filter((channel) => !guild.channels.cache.has(channel.id) && !supportedChannelType(channel.type)).length,
  };
}

export interface RestoreReport {
  rolesCreated: number;
  channelsCreated: number;
  skipped: number;
}

export async function restoreGuildSnapshot(guild: Guild, snapshot: GuildSnapshot): Promise<RestoreReport> {
  if (!normalizeSnapshot(snapshot, guild.id)) throw new Error("Snapshot inválido ou de outro servidor.");
  return withGuildLock(guild, () => restoreSnapshotUnlocked(guild, snapshot));
}
async function restoreSnapshotUnlocked(guild: Guild, snapshot: GuildSnapshot): Promise<RestoreReport> {
  const journal = await readJournal(snapshot);
  if (journal.pending) throw new Error("Uma criação anterior ficou sem confirmação. Revise o item no Discord antes de repetir a restauração.");
  const roleMap = new Map<string, string>();
  roleMap.set(guild.id, guild.id);
  let rolesCreated = 0;
  let channelsCreated = 0;
  let skipped = 0;

  await guild.roles.fetch();
  await guild.channels.fetch();

  for (const saved of snapshot.roles) {
    const existing = guild.roles.cache.get(saved.id) ?? guild.roles.cache.get(journal.roles[saved.id] ?? "");
    if (existing) {
      roleMap.set(saved.id, existing.id);
      continue;
    }
    journal.pending = `role:${saved.id}`;
    await writeJournal(snapshot, journal);
    const created = await guild.roles.create({
      name: saved.name,
      color: saved.color,
      hoist: saved.hoist,
      permissions: BigInt(saved.permissions),
      mentionable: saved.mentionable,
      reason: "Shield: restauração de snapshot",
    }).catch(() => null);
    if (!created) throw new Error(`Não foi possível confirmar a criação do cargo ${saved.name}; restauração pausada para evitar duplicatas.`);
    journal.roles[saved.id] = created.id;
    journal.pending = null;
    await writeJournal(snapshot, journal);
    roleMap.set(saved.id, created.id);
    rolesCreated++;
  }

  const channelMap = new Map<string, string>();
  for (const saved of snapshot.channels) {
    const existing = guild.channels.cache.get(saved.id) ?? guild.channels.cache.get(journal.channels[saved.id] ?? "");
    if (existing) channelMap.set(saved.id, existing.id);
  }

  const createOne = async (saved: ChannelSnapshot) => {
    if (channelMap.has(saved.id)) return;
    if (!supportedChannelType(saved.type)) { skipped++; return; }
    const parent = saved.parentId ? channelMap.get(saved.parentId) ?? guild.channels.cache.get(saved.parentId)?.id : undefined;
    if (saved.parentId && !parent) { skipped++; return; }
    // Não recriar canal sem uma ACL completa: um cargo ausente pode representar uma negação importante.
    if (saved.permissionOverwrites.some(o => o.type === OverwriteType.Role && !roleMap.has(o.id) && !guild.roles.cache.has(o.id))) { skipped++; return; }
    const overwrites = saved.permissionOverwrites.map((overwrite) => ({
      id: roleMap.get(overwrite.id) ?? overwrite.id,
      type: overwrite.type === OverwriteType.Member ? OverwriteType.Member : OverwriteType.Role,
      allow: BigInt(overwrite.allow),
      deny: BigInt(overwrite.deny),
    }));
    const options: Record<string, unknown> = {
      name: saved.name,
      type: saved.type,
      parent,
      permissionOverwrites: overwrites,
      reason: "Shield: restauração de snapshot",
    };
    if ([ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(saved.type as ChannelType)) {
      options.topic = saved.topic ?? undefined;
      options.nsfw = saved.nsfw ?? false;
      options.rateLimitPerUser = saved.rateLimitPerUser ?? 0;
    }
    journal.pending = `channel:${saved.id}`;
    await writeJournal(snapshot, journal);
    const created = await guild.channels.create(options as never).catch(() => null);
    if (!created) throw new Error(`Não foi possível confirmar a criação do canal ${saved.name}; restauração pausada para evitar duplicatas.`);
    journal.channels[saved.id] = created.id;
    journal.pending = null;
    await writeJournal(snapshot, journal);
    channelMap.set(saved.id, created.id);
    channelsCreated++;
  };

  for (const saved of snapshot.channels.filter((channel) => channel.type === ChannelType.GuildCategory)) await createOne(saved);
  for (const saved of snapshot.channels.filter((channel) => channel.type !== ChannelType.GuildCategory)) await createOne(saved);

  return { rolesCreated, channelsCreated, skipped };
}

export function snapshotFilePath(): string { return SNAPSHOT_FILE; }
export function snapshotHistoryDirectory(): string { return HISTORY_DIR; }
