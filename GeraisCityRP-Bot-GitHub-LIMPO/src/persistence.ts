import pg, { type Pool as PgPool, type QueryResult, type QueryResultRow } from "pg";
import { WorkLimit } from "./resource-limits.js";
import { resolve } from "node:path";
import { PersistenceOutbox, type OutboxKind, type OutboxEntry } from "./persistence-outbox.js";

const { Pool } = pg;

export type PersistenceMode = "postgresql" | "arquivo";

let pool: PgPool | null = null;
let initPromise: Promise<PgPool | null> | null = null;
let lastDatabaseErrorAt = 0;
let closing = false;
let lastPoolWarningAt = 0;
const outbox = new PersistenceOutbox(resolve(process.env.PERSISTENCE_OUTBOX_DIR || ".data/persistence-outbox"));
let flushPromise: Promise<void> | null = null;
let retryTimer: NodeJS.Timeout | null = null;
let rejectedWrites = 0;
let lastWriteWarning = 0;
let databaseHealthy = false;
let nextRecoveryAt = 0;
const directQueries = new WorkLimit(4);
export function databaseConnectionStats() {
  return { total: pool?.totalCount ?? 0, idle: pool?.idleCount ?? 0, waiting: pool?.waitingCount ?? 0, direct: directQueries.stats() };
}
async function directQuery<T extends QueryResultRow = QueryResultRow>(db: PgPool, sql: string, args: unknown[]): Promise<QueryResult<T>> {
  const release = directQueries.acquire();
  if (!release) throw new Error("PostgreSQL ocupado; tentativa direta recusada.");
  try { return await db.query<T>(sql, args); } finally { release(); }
}

function databaseUrl(): string {
  return process.env.DATABASE_URL?.trim() ?? "";
}

async function initializePool(): Promise<PgPool | null> {
  if (closing || !databaseUrl()) return null;
  if (pool) return pool;
  if (Date.now() - lastDatabaseErrorAt < 30_000) return null;

  const candidate = new Pool({
    connectionString: databaseUrl(),
    max: 5,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 8_000,
    statement_timeout: 15_000,
    query_timeout: 20_000,
    application_name: "discord-bot",
    ssl: process.env.DATABASE_SSL === "false" ? false : undefined,
  });

  candidate.on("error", (error) => {
    databaseHealthy = false;
    if (Date.now() - lastPoolWarningAt >= 30_000) {
      lastPoolWarningAt = Date.now();
      console.error("Conexão ociosa PostgreSQL interrompida:", error.message);
    }
  });

  try {
    await candidate.query("select 1");
    await candidate.query(`
      create table if not exists gerais_bot_state (
        key text primary key,
        value jsonb not null,
        updated_at timestamptz not null default now()
      );

      create table if not exists gerais_security_incidents (
        id text primary key,
        guild_id text not null,
        created_at bigint not null,
        title text not null,
        details text not null,
        urgent boolean not null default false
      );
      create index if not exists gerais_security_incidents_guild_created_idx
        on gerais_security_incidents (guild_id, created_at desc);

      create table if not exists gerais_ticket_events (
        id bigserial primary key,
        guild_id text not null,
        channel_id text not null,
        owner_id text,
        actor_id text,
        action text not null,
        payload jsonb not null default '{}'::jsonb,
        created_at timestamptz not null default now()
      );
      create index if not exists gerais_ticket_events_channel_idx
        on gerais_ticket_events (channel_id, created_at desc);

      create table if not exists gerais_ticket_ratings (
        id bigserial primary key,
        guild_id text not null,
        ticket_id text not null,
        user_id text not null,
        rating integer not null check (rating between 1 and 5),
        created_at timestamptz not null default now(),
        unique (ticket_id, user_id)
      );

      create table if not exists gerais_verification_events (
        id bigserial primary key,
        guild_id text not null,
        user_id text not null,
        approved boolean not null,
        method text not null,
        account_age_days integer,
        email_verified boolean,
        reason text,
        created_at timestamptz not null default now()
      );
      create index if not exists gerais_verification_events_user_idx
        on gerais_verification_events (guild_id, user_id, created_at desc);

      create table if not exists gerais_snapshots (
        guild_id text not null,
        created_at bigint not null,
        snapshot jsonb not null,
        primary key (guild_id, created_at)
      );
      create index if not exists gerais_snapshots_guild_created_idx
        on gerais_snapshots (guild_id, created_at desc);

      create table if not exists gerais_roblox_events (
        id text primary key,
        guild_id text not null,
        event_type text not null,
        category text not null,
        severity text not null,
        user_id text,
        username text,
        job_id text,
        payload jsonb not null default '{}'::jsonb,
        created_at bigint not null
      );
      create index if not exists gerais_roblox_events_created_idx
        on gerais_roblox_events (guild_id, created_at desc);
      create index if not exists gerais_roblox_events_user_idx
        on gerais_roblox_events (guild_id, user_id, created_at desc);
      alter table gerais_ticket_events add column if not exists event_id text;
      create unique index if not exists gerais_ticket_events_event_id_idx on gerais_ticket_events (event_id);
      alter table gerais_verification_events add column if not exists event_id text;
      create unique index if not exists gerais_verification_events_event_id_idx on gerais_verification_events (event_id);
      create table if not exists gerais_audit_events (
        id text primary key, guild_id text not null, category text not null,
        title text not null, payload jsonb not null, created_at bigint not null
      );
      create index if not exists gerais_audit_events_guild_created_idx on gerais_audit_events (guild_id, created_at desc);
    `);
    if (closing) { await candidate.end(); return null; }
    pool = candidate;
    databaseHealthy = true;
    console.log("Persistência PostgreSQL do Bot conectada.");
    return pool;
  } catch (error) {
    databaseHealthy = false;
    lastDatabaseErrorAt = Date.now();
    console.error("PostgreSQL indisponível; usando arquivos locais como fallback:", error);
    await candidate.end().catch(() => undefined);
    return null;
  }
}

