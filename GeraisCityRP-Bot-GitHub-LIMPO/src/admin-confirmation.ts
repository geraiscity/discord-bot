import { randomUUID } from "node:crypto";
export type Confirmation = { guildId:string; userId:string; action:string; targetId?:string; expiresAt:number };
export class AdminConfirmations {
  private readonly entries = new Map<string,Confirmation>();
  private readonly now: () => number;
  private readonly ttl: number;
  private readonly limit: number;
  constructor(now = Date.now, ttl = 120_000, limit = 100) {
    this.now=now;
    this.ttl=ttl;
    this.limit=limit;
  }
  create(input: Omit<Confirmation,"expiresAt">): string | null {
    for (const [key,value] of this.entries) if (value.expiresAt <= this.now()) this.entries.delete(key);
    if (this.entries.size >= this.limit) return null;
    const key=randomUUID();
    this.entries.set(key,{...input,expiresAt:this.now()+this.ttl});
    return key;
  }
  consume(key:string,guildId:string,userId:string): Confirmation | null {
    const value=this.entries.get(key);
    if (!value || value.guildId!==guildId || value.userId!==userId) return null;
    this.entries.delete(key);
    return value.expiresAt > this.now() ? value : null;
  }
}
