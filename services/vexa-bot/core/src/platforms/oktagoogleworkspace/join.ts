import { Page } from "playwright";
import { log, callJoiningCallback } from "../../utils";
import { debugStep } from "../../utils/browserDebug";
import {
  GOOGLE_PAGE_GOTO_TIMEOUT_MS,
  GOOGLE_PAGE_GOTO_WAIT
} from "../../utils/googleNavigation";
import { BotConfig } from "../../types";
import { loginWithGoogleWorkspaceViaOkta, GoogleWorkspaceOktaCredentials } from "../shared/okta";
import { joinGoogleMeetingFromMeetPage } from "../googlemeet/join";
import {
  accountChooserUrlWithHints,
  handleAccountChooserAndReturn,
  isOnMeet
} from "../googlemeet/accountChooser";

function getCredentials(botConfig: BotConfig): GoogleWorkspaceOktaCredentials {
  const c = botConfig.credentials;
  if (!c?.googleUsername || !c.googlePassword) {
    throw new Error(
      "okta_google_workspace requires botConfig.credentials.googleUsername and googlePassword."
    );
  }
  return {
    googleUsername: c.googleUsername,
    googlePassword: c.googlePassword,
    mfaSecret: c.mfaSecret
  };
}

/** Normalize meeting URL; do not add authuser=0 (breaks Okta/SAML when session is not slot 0). */
function canonicalMeetUrl(meetingUrl: string): string {
  try {
    const u = new URL(meetingUrl);
    u.searchParams.delete("authuser");
    return u.toString();
  } catch {
    return meetingUrl.replace(/[?&]authuser=\d+/gi, "").replace(/\?$/, "");
  }
}

export async function joinOktaGoogleWorkspaceMeeting(
  page: Page,
  meetingUrl: string,
  botName: string,
  botConfig: BotConfig
): Promise<void> {
  const creds = getCredentials(botConfig);

  try {
    await callJoiningCallback(botConfig);
    log("[okta_google_workspace] Joining callback sent (before SSO).");
  } catch (callbackError: unknown) {
    const msg = callbackError instanceof Error ? callbackError.message : String(callbackError);
    log(`[okta_google_workspace] Warning: Failed to send early joining callback: ${msg}`);
  }

  log("[okta_google_workspace] Signing in via Okta...");
  await loginWithGoogleWorkspaceViaOkta(page, creds);

  const meetUrl = canonicalMeetUrl(meetingUrl);
  // Pin the IdP Workspace account to the Meet continue URL before loading Meet prejoin.
  const pinUrl = accountChooserUrlWithHints(
    "https://accounts.google.com/accountchooser",
    meetUrl,
    creds.googleUsername
  );
  log(`[okta_google_workspace] Pinning account (chooser + Email=) then opening Meet...`);
  await page.goto(pinUrl, { waitUntil: GOOGLE_PAGE_GOTO_WAIT, timeout: GOOGLE_PAGE_GOTO_TIMEOUT_MS });
  if (!isOnMeet(page.url())) {
    await handleAccountChooserAndReturn(page, meetUrl, { workspaceEmail: creds.googleUsername });
  }
  if (!isOnMeet(page.url())) {
    log(`[okta_google_workspace] Navigating to Meet: ${meetUrl}`);
    await page.goto(meetUrl, { waitUntil: GOOGLE_PAGE_GOTO_WAIT, timeout: GOOGLE_PAGE_GOTO_TIMEOUT_MS });
  }
  await debugStep(page, { action: "OktaGWS: navigated to Meet", target: "Join now / Ask to join button" });

  botConfig.meetingUrl = meetUrl;

  // Joining callback already sent before SSO; skip duplicate in Meet prejoin.
  await joinGoogleMeetingFromMeetPage(page, botName, botConfig, { skipJoiningCallback: true });
}

// SECURITY-REVIEW: Phase 2 — Playwright storageState session reuse would skip repeat SSO
// but needs encrypted per-tenant storage, TTL, and isolation before enabling in production.

