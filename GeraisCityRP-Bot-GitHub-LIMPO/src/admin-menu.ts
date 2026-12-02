import { ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder } from "discord.js";

export const ADMIN_SECTIONS = ["home", "security", "tickets", "logs", "roblox", "performance"] as const;
export type AdminSection = typeof ADMIN_SECTIONS[number];
export const SECURITY_SECTIONS = ["protection", "incidents", "backup", "authorizations", "verification", "permissions"] as const;
export type SecuritySection = typeof SECURITY_SECTIONS[number];

const adminLabels: Record<AdminSection,string> = {home:"Início",security:"Segurança",tickets:"Tickets",logs:"Logs",roblox:"Roblox",performance:"Desempenho"};
export const securityLabels: Record<SecuritySection,string> = {protection:"Proteção",incidents:"Incidentes e logs",backup:"Backup e recuperação",authorizations:"Autorizações",verification:"Verificação de membros",permissions:"Gerenciamento de permissões"};
const actionLabels: Record<string,string> = {
  permission_scan:"Analisar categorias",permission_preview:"Prévia de restrição por categoria",permission_restore:"Prévia de recuperação",
  status:"Diagnóstico completo",deployment_check:"Validar canais e permissões",protection_setup:"Concluir configuração da proteção",release:"Liberar bloqueio de raid",
  incidents:"Incidentes recentes",incident_detail:"Consultar incidente",log_channel:"Configurar canal de logs",test:"Testar alerta",
  snapshot_create:"Criar backup",snapshot_preview:"Consultar backup",snapshot_restore:"Restaurar backup",
  bot_add:"Permitir bot",bot_remove:"Remover bot permitido",bot_list:"Listar bots permitidos",bot_add_id:"Autorizar bot externo por ID",bot_remove_id:"Remover bot externo por ID",
  team_add:"Adicionar equipe confiável",team_remove:"Remover equipe confiável",team_list:"Listar equipe confiável",
  verification_publish:"Configurar verificação",verification_status:"Status da verificação",verification_disable:"Desativar verificação",
};
export const SECURITY_ACTIONS: Record<SecuritySection,readonly string[]> = {
  protection:["status","deployment_check","protection_setup","release"],
  incidents:["incidents","incident_detail","log_channel","test"],
  backup:["snapshot_create","snapshot_preview","snapshot_restore"],
  authorizations:["bot_list","bot_add","bot_remove","bot_add_id","bot_remove_id","team_list","team_add","team_remove"],
  verification:["verification_publish","verification_status","verification_disable"],
  permissions:["permission_scan","permission_preview","permission_restore"],
};
export function isAdminSection(value: string): value is AdminSection { return (ADMIN_SECTIONS as readonly string[]).includes(value); }
export function isSecuritySection(value: string): value is SecuritySection { return (SECURITY_SECTIONS as readonly string[]).includes(value); }
export function securityActionAllowed(section: SecuritySection, action: string): boolean { return SECURITY_ACTIONS[section].includes(action); }
export function adminNavigation(active: AdminSection) {
  return [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
      .setCustomId("admin_panel:navigate").setPlaceholder("Navegar para…")
      .addOptions(ADMIN_SECTIONS.map(value=>({label:adminLabels[value],value,default:value===active})))),
    panelControls(`admin_panel:${active}:refresh`,active==="home"?undefined:"admin_panel:home"),
  ];
}
function panelControls(refresh: string, back?: string) {
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(new ButtonBuilder().setCustomId(refresh).setLabel("Atualizar").setStyle(ButtonStyle.Secondary));
  if (back) row.addComponents(new ButtonBuilder().setCustomId(back).setLabel("Voltar").setStyle(ButtonStyle.Secondary));
  return row.addComponents(new ButtonBuilder().setCustomId("admin_panel:close").setLabel("Fechar").setStyle(ButtonStyle.Secondary));
}
export function securityNavigation(section?: SecuritySection, showSetup = true) {
  if (!section) return [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
      .setCustomId("admin_security:section").setPlaceholder("Selecione uma categoria")
      .addOptions(SECURITY_SECTIONS.map(value=>({label:securityLabels[value],value})))),
    panelControls("admin_panel:security:refresh","admin_panel:home"),
  ];
  const actions = SECURITY_ACTIONS[section].filter(action=>action!=="protection_setup" || showSetup);
  return [
    new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(new StringSelectMenuBuilder()
      .setCustomId(`admin_security_action:${section}`).setPlaceholder("Selecione uma ação")
      .addOptions(actions.map(value=>({label:actionLabels[value],value})))),
    panelControls(`admin_security:page_${section}`,"admin_security:back"),
  ];
}
