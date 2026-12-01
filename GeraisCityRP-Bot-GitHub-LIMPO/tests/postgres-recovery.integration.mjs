import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import pg from "pg";

const run = promisify(execFile);
const database = process.env.TEST_DATABASE_URL;
const enabled = process.env.RUN_POSTGRES_INTEGRATION === "1";

test("recuperação PostgreSQL: falha de conexão, reinício, migração e replay idempotente", { skip: !enabled, timeout: 90000 }, async () => {
  assert.ok(database, "TEST_DATABASE_URL obrigatório");
  const url = new URL(database);
  assert.ok(["127.0.0.1","localhost"].includes(url.hostname) && url.pathname === "/bot_integration", "Use apenas o banco local descartável bot_integration");
  const directory = await mkdtemp(join(tmpdir(), "bot-pg-integration-"));
  const env = { ...process.env, PERSISTENCE_OUTBOX_DIR: directory, DATABASE_SSL: "false" };
  const invoke = (source, target) => run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", source], { env: { ...env, DATABASE_URL: target }, timeout: 35000 });
  const client = new pg.Client({ connectionString: database });
  try {
    await client.connect();
    // Simula duas tabelas legadas, sem event_id, para validar a migração aditiva.
    await client.query(`create table if not exists gerais_ticket_events (
      id bigserial primary key,guild_id text not null,channel_id text not null,owner_id text,actor_id text,
      action text not null,payload jsonb not null default '{}'::jsonb,created_at timestamptz not null default now()
    ); create table if not exists gerais_verification_events (
      id bigserial primary key,guild_id text not null,user_id text not null,approved boolean not null,method text not null,
      account_age_days integer,email_verified boolean,reason text,created_at timestamptz not null default now()
    );`);
    await client.query("insert into gerais_ticket_events(guild_id,channel_id,action) values ('legacy','legacy','opened')");
    await invoke(`
      import assert from 'node:assert/strict';
      import * as p from './src/persistence.ts';
      await p.persistSecurityIncident({id:'i1',guildId:'g',createdAt:Date.now(),title:'teste',details:'teste',urgent:false});
      await p.recordTicketEvent({guildId:'g',channelId:'t',ownerId:'u',action:'opened'});
      assert.equal(await p.recordTicketRating({guildId:'g',ticketId:'t',userId:'u',rating:5}),true);
      await p.recordVerificationEvent({guildId:'g',userId:'u',approved:true,method:'native'});
      assert.equal(await p.recordAuditEvent({id:'a1',guildId:'g',category:'ROLES',title:'teste',payload:{},createdAt:Date.now()}),true);
      await p.flushPersistence();
      await p.closePersistence();
    `, "postgresql://bot:bot@127.0.0.1:1/bot_integration");
    const pending = await readdir(directory);
    assert.equal(pending.length,5);
    const copies = await Promise.all(pending.map(async name=>[name,await readFile(join(directory,name))]));
    const recover = `
      import assert from 'node:assert/strict';
      import * as p from './src/persistence.ts';
      await p.flushPersistence();
      assert.equal(p.persistenceQueueStats().pending,0);
      await p.closePersistence();
    `;
    await invoke(recover,database);
    assert.equal((await readdir(directory)).length,0);
    // Reproduz uma queda depois do INSERT e antes da confirmação local.
    for (const [name,bytes] of copies) await writeFile(join(directory,name),bytes,{mode:0o600});
    await invoke(recover,database);
    for (const table of ["gerais_security_incidents","gerais_ticket_events","gerais_ticket_ratings","gerais_verification_events","gerais_audit_events"]) {
      const result = await client.query(`select count(*)::int as n from ${table} where guild_id=$1`,["g"]);
      assert.equal(result.rows[0].n,1,table);
    }
    assert.equal((await client.query("select rating from gerais_ticket_ratings where ticket_id='t' and user_id='u'")).rows[0].rating,5);
    assert.equal((await client.query("select count(*)::int as n from gerais_ticket_events where guild_id='legacy'")).rows[0].n,1);
    assert.equal((await readdir(directory)).length,0);
  } finally {
    await client.end().catch(()=>undefined);
    await rm(directory,{recursive:true,force:true});
  }
});
