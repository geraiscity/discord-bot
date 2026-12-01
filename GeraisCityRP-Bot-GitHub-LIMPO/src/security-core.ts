/** Helpers sem acesso ao Discord: decisões verificáveis com testes. */
export type SecurityMode = "alerta" | "proteger";
export type Detection = "convite" | "possivel_token" | "termo_protegido" | null;

export interface MessageProtectionOptions {
  blockInvites: boolean;
  allowedInviteCodes: readonly string[];
  protectedTerms: readonly string[];
}

export function detectSensitiveContent(
  content: string,
  options: MessageProtectionOptions,
): Detection {
  // Nunca incluímos o texto original em alertas ou logs.
  if (/\bmfa\.[\w-]{35,}\b|\b[\w-]{24,}\.[\w-]{6,}\.[\w-]{27,}\b/.test(content)) {
    return "possivel_token";
  }
  const lower = content.toLocaleLowerCase("en-US");
  if (options.protectedTerms.some((term) => term.trim().length >= 5 && lower.includes(term.trim().toLocaleLowerCase("en-US")))) {
    return "termo_protegido";
  }
  if (options.blockInvites) {
    const regex = /(?:https?:\/\/)?(?:www\.)?(?:discord\.gg\/|discord(?:app)?\.com\/invite\/)([a-z0-9-]+)/gi;
    for (const match of content.matchAll(regex)) {
      const inviteCode = match[1]?.toLowerCase();
      if (inviteCode && !options.allowedInviteCodes.some((code) => code.toLowerCase() === inviteCode)) {
        return "convite";
      }
    }
  }
  return null;
}

export function isPrivilegedPermissionChange(oldBits: bigint, newBits: bigint, criticalMask: bigint): boolean {
  return (newBits & criticalMask & ~oldBits) !== 0n;
}

/** Contador deslizante: cada guild/autor tem sua janela isolada. */
export class SlidingCounter {
  private readonly hits = new Map<string, number[]>();
  private readonly windowMs: number;
  private readonly maxKeys: number;
  private readonly maxSamples: number;
  private lastCleanup = -Infinity;
  constructor(windowMs: number, maxKeys = 20_000, maxSamples = 128) {
    if (!Number.isFinite(windowMs) || windowMs <= 0 || !Number.isInteger(maxKeys) || maxKeys < 1 || !Number.isInteger(maxSamples) || maxSamples < 1) throw new Error("Limite de contador inválido");
    this.windowMs = windowMs;
    this.maxKeys = maxKeys;
    this.maxSamples = maxSamples;
  }
  record(key: string, time = Date.now()): number {
    if (time - this.lastCleanup >= Math.min(this.windowMs, 30_000)) {
      for (const [itemKey, values] of this.hits) {
        if (values[values.length - 1]! <= time - this.windowMs) this.hits.delete(itemKey);
      }
      this.lastCleanup = time;
    }
    const previous = this.hits.get(key);
    // Sob saturação, não expulsa registros ativos nem inventa uma infração.
    if (!previous && this.hits.size >= this.maxKeys) return 0;
    const recent = (previous ?? []).filter(value => value > time - this.windowMs);
    recent.push(time);
    if (recent.length > this.maxSamples) recent.splice(0, recent.length - this.maxSamples);
    this.hits.set(key, recent);
    return recent.length;
  }
  clear(key: string): void { this.hits.delete(key); }
}

/** Compartilha somente requisições simultâneas, nunca respostas antigas. */
export class SingleFlight<T> {
  private readonly pending = new Map<string, Promise<T>>();
  run(key: string, work: () => Promise<T>): Promise<T> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    const task = Promise.resolve().then(work).finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }
}

export function isProtectedChannel(channelId: string, topic: string | null | undefined, configuredIds: readonly string[]): boolean {
  return configuredIds.includes(channelId) || Boolean(topic?.startsWith("ticket:"));
}

export function shouldQuarantineRoles(rolePermissionBits: bigint, dangerousMask: bigint): boolean {
  return (rolePermissionBits & dangerousMask) !== 0n;
}

export interface JoinRiskInput {
  accountAgeMs: number;
  defaultAvatar: boolean;
  username: string;
  joinsInWindow: number;
  raidThreshold: number;
  isBot: boolean;
  botAllowed: boolean;
}

