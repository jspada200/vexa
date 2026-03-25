import { Page } from "playwright";
import { generateSync } from "otplib";
import { log } from "../../utils";

/** Credentials for Google Workspace sign-in that redirects through Okta. */
export type GoogleWorkspaceOktaCredentials = {
  googleUsername: string;
  googlePassword: string;
  /** Optional TOTP secret (base32) for Okta MFA. */
  mfaSecret?: string;
};

async function handleOktaTotpChallenge(page: Page, mfaSecret: string): Promise<void> {
  const PASSCODE_SELECTOR = 'input[name="credentials.passcode"]';
  const SUBMIT_SELECTOR = 'button[type="submit"], input[type="submit"]';

  log("Detecting 2FA challenge...");
  try {
    await page.waitForSelector(PASSCODE_SELECTOR, {
      state: "visible",
      timeout: 2000
    });
  } catch {
    log("No 2FA challenge detected.");
    return;
  }

  log("2FA challenge detected, generating TOTP code...");
  const totpCode = generateSync({ secret: mfaSecret });
  await page.fill(PASSCODE_SELECTOR, totpCode);
  await page.click(SUBMIT_SELECTOR);
  try {
    await page.waitForNavigation({
      waitUntil: "networkidle",
      timeout: 20000
    });
  } catch {
    log("2FA submit navigation wait finished or timed out.");
  }
  log("2FA challenge completed.");
}

/**
 * Signs in at Google, follows redirect to Okta, completes username/password (+ optional TOTP).
 * Does not navigate to Meet.
 */
export async function loginWithGoogleWorkspaceViaOkta(
  page: Page,
  creds: GoogleWorkspaceOktaCredentials
): Promise<void> {
  log("[Okta] Navigating to Google login...");
  await page.goto("https://accounts.google.com/signin", {
    waitUntil: "networkidle"
  });

  await page.fill('input[type="email"]', creds.googleUsername);
  await page.click("#identifierNext");

  await page.waitForSelector('input[type="text"][name="identifier"]', {
    state: "visible",
    timeout: 15000
  });
  await page.fill('input[type="text"][name="identifier"]', creds.googleUsername);
  await page.click('input[type="submit"]');

  await page.waitForSelector('input[type="password"]', {
    state: "visible",
    timeout: 15000
  });
  await page.fill('input[type="password"]', creds.googlePassword);
  await page.click('input[type="submit"]');

  try {
    await page.waitForNavigation({ waitUntil: "networkidle", timeout: 20000 });
  } catch {
    log("[Okta] Navigation timeout after password, checking for 2FA...");
  }

  if (creds.mfaSecret) {
    await handleOktaTotpChallenge(page, creds.mfaSecret);
  }

  log("[Okta] Google Workspace / Okta login flow finished.");
}