async function getPool(): Promise<PgPool | null> {
  if (closing || !databaseUrl()) return null;
  if (pool) return pool;
  if (!initPromise) {
    initPromise = initializePool().finally(() => {
      initPromise = null;
    });
  }
  return initPromise;
}

/** Health checks não iniciam conexão nem aguardam PostgreSQL. */
export function cachedPersistenceMode(): PersistenceMode {
  return pool && databaseHealthy ? "postgresql" : "arquivo";
}

export async function persistenceMode(): Promise<PersistenceMode> {
  await getPool();
  return cachedPersistenceMode();
}

const INSERTS: Record<OutboxKind, string> = {
  incident: `insert into gerais_security_incidents (id,guild_id,created_at,title,details,urgent)
    values ($1,$2,$3,$4,$5,$6) on conflict (id) do nothing`,
  ticket: `insert into gerais_ticket_events (guild_id,channel_id,owner_id,actor_id,action,payload,created_at,event_id)
    values ($1,$2,$3,$4,$5,$6::jsonb,to_timestamp($7::double precision / 1000),$8) on conflict (event_id) do nothing`,
  rating: `insert into gerais_ticket_ratings (guild_id,ticket_id,user_id,rating,created_at)
    values ($1,$2,$3,$4,to_timestamp($5::double precision / 1000)) on conflict (ticket_id,user_id) do nothing`,
  verification: `insert into gerais_verification_events (guild_id,user_id,approved,method,account_age_days,email_verified,reason,created_at,event_id)
    values ($1,$2,$3,$4,$5,$6,$7,to_timestamp($8::double precision / 1000),$9) on conflict (event_id) do nothing`,
  roblox: `insert into gerais_roblox_events (id,guild_id,event_type,category,severity,user_id,username,job_id,payload,created_at)
    values ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10) on conflict (id) do nothing`,
  audit: `insert into gerais_audit_events (id,guild_id,category,title,payload,created_at)
    values ($1,$2,$3,$4,$5::jsonb,$6) on conflict (id) do nothing`,
};

async function insertEntry(db: PgPool, entry: OutboxEntry): Promise<void> {
  const args = [...entry.args];
  if (entry.kind === "ticket" || entry.kind === "verification") args.push(entry.createdAt, entry.id);
  else if (entry.kind === "rating") args.push(entry.createdAt);
  await db.query(INSERTS[entry.kind], args);
}

