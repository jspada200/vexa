import { BotConfig } from "../types";
import { normalizeGoogleWorkspaceMfaSecret } from "./totp";

/**
 * Fills bot credentials from process env (set via K8s Secret / Docker) so secrets
 * are not embedded in BOT_CONFIG JSON.
 */
export function mergeGoogleWorkspaceCredentialsFromEnv(botConfig: BotConfig): void {
  if (botConfig.platform !== "okta_google_workspace") return;
  const u = process.env.GOOGLE_WORKSPACE_USERNAME?.trim();
  const p = process.env.GOOGLE_WORKSPACE_PASSWORD?.trim();
  const m = process.env.GOOGLE_WORKSPACE_MFA_SECRET?.trim();
  if (u && p) {
    botConfig.credentials = {
      ...botConfig.credentials,
      googleUsername: u,
      googlePassword: p,
      ...(m ? { mfaSecret: normalizeGoogleWorkspaceMfaSecret(m) } : {})
    };
  }
}
