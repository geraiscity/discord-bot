import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PersistenceOutbox } from "../src/persistence-outbox.ts";

test("fila persiste após reinício e confirma somente o registro processado", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bot-outbox-"));
  try {
    const first = new PersistenceOutbox(dir);
    assert.equal(await first.enqueue("ticket", ["g", "c", null, null, "opened", "{}"]), true);
    assert.equal(await first.enqueue("rating", ["g", "c", "u", 5]), true);
    const restarted = new PersistenceOutbox(dir);
    const batch = await restarted.batch();
    assert.equal(batch.length, 2);
    assert.deepEqual(new Set(batch.map(x => x.entry.kind)), new Set(["ticket", "rating"]));
    assert.equal((await stat(join(dir, batch[0].name))).mode & 0o777, 0o600);
    await restarted.acknowledge(batch[0].name);
    assert.equal((await new PersistenceOutbox(dir).batch()).length, 1);
  } finally { await rm(dir, {recursive:true, force:true}); }
});

test("fila cheia recusa registro novo sem apagar registros existentes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bot-outbox-"));
  try {
    const queue = new PersistenceOutbox(dir, 2, 4096, 1024);
    const results = await Promise.all(Array.from({length:3}, (_,i)=>queue.enqueue("audit",[i])));
    assert.deepEqual(results, [true,true,false]);
    assert.equal(await queue.enqueue("audit",["x".repeat(2048)]),false);
    const batch = await queue.batch();
    assert.equal(batch.length,2);
    await queue.acknowledge(batch[0].name);
    assert.equal(await queue.enqueue("audit",[4]),true);
    assert.equal((await readdir(dir)).length,2);
  } finally { await rm(dir, {recursive:true, force:true}); }
});

test("limite de bytes é preservado ao reabrir a fila", async () => {
  const dir = await mkdtemp(join(tmpdir(), "bot-outbox-"));
  try {
    const queue = new PersistenceOutbox(dir, 10, 500, 500);
    assert.equal(await queue.enqueue("audit",["x".repeat(250)]),true);
    const next = new PersistenceOutbox(dir, 10, 500, 500);
    assert.equal(await next.enqueue("audit",["x".repeat(250)]),false);
    assert.equal((await next.batch()).length,1);
  } finally { await rm(dir, {recursive:true, force:true}); }
});