export function flushPersistence(): Promise<void> {
  if (closing || Date.now() < nextRecoveryAt) return Promise.resolve();
  if (flushPromise) return flushPromise;
  flushPromise = (async () => {
    if (!databaseUrl()) return;
    const db = await getPool();
    if (!db) return;
    await db.query("select 1");
    // Até 50 registros por rodada, mas apenas 10 decodificados simultaneamente.
    for (let round=0; round<5; round++) {
      const batch=await outbox.batch(10);
      for (const {name,entry} of batch) {
        await insertEntry(db,entry);
        await outbox.acknowledge(name);
      }
      if (batch.length<10) break;
    }
    databaseHealthy = true;
  })().catch(error => {
    databaseHealthy = false;
    nextRecoveryAt = Date.now() + 15_000;
    if (Date.now() - lastPoolWarningAt >= 30_000) {
      lastPoolWarningAt = Date.now();
      console.error("[PERSISTÊNCIA] Recuperação pausada; registros locais preservados:", error instanceof Error ? error.name : "erro");
    }
  }).finally(() => { flushPromise = null; });
  return flushPromise;
}

export function startPersistenceRecovery(): void {
  if (retryTimer || closing) return;
  retryTimer = setInterval(() => { void flushPersistence(); }, 15_000);
  retryTimer.unref();
  void flushPersistence();
}

export function persistenceQueueStats() {
  return { ...outbox.stats(), rejectedWrites, databaseHealthy };
}

async function durableWrite(kind: OutboxKind, args: unknown[]): Promise<boolean> {
  let saved = false;
  if (!closing) {
    try { saved = await outbox.enqueue(kind, args); }
    catch { /* Não confirmar uma gravação local que falhou. */ }
  }
  if (!saved) {
    rejectedWrites++;
    if (Date.now() - lastWriteWarning >= 30_000) {
      lastWriteWarning = Date.now();
      console.error("[PERSISTÊNCIA] Registro não armazenado: fila local cheia ou indisponível.", kind);
    }
    return false;
  }
  startPersistenceRecovery();
  void flushPersistence();
  return true;
}

export async function recordAuditEvent(input: { id: string; guildId: string; category: string; title: string; payload: unknown; createdAt: number }): Promise<boolean> {
  return durableWrite("audit", [input.id, input.guildId, input.category, input.title, JSON.stringify(input.payload), input.createdAt]);
}

export async function loadStateFromDatabase<T>(key: string): Promise<T | null> {
  const db = await getPool();
  if (!db) return null;
  try {
    const result = await directQuery<{ value: T }>(db, 
      "select value from gerais_bot_state where key = $1 limit 1",
      [key],
    );
    return result.rows[0]?.value ?? null;
  } catch (error) {
    console.error("Falha ao ler estado no PostgreSQL:", error);
    return null;
  }
}

