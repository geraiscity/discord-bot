import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

export const OUTBOX_KINDS = ["incident", "ticket", "rating", "verification", "roblox", "audit"] as const;
export type OutboxKind = typeof OUTBOX_KINDS[number];
export interface OutboxEntry {
  id: string;
  kind: OutboxKind;
  createdAt: number;
  args: unknown[];
}

const FILE_RE = /^\d{13}-[a-f0-9-]{36}\.json$/;

export class PersistenceOutbox {
  private tail: Promise<unknown> = Promise.resolve();
  private pending = 0;
  private files: Map<string, number> | null = null;
  private bytes = 0;
  private readonly directory: string;
  private readonly maxFiles: number;
  private readonly maxBytes: number;
  private readonly maxEntryBytes: number;
  constructor(directory: string, maxFiles = 2000, maxBytes = 64 * 1024 * 1024, maxEntryBytes = 160 * 1024) {
    this.directory = directory;
    this.maxFiles = maxFiles;
    this.maxBytes = maxBytes;
    this.maxEntryBytes = maxEntryBytes;
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const task = this.tail.then(work);
    this.tail = task.catch(() => undefined);
    return task;
  }

  private async initialize(): Promise<Map<string, number>> {
    if (this.files) return this.files;
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const files = new Map<string, number>();
    let total = 0;
    for (const name of await readdir(this.directory)) {
      if (!FILE_RE.test(name)) continue;
      const size = (await stat(join(this.directory, name))).size;
      files.set(name, size);
      total += size;
    }
    this.bytes = total;
    this.files = files;
    return files;
  }

  async enqueue(kind: OutboxKind, args: unknown[]): Promise<boolean> {
    if (!OUTBOX_KINDS.includes(kind) || this.pending >= 256) return false;
    this.pending++;
    try {
      return await this.serialize(async () => {
        const files = await this.initialize();
        const entry: OutboxEntry = { id: randomUUID(), kind, createdAt: Date.now(), args };
        const data = JSON.stringify(entry);
        const bytes = Buffer.byteLength(data);
        if (files.size >= this.maxFiles || bytes > this.maxEntryBytes || this.bytes + bytes > this.maxBytes) return false;
        const name = `${String(entry.createdAt).padStart(13, "0")}-${entry.id}.json`;
        const path = join(this.directory, name), temporary = path + ".tmp";
        try {
          const file = await open(temporary, "wx", 0o600);
          try { await file.writeFile(data, "utf8"); await file.sync(); }
          finally { await file.close(); }
          await rename(temporary, path);
          files.set(name, bytes);
          this.bytes += bytes;
          // Linux/POSIX: registra a renomeação antes de confirmar.
          const dir = await open(this.directory, "r");
          try { await dir.sync(); } finally { await dir.close(); }
          return true;
        } catch (error) {
          await unlink(temporary).catch(() => undefined);
          throw error;
        }
      });
    } finally { this.pending--; }
  }

  async batch(limit = 50): Promise<Array<{ name: string; entry: OutboxEntry }>> {
    return this.serialize(async () => {
      const files = await this.initialize();
      const result: Array<{ name: string; entry: OutboxEntry }> = [];
      for (const name of [...files.keys()].sort().slice(0, limit)) {
        const size = files.get(name)!;
        if (size > this.maxEntryBytes) throw new Error("Registro local excede limite: " + name);
        const entry = JSON.parse(await readFile(join(this.directory, name), "utf8")) as OutboxEntry;
        if (!entry || !OUTBOX_KINDS.includes(entry.kind) || !Array.isArray(entry.args) ||
            !Number.isSafeInteger(entry.createdAt) || name !== `${String(entry.createdAt).padStart(13, "0")}-${entry.id}.json`) {
          throw new Error("Registro local inválido: " + name);
        }
        result.push({ name, entry });
      }
      return result;
    });
  }

  async acknowledge(name: string): Promise<void> {
    await this.serialize(async () => {
      const files = await this.initialize();
      const size = files.get(name);
      if (size === undefined) return;
      await unlink(join(this.directory, name));
      files.delete(name);
      this.bytes -= size;
    });
  }

  async waitForWrites(): Promise<void> { await this.tail; }
  stats(): { pending: number | null; bytes: number; writing: number } {
    return { pending: this.files?.size ?? null, bytes: this.bytes, writing: this.pending };
  }
}
