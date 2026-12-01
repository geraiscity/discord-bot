export type ConfigIssue = { level: "error" | "warning"; key: string; message: string };
type Environment = Readonly<Record<string, string | undefined>>;
const SNOWFLAKE = /^\d{15,22}$/;
const LOG_KEYS = [
  "GERAIS_LOG_CHANNEL_ID", "TICKET_LOG_CHANNEL_ID", "SECURITY_ALERT_CHANNEL_ID", "SECURITY_LOG_CHANNEL_ID",
  "TICKET_LOG_BUGS_CHANNEL_ID", "TICKET_LOG_SUPPORT_CHANNEL_ID", "TICKET_LOG_REPORTS_CHANNEL_ID",
  "TICKET_LOG_PURCHASES_CHANNEL_ID", "TICKET_LOG_PARTNERSHIPS_CHANNEL_ID",
  "AUDIT_CHANNELS_CHANNEL_ID", "AUDIT_ROLES_CHANNEL_ID", "AUDIT_MODERATION_CHANNEL_ID", "AUDIT_MEMBERS_CHANNEL_ID",
  "AUDIT_SYSTEM_CHANNEL_ID", "AUDIT_SECURITY_CHANNEL_ID", "AUDIT_RATINGS_CHANNEL_ID",
] as const;
export function checkConfiguration(env: Environment): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  const get = (key: string) => env[key]?.trim() || "";
  const add = (level: ConfigIssue["level"], key: string, message: string) => issues.push({ level, key, message });
  if (!get("DISCORD_TOKEN")) add("error", "DISCORD_TOKEN", "Token não configurado.");
  for (const key of ["DISCORD_GUILD_ID", "SECURITY_GUILD_ID", "SECURITY_OWNER_ID", "TICKET_CATEGORY_ID", ...LOG_KEYS]) {
    if (get(key) && !SNOWFLAKE.test(get(key))) add("error", key, "ID Discord inválido.");
  }
  for (const key of ["MODERATION_ROLE_IDS", "MODERATION_ROLE_ID", "SECURITY_ALLOWED_BOT_IDS", "SECURITY_TRUSTED_ADMIN_IDS", "CITIZEN_ROLE_IDS"]) {
    if (get(key) && get(key).split(",").some(id => !SNOWFLAKE.test(id.trim()))) add("error", key, "Lista contém ID inválido.");
  }
  if (get("DISCORD_GUILD_ID") && get("SECURITY_GUILD_ID") && get("DISCORD_GUILD_ID") !== get("SECURITY_GUILD_ID")) {
    add("error", "SECURITY_GUILD_ID", "Servidor do Shield diverge do servidor autorizado.");
  }
  if (!get("DISCORD_GUILD_ID") && !get("SECURITY_GUILD_ID")) add("warning", "DISCORD_GUILD_ID", "Sem servidor explícito; somente um servidor conectado é permitido.");
  if (!get("SECURITY_OWNER_ID")) add("warning", "SECURITY_OWNER_ID", "Proteção ativa e comandos exclusivos dependem do proprietário configurado.");
  if (!get("TICKET_CATEGORY_ID") && !get("TICKET_CATEGORY_NAME")) add("warning", "TICKET_CATEGORY_ID", "Categoria de tickets não configurada.");
  if (!get("MODERATION_ROLE_IDS") && !get("MODERATION_ROLE_ID") && !get("MODERATION_ROLE_NAMES")) add("warning", "MODERATION_ROLE_IDS", "Nenhuma equipe de tickets definida explicitamente.");
  if (!get("GERAIS_LOG_CHANNEL_ID") && !get("TICKET_LOG_CHANNEL_ID")) add("warning", "GERAIS_LOG_CHANNEL_ID", "Canal geral de logs não configurado.");
  if (!get("SECURITY_ALERT_CHANNEL_ID") && !get("SECURITY_LOG_CHANNEL_ID")) add("warning", "SECURITY_ALERT_CHANNEL_ID", "Canal de segurança não definido no ambiente; pode existir configuração persistida.");
  if (!get("DATABASE_URL")) add("warning", "DATABASE_URL", "Fila local limitada; recuperação PostgreSQL indisponível.");
  return issues;
}
