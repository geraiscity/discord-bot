import {
  ChannelType,
  Client,
  EmbedBuilder,
  type Guild,
} from "discord.js";
import { getRecentRobloxEvents, getRobloxBridgeStats, robloxBridgeConfigured } from "./roblox-bridge.js";
import { parseTicketTopic } from "./ticket-meta.js";

import { adminNavigation, securityNavigation, securityLabels, type AdminSection, type SecuritySection } from "./admin-menu.js";
import { runtimeSample } from "./runtime-monitor.js";
import { cachedPersistenceMode, persistenceQueueStats, databaseConnectionStats } from "./persistence.js";
export type { AdminSection } from "./admin-menu.js";

export type SecurityPanelState = {
  enabled: boolean;
  mode: "alerta" | "proteger";
  safeMode: boolean;
  automationApproved: boolean;
  maintenance: boolean;
  backupFailure: boolean;
  antiCopy: boolean;
  autoSnapshots: boolean;
  autoRestore: boolean;
  strictTicketAcl: boolean;
  lastBackupAt: number | null;
  logChannelId: string | null;
  incidentCount: number;
  allowedBotCount: number;
  trustedAdminCount: number;
};

function ticketCounts(guild: Guild): { open: number; claimed: number; purchases: number } {
  let open = 0;
  let claimed = 0;
  let purchases = 0;
  for (const channel of guild.channels.cache.values()) {
    if (channel.type !== ChannelType.GuildText) continue;
    const meta = parseTicketTopic(channel.topic);
    if (!meta) continue;
    open += 1;
    if (meta.claimedBy) claimed += 1;
    if (meta.type === "compras") purchases += 1;
  }
  return { open, claimed, purchases };
}

export function buildAdminSecurityConfigPanel(guild: Guild, state: SecurityPanelState, section: SecuritySection = "protection") {
  const embed = new EmbedBuilder()
    .setColor(0x2b2d31)
    .setTitle(securityLabels[section])
    .setFooter({ text: guild.name + " • Segurança" });
  if (section === "protection") embed.setDescription(state.mode === "proteger"
    ? "Monitoramento contínuo e intervenções automáticas habilitados."
    : state.maintenance ? "Monitoramento ativo. Intervenções em manutenção pelo host."
    : state.automationApproved ? "Monitoramento ativo. Intervenções aguardam permissões e canal privado."
    : "Monitoramento contínuo. Conclua a configuração após revisar bots autorizados e equipe confiável.");
  if (section === "protection") embed.addFields({name:"Anti-nuke e anti-raid",value:state.enabled ? state.mode==="proteger"?"Monitoramento + intervenções condicionais":"Monitoramento / alertas":"Configuração pendente"},{name:"Anti-cópia",value:state.antiCopy?"Configurado":"Não configurado",inline:true},{name:"ACL de tickets",value:state.strictTicketAcl?"Regras estritas configuradas":"Regras estritas não configuradas",inline:true});
  if (section === "incidents") embed.addFields(
    { name: "Incidentes", value: String(state.incidentCount), inline: true },
    { name: "Canal", value: state.logChannelId ? `<#${state.logChannelId}>` : "Não configurado", inline: true });
  if (section === "backup") embed.addFields({name:"Agendamento",value:state.autoSnapshots?"Automático configurado":"Manual",inline:true},{name:"Restauração automática",value:state.autoRestore?"Configurada; sujeita a proteção ativa":"Não configurada",inline:true},{name:"Último backup identificado",value:state.lastBackupAt ? `<t:${Math.floor(state.lastBackupAt/1000)}:R>` : "Ainda não consultado"},{name:"Diagnóstico",value:state.backupFailure?"Falha detectada no backup automático":"Nenhuma falha automática observada nesta sessão"});
  if (section === "authorizations") embed.addFields(
    { name: "Bots permitidos", value: String(state.allowedBotCount), inline: true },
    { name: "Equipe confiável", value: String(state.trustedAdminCount), inline: true });
  if (section === "permissions") embed.setDescription("Analise as categorias ou escolha uma categoria pública para restringir a Cidadão. Prévia, confirmação e backup obrigatórios. Canais privados e não sincronizados são preservados.");
  if (section === "verification") embed.setDescription("Configure o canal e o cargo da verificação automática.");
  return { embeds: [embed], components: securityNavigation(section, !state.automationApproved && !state.maintenance) };
}

