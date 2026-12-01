export interface TicketMeta {
  ownerId: string;
  type: string;
  addedUserIds: string[];
  claimedBy?: string;
}

const SNOWFLAKE = /^\d{15,22}$/;
export const MAX_TICKET_GUESTS = 20;
const TICKET_TYPES = new Set(["bugs", "suporte", "denuncias", "compras", "parcerias"]);

export function parseTicketTopic(topic: string | null | undefined): TicketMeta | null {
  if (!topic?.startsWith("ticket:")) return null;
  const [base, ...parts] = topic.split("|");
  const match = base.match(/^ticket:(\d{15,22}):([a-z0-9_-]{2,32})$/i);
  if (!match || !TICKET_TYPES.has(match[2])) return null;
  const added = new Set<string>();
  let claimedBy: string | undefined;
  for (const part of parts) {
    const [key, raw = ""] = part.split("=", 2);
    if (key === "added") {
      for (const id of raw.split(",")) if (SNOWFLAKE.test(id)) added.add(id);
    }
    if (key === "claimed" && SNOWFLAKE.test(raw)) claimedBy = raw;
  }
  added.delete(match[1]);
  if (added.size > MAX_TICKET_GUESTS) return null;
  return { ownerId: match[1], type: match[2], addedUserIds: [...added], claimedBy };
}

export function buildTicketTopic(meta: TicketMeta): string {
  if (!SNOWFLAKE.test(meta.ownerId) || !TICKET_TYPES.has(meta.type)) throw new Error("Metadados de ticket inválidos.");
  const parts = [`ticket:${meta.ownerId}:${meta.type}`];
  const added = [...new Set(meta.addedUserIds.filter((id) => SNOWFLAKE.test(id) && id !== meta.ownerId))];
  if (added.length > MAX_TICKET_GUESTS) throw new Error("Limite de convidados excedido.");
  if (added.length) parts.push(`added=${added.join(",")}`);
  if (meta.claimedBy && SNOWFLAKE.test(meta.claimedBy)) parts.push(`claimed=${meta.claimedBy}`);
  return parts.join("|");
}

export function isTicketTopic(topic: string | null | undefined): boolean {
  return Boolean(parseTicketTopic(topic));
}
