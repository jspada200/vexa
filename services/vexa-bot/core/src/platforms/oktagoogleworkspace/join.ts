import { Page } from "playwright";
import { log } from "../../utils";
import { debugStep } from "../../utils/browserDebug";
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
  await page.goto(pinUrl, { waitUntil: "networkidle", timeout: 45000 });
  if (!isOnMeet(page.url())) {
    await handleAccountChooserAndReturn(page, meetUrl, { workspaceEmail: creds.googleUsername });
  }
  if (!isOnMeet(page.url())) {
    log(`[okta_google_workspace] Navigating to Meet: ${meetUrl}`);
    await page.goto(meetUrl, { waitUntil: "networkidle", timeout: 45000 });
  }
  await debugStep(page, { action: "OktaGWS: navigated to Meet", target: "Join now / Ask to join button" });

  botConfig.meetingUrl = meetUrl;

  await joinGoogleMeetingFromMeetPage(page, botName, botConfig);
}