export async function buildAdminPanel(
  client: Client,
  guild: Guild,
  section: AdminSection = "home",
  securityState?: SecurityPanelState,
  resources?: Record<string, {active:number;limit:number;refused:number}>,
) {
  if (section === "performance") {
    const sample = runtimeSample(), db = databaseConnectionStats(), queue = persistenceQueueStats();
    const percent = (value: number | null) => value === null ? "Aguardando amostra" : value.toFixed(1) + "%";
    const workload = Object.entries(resources ?? {}).map(([name,value]) => `${name}: ${value.active}/${value.limit} • ${value.refused} recusas`).join("\n");
    const embed = new EmbedBuilder().setColor(0x2b2d31).setTitle("Desempenho do bot")
      .setDescription("Métricas do processo Node.js, não do servidor inteiro. Amostragem a cada 15 segundos.")
      .addFields(
        {name:"RAM (RSS)",value:sample ? `${sample.rssMiB} MiB` : "Aguardando amostra",inline:true},
        {name:"Heap JavaScript",value:sample ? `${sample.heapUsedMiB} / ${sample.heapTotalMiB} MiB` : "—",inline:true},
        {name:"Memória externa",value:sample ? `${sample.externalMiB} MiB` : "—",inline:true},
        {name:"CPU do processo",value:percent(sample?.cpuPercent??null),inline:true},
        {name:"Event loop ocupado",value:percent(sample?.eventLoopPercent??null),inline:true},
        {name:"Latência Discord",value:client.isReady() && client.ws.ping>=0 ? `${client.ws.ping} ms` : "Indisponível",inline:true},
        {name:"Uptime",value:sample ? `${Math.floor(sample.uptimeSeconds/3600)}h ${Math.floor(sample.uptimeSeconds%3600/60)}min` : "—",inline:true},
        {name:"PostgreSQL",value:`${db.total}/5 conexões • ${db.idle} ociosas • ${db.waiting} esperando\nDiretas: ${db.direct.active}/${db.direct.limit} • ${db.direct.refused} recusas`,inline:false},
        {name:"Fila persistente",value:`${queue.pending??"Não carregada"} pendentes • ${queue.rejectedWrites} recusas`,inline:false},
        {name:"Operações simultâneas",value:workload.slice(0,1024)||"Indisponível",inline:false})
      .setFooter({text:"Recusas acumuladas desde a inicialização • CPU pode superar 100% em múltiplos núcleos"});
    if(sample) embed.setTimestamp(sample.sampledAt);
    return {embeds:[embed],components:adminNavigation(section)};
  }
  const bridge = getRobloxBridgeStats();
  const tickets = ticketCounts(guild);
  const queue = persistenceQueueStats();
  const persistence = cachedPersistenceMode() === "postgresql" ? "PostgreSQL" : process.env.DATABASE_URL?.trim() ? "Banco indisponível — fila local" : "Arquivo local";

  if (section === "roblox") {
    const embed = new EmbedBuilder()
      .setColor(0x3498db)
      .setTitle("🎮 Roblox Bridge")
      .setDescription("Visão operacional da comunicação Roblox → Bot.")
      .addFields(
        { name: "Bridge", value: robloxBridgeConfigured() ? "🟢 Configurado" : "🔴 Sem ROBLOX_BRIDGE_SECRET", inline: true },
        { name: "Eventos recebidos", value: String(bridge.received), inline: true },
        { name: "Rejeitados", value: String(bridge.rejected), inline: true },
        { name: "Mortes registradas", value: String(bridge.deaths), inline: true },
        { name: "Alertas econômicos", value: String(bridge.economyAlerts), inline: true },
        { name: "Alertas de segurança", value: String(bridge.securityAlerts), inline: true },
        { name: "Último evento", value: bridge.lastEventAt ? `<t:${Math.floor(bridge.lastEventAt / 1000)}:R>` : "Nenhum desde que o bot ligou", inline: false },
      )
      .setFooter({ text: "Os detalhes completos ficam no banco; o Discord recebe os eventos relevantes." })
      .setTimestamp();
    return { embeds: [embed], components: adminNavigation(section) };
  }

  if (section === "logs") {
    const recent = getRecentRobloxEvents(10);
    const lines = recent.length
      ? recent.map((event) => {
          const player = event.player?.username || event.player?.displayName || event.player?.userId || "sistema";
          return `\`${event.id}\` • **${event.category.toUpperCase()}** • ${event.event} • ${player} • ${event.severity}`;
        }).join("\n")
      : "Nenhum evento Roblox recebido desde que o bot ligou.";
    const embed = new EmbedBuilder()
      .setColor(0x5865f2)
      .setTitle("📋 Eventos recentes")
      .setDescription(lines.slice(0, 3900))
      .addFields(
        { name: "Logs gerais", value: process.env.GERAIS_LOG_CHANNEL_ID ? `<#${process.env.GERAIS_LOG_CHANNEL_ID}>` : "Não configurado", inline: true },
        { name: "Segurança", value: securityState?.logChannelId ? `<#${securityState.logChannelId}>` : "Não configurado", inline: true },
        { name: "Históricos", value: process.env.TRANSCRIPT_CHANNEL_ID ? `<#${process.env.TRANSCRIPT_CHANNEL_ID}>` : process.env.TICKET_LOG_CHANNEL_ID ? `<#${process.env.TICKET_LOG_CHANNEL_ID}>` : "Não configurado", inline: true },
      )
      .setTimestamp();
    return { embeds: [embed], components: adminNavigation(section) };
  }

  if (section === "tickets") {
    const embed = new EmbedBuilder()
      .setColor(0xfee75c)
      .setTitle("🎫 Tickets")
      .addFields(
        { name: "Abertos", value: String(tickets.open), inline: true },
        { name: "Assumidos", value: String(tickets.claimed), inline: true },
        { name: "Compras", value: String(tickets.purchases), inline: true },
        { name: "Históricos", value: process.env.TRANSCRIPT_CHANNEL_ID ? `<#${process.env.TRANSCRIPT_CHANNEL_ID}>` : process.env.TICKET_LOG_CHANNEL_ID ? `<#${process.env.TICKET_LOG_CHANNEL_ID}>` : "Canal não configurado", inline: false },
      )
      .setDescription("Use `/painel ticket` para publicar o painel visual. A categoria **Compras** já faz parte da central.")
      .setTimestamp();
    return { embeds: [embed], components: adminNavigation(section) };
  }

  if (section === "security") {
    const state = securityState;
    const automatic = state?.enabled && state.mode === "proteger";
    const embed = new EmbedBuilder()
      .setColor(automatic ? 0x57f287 : 0xfee75c)
      .setTitle("Central de Segurança")
      .addFields(
        { name: "Monitoramento", value: state?.enabled ? "Ativo continuamente" : "Configuração pendente", inline: true },
        { name: "Intervenções", value: automatic ? "Automáticas" : "Somente alertas", inline: true },
        { name: "Canal de segurança", value: state?.logChannelId ? `<#${state.logChannelId}>` : "Não configurado", inline: false },
      )
      .setFooter({ text: guild.name + " • Shield" });
    return { embeds: [embed], components: securityNavigation() };
  }

  const embed = new EmbedBuilder()
    .setColor(0xFFD700)
    .setTitle("Central Administrativa")
    .setDescription("Central privada. Selecione uma categoria abaixo.")
    .addFields(
      { name: "Bot", value: client.isReady() ? `🟢 Online • ${client.ws.ping}ms` : "🔴 Desconectado", inline: true },
      { name: "Segurança", value: securityState?.enabled ? securityState.mode === "proteger" ? "Monitoramento + intervenções" : "Monitoramento / somente alertas" : "Configuração pendente", inline: true },
      { name: "Persistência", value: persistence + (queue.rejectedWrites ? ` • ${queue.rejectedWrites} recusas` : ""), inline: true },

      { name: "Tickets abertos", value: String(tickets.open), inline: true },

    )
    .setFooter({ text: "Administração integrada" })
    .setTimestamp();
  return { embeds: [embed], components: adminNavigation("home") };
}
