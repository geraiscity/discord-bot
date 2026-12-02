/** Monitoramento contínuo; aprovação de intervenções nunca inferida de uma configuração antiga em alerta. */
export function initialAutomationApproval(stored: { enabled?: boolean; mode?: string; safeMode?: boolean } | null | undefined): boolean {
  return stored?.enabled === true && stored.mode === "proteger" && stored.safeMode === false;
}
export function automaticInterventionsAllowed(approved: boolean, maintenance: boolean, ready: boolean): boolean {
  return approved && !maintenance && ready;
}
export const LOCKED_SHIELD_ACTIONS = ["toggle", "mode", "safe"] as const;