export interface JoinRiskResult {
  score: number;
  factors: string[];
}

/**
 * Pontuação conservadora: sinaliza risco sem tentar "adivinhar" intenção.
 * O resultado deve ser usado junto com limites configuráveis e logs privados.
 */
export function scoreJoinRisk(input: JoinRiskInput): JoinRiskResult {
  let score = 0;
  const factors: string[] = [];
  const day = 86_400_000;
  if (input.isBot && !input.botAllowed) {
    score += 10;
    factors.push("bot não autorizado");
  }
  if (input.accountAgeMs < day) {
    score += 4;
    factors.push("conta com menos de 24h");
  } else if (input.accountAgeMs < 7 * day) {
    score += 3;
    factors.push("conta com menos de 7 dias");
  } else if (input.accountAgeMs < 30 * day) {
    score += 1;
    factors.push("conta com menos de 30 dias");
  }
  if (input.defaultAvatar) {
    score += 1;
    factors.push("avatar padrão");
  }
  if (/\d{5,}/.test(input.username) || /^[a-z]{2,8}\d{3,}$/i.test(input.username)) {
    score += 1;
    factors.push("nome com padrão automatizado");
  }
  if (input.joinsInWindow >= input.raidThreshold) {
    score += 4;
    factors.push("entrada durante pico de raid");
  } else if (input.joinsInWindow >= Math.max(3, Math.floor(input.raidThreshold / 2))) {
    score += 2;
    factors.push("múltiplas entradas recentes");
  }
  return { score, factors };
}

/** Impede contar novamente uma mesma entrada de auditoria durante a janela de correlação. */
export class AuditEntryDeduper {
  private readonly entries = new Map<string, number>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  constructor(ttlMs = 60_000, maxEntries = 10_000) {
    this.ttlMs = ttlMs;
    this.maxEntries = maxEntries;
  }
  accept(key: string, now = Date.now()): boolean {
    for (const [id, expiresAt] of this.entries) {
      if (expiresAt > now) break;
      this.entries.delete(id);
    }
    if (this.entries.has(key)) return false;
    // Em saturação, falha de forma conservadora: não conta uma ação incerta.
    if (this.entries.size >= this.maxEntries) return false;
    this.entries.set(key, now + this.ttlMs);
    return true;
  }
}

/** Confere o conjunto exato de cargos do evento, sem atribuir mudanças antigas ao executor atual. */
export function auditRoleDeltaMatches(
  changes: readonly { key: string; new?: unknown }[] | null | undefined,
  addedIds: readonly string[],
  removedIds: readonly string[],
): boolean {
  if (!changes || (!addedIds.length && !removedIds.length)) return false;
  const idsFor = (key: string): string[] => changes.filter(c => c.key === key).flatMap(c =>
    Array.isArray(c.new) ? c.new.flatMap(item =>
      item && typeof item === "object" && typeof item.id === "string" ? [item.id] : []) : []);
  const same = (a: readonly string[], b: readonly string[]) =>
    a.length === b.length && new Set(a).size === a.length && a.every(id => b.includes(id));
  return same(idsFor("$add"), addedIds) && same(idsFor("$remove"), removedIds);
}

/** Sinais fracos isolados geram alerta, não restrição automática de membro. */
export function shouldTimeoutJoinRisk(input: JoinRiskInput, threshold: number): boolean {
  return !input.isBot && input.joinsInWindow >= input.raidThreshold &&
    input.accountAgeMs < 7 * 86_400_000 && scoreJoinRisk(input).score >= threshold;
}

export function shouldExtendTimeout(currentUntil: number | null | undefined, durationMs: number, now = Date.now()): boolean {
  return (currentUntil ?? 0) < now + durationMs;
}

/** Exige correspondência exata da alteração de permissões antes de revertê-la. */
export function auditPermissionChangeMatches(changes: readonly { key: string; old?: unknown; new?: unknown }[], before: bigint, after: bigint): boolean {
  return changes.some(change => change.key === "permissions" && String(change.old) === before.toString() && String(change.new) === after.toString());
}

/** Sem identificação explícita do canal na auditoria, não autoriza remoção de webhook. */
export function auditWebhookChannelMatches(changes: readonly { key: string; new?: unknown }[], channelId: string): boolean {
  return changes.some(change => change.key === "channel_id" && change.new === channelId);
}