export async function saveStateToDatabase(key: string, value: unknown): Promise<boolean> {
  const db = await getPool();
  if (!db) return false;
  try {
    await directQuery(db, 
      `insert into gerais_bot_state (key, value, updated_at)
       values ($1, $2::jsonb, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [key, JSON.stringify(value)],
    );
    return true;
  } catch (error) {
    console.error("Falha ao salvar estado no PostgreSQL:", error);
    return false;
  }
}

export interface PersistedSecurityIncident {
  id: string;
  guildId: string;
  createdAt: number;
  title: string;
  details: string;
  urgent: boolean;
}

export async function persistSecurityIncident(incident: PersistedSecurityIncident): Promise<void> {
  await durableWrite("incident", [incident.id, incident.guildId, incident.createdAt, incident.title, incident.details, incident.urgent]);
}

export async function loadRecentSecurityIncidents(guildId: string, limit = 200): Promise<PersistedSecurityIncident[]> {
  const db = await getPool();
  if (!db) return [];
  try {
    const result = await directQuery<{
      id: string;
      guild_id: string;
      created_at: string;
      title: string;
      details: string;
      urgent: boolean;
    }>(db, 
      `select id, guild_id, created_at, title, details, urgent
       from gerais_security_incidents
       where guild_id = $1
       order by created_at desc
       limit $2`,
      [guildId, Math.max(1, Math.min(1000, limit))],
    );
    return result.rows.reverse().map((row) => ({
      id: row.id,
      guildId: row.guild_id,
      createdAt: Number(row.created_at),
      title: row.title,
      details: row.details,
      urgent: row.urgent,
    }));
  } catch (error) {
    console.error("Falha ao carregar incidentes do PostgreSQL:", error);
    return [];
  }
}

export interface TicketEventInput {
  guildId: string;
  channelId: string;
  ownerId?: string | null;
  actorId?: string | null;
  action: string;
  payload?: Record<string, unknown>;
}

export async function recordTicketEvent(event: TicketEventInput): Promise<void> {
  await durableWrite("ticket", [event.guildId, event.channelId, event.ownerId ?? null, event.actorId ?? null, event.action, JSON.stringify(event.payload ?? {})]);
}

export async function recordTicketRating(input: {
  guildId: string;
  ticketId: string;
  userId: string;
  rating: number;
}): Promise<boolean> {
  if (!Number.isInteger(input.rating) || input.rating < 1 || input.rating > 5) return false;
  return durableWrite("rating", [input.guildId, input.ticketId, input.userId, input.rating]);
}

export async function recordVerificationEvent(input: {
  guildId: string;
  userId: string;
  approved: boolean;
  method: "native" | "oauth_email";
  accountAgeDays?: number;
  emailVerified?: boolean | null;
  reason?: string;
}): Promise<void> {
  await durableWrite("verification", [input.guildId, input.userId, input.approved, input.method, input.accountAgeDays ?? null, input.emailVerified ?? null, input.reason ?? null]);
}


export interface RobloxEventInput {
  id: string;
  guildId: string;
  eventType: string;
  category: string;
  severity: string;
  userId?: string | null;
  username?: string | null;
  jobId?: string | null;
  payload?: Record<string, unknown>;
  createdAt: number;
}

export async function recordRobloxEvent(event: RobloxEventInput): Promise<void> {
  if (!await durableWrite("roblox", [
    event.id, event.guildId, event.eventType, event.category, event.severity,
    event.userId ?? null, event.username ?? null, event.jobId ?? null,
    JSON.stringify(event.payload ?? {}), event.createdAt,
  ])) throw new Error("Evento Roblox não armazenado.");
}

export async function saveSnapshotToDatabase(guildId: string, createdAt: number, snapshot: unknown): Promise<void> {
  const db = await getPool();
  if (!db) return;
  try {
    await directQuery(db, 
      `insert into gerais_snapshots (guild_id, created_at, snapshot)
       values ($1, $2, $3::jsonb)
       on conflict (guild_id, created_at) do update set snapshot = excluded.snapshot`,
      [guildId, createdAt, JSON.stringify(snapshot)],
    );
    await directQuery(db, 
      `delete from gerais_snapshots
       where guild_id = $1 and created_at not in (
         select created_at from gerais_snapshots where guild_id = $1 order by created_at desc limit 10
       )`,
      [guildId],
    );
  } catch (error) {
    console.error("Falha ao persistir snapshot no PostgreSQL:", error);
  }
}

export async function loadLatestSnapshotFromDatabase<T>(guildId: string): Promise<T | null> {
  const db = await getPool();
  if (!db) return null;
  try {
    const result = await directQuery<{ snapshot: T }>(db, 
      `select snapshot from gerais_snapshots where guild_id = $1 order by created_at desc limit 1`,
      [guildId],
    );
    return result.rows[0]?.snapshot ?? null;
  } catch (error) {
    console.error("Falha ao ler snapshot do PostgreSQL:", error);
    return null;
  }
}

export async function closePersistence(): Promise<void> {
  closing = true;
  if (retryTimer) clearInterval(retryTimer);
  retryTimer = null;
  await outbox.waitForWrites();
  await flushPromise?.catch(() => undefined);
  await initPromise?.catch(() => null);
  if (!pool) return;
  const current = pool;
  pool = null;
  await current.end().catch(() => undefined);
}

/** Counts persisted attempts, not unique members or pending local events. */
export async function verificationAttemptCounts(guildId: string): Promise<{approved:number; denied:number} | null> {
  const db = await getPool();
  if (!db) return null;
  try {
    const result = await directQuery<{approved:string;denied:string}>(db,
      "select count(*) filter (where approved) as approved, count(*) filter (where not approved) as denied from gerais_verification_events where guild_id=$1", [guildId]);
    return { approved:Number(result.rows[0].approved), denied:Number(result.rows[0].denied) };
  } catch { return null; }
}
