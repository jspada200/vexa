import { Page } from "playwright";
import { log } from "../../utils";
import { BotConfig } from "../../types";
import { loginWithGoogleWorkspaceViaOkta, GoogleWorkspaceOktaCredentials } from "../shared/okta";
import { joinGoogleMeetingFromMeetPage } from "../googlemeet/join";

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

export async function joinOktaGoogleWorkspaceMeeting(
  page: Page,
  meetingUrl: string,
  botName: string,
  botConfig: BotConfig
): Promise<void> {
  const creds = getCredentials(botConfig);
  log("[okta_google_workspace] Signing in via Okta...");
  await loginWithGoogleWorkspaceViaOkta(page, creds);

  await page.goto(meetingUrl, { waitUntil: "networkidle" });
  await joinGoogleMeetingFromMeetPage(page, botName, botConfig);
}
