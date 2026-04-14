import { Frame, Locator, Page } from "playwright";
import { log } from "../../utils";
import { debugStep } from "../../utils/browserDebug";
import {
  base32ToBuffer,
  generateTotpRfc6238,
  normalizeGoogleWorkspaceMfaSecret
} from "../../utils/totp";

/** Credentials for Google Workspace sign-in that redirects through Okta. */
export type GoogleWorkspaceOktaCredentials = {
  googleUsername: string;
  googlePassword: string;
  /** Optional TOTP secret (base32) for Okta MFA. */
  mfaSecret?: string;
};

/** Google + Okta username/email fields (Okta often uses name=identifier or #okta-signin-username). */
const IDENTIFIER_SEL =
  'input[name="identifier"]:not([disabled]), input#okta-signin-username:not([disabled]), input[name="username"]:not([disabled])';
const PASSWORD_SEL = 'input[type="password"]:not([disabled])';

const MAX_IDENTIFIER_STEPS = 5;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function clickFirstSubmitInFrame(frame: Frame): Promise<void> {
  const submit = frame.locator('input[type="submit"], button[type="submit"]').first();
  await submit.click();
}

/**
 * Okta OTP / Verify: prefer an explicit "Verify" control in the same frame as the passcode field.
 */
async function clickOktaVerifyOrSubmitInFrame(frame: Frame): Promise<void> {
  // Accessible name is often "Verify" (Okta SIW); allow surrounding whitespace
  const byRoleVerify = frame.getByRole("button", { name: /^\s*verify\s*$/i });
  if (await byRoleVerify.isVisible().catch(() => false)) {
    await byRoleVerify.click();
    log("[Okta MFA] Clicked Verify (button role, exact name).");
    return;
  }

  const byRoleContains = frame.getByRole("button", { name: /verify/i });
  if (await byRoleContains.first().isVisible().catch(() => false)) {
    await byRoleContains.first().click();
    log("[Okta MFA] Clicked Verify (button role, contains).");
    return;
  }

  const inputVerifyValue = frame.locator(
    'input[type="submit"][value="Verify"], input[type="submit"][value="verify"], input[type="button"][value="Verify"]'
  );
  if (await inputVerifyValue.first().isVisible().catch(() => false)) {
    await inputVerifyValue.first().click();
    log("[Okta MFA] Clicked Verify (input value).");
    return;
  }

  const oktaDataSe = frame.locator('[data-se="button"]').filter({ hasText: /verify/i });
  if (await oktaDataSe.first().isVisible().catch(() => false)) {
    await oktaDataSe.first().click();
    log("[Okta MFA] Clicked Verify (data-se button).");
    return;
  }

  const nextBtn = frame.getByRole("button", { name: /^next$/i });
  if (await nextBtn.isVisible().catch(() => false)) {
    await nextBtn.click();
    log("[Okta MFA] Clicked Next.");
    return;
  }

  await clickFirstSubmitInFrame(frame);
  log("[Okta MFA] Clicked first submit in frame (fallback).");
}

async function findVisibleInAnyFrame(
  page: Page,
  selector: string,
  timeoutMs: number
): Promise<{ frame: Frame; locator: Locator }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      const loc = frame.locator(selector).first();
      if (await loc.isVisible().catch(() => false)) {
        return { frame, locator: loc };
      }
    }
    await sleep(250);
  }
  throw new Error(
    `Timeout (${timeoutMs}ms) waiting for visible ${selector} in any frame; url=${page.url()}`
  );
}

/** Prefer identifier when it appears before password (same frame or another). */
async function raceIdentifierOrPassword(
  page: Page,
  timeoutMs: number
): Promise<{ kind: "identifier" | "password"; frame: Frame; locator: Locator }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      const idLoc = frame.locator(IDENTIFIER_SEL).first();
      if (await idLoc.isVisible().catch(() => false)) {
        return { kind: "identifier", frame, locator: idLoc };
      }
    }
    for (const frame of page.frames()) {
      const pwdLoc = frame.locator(PASSWORD_SEL).first();
      if (await pwdLoc.isVisible().catch(() => false)) {
        return { kind: "password", frame, locator: pwdLoc };
      }
    }
    await sleep(250);
  }
  throw new Error(
    `Timeout (${timeoutMs}ms) waiting for identifier or password in any frame; url=${page.url()}`
  );
}

/** Okta SIW: passcode is type="text" inside data-se wrapper (not type=password). */
const OKTA_PASSCODE_LOCATORS: ReadonlyArray<(f: Frame) => Locator> = [
  (f) => f.locator('[data-se="o-form-input-credentials.passcode"] input[name="credentials.passcode"]'),
  (f) =>
    f.locator('span.o-form-input-name-credentials.passcode input[name="credentials.passcode"]'),
  (f) => f.locator('input[name="credentials.passcode"][type="text"]'),
  (f) => f.locator('input[name="credentials.passcode"]')
];

const MFA_FALLBACK_SEL =
  'input[name="credentials.totp"]:not([disabled]), input[autocomplete="one-time-code"]:not([disabled])';

const MAX_MFA_ROUNDS = 3;

async function findVisiblePasscodeLocatorInFrame(frame: Frame): Promise<Locator | null> {
  for (const factory of OKTA_PASSCODE_LOCATORS) {
    const base = factory(frame);
    const count = await base.count().catch(() => 0);
    for (let i = 0; i < count; i++) {
      const nth = base.nth(i);
      if (await nth.isVisible().catch(() => false)) {
        return nth;
      }
    }
  }
  const fallback = frame.locator(MFA_FALLBACK_SEL);
  const fc = await fallback.count().catch(() => 0);
  for (let i = 0; i < fc; i++) {
    const nth = fallback.nth(i);
    if (await nth.isVisible().catch(() => false)) {
      return nth;
    }
  }
  return null;
}

async function findVisibleMfaPasscodeInAnyFrame(
  page: Page,
  timeoutMs: number
): Promise<{ frame: Frame; locator: Locator }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      const loc = await findVisiblePasscodeLocatorInFrame(frame);
      if (loc) {
        return { frame, locator: loc };
      }
    }
    await sleep(250);
  }
  throw new Error(
    `Timeout (${timeoutMs}ms) waiting for visible Okta MFA passcode input; url=${page.url()}`
  );
}

async function fillOktaTotpCode(passLoc: Locator, totpCode: string, page: Page): Promise<void> {
  await passLoc.scrollIntoViewIfNeeded().catch(() => {});
  await passLoc.waitFor({ state: "visible", timeout: 20000 });

  const tryLog = (step: string, err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    log(`[Okta MFA] ${step} failed: ${msg}`);
  };

  // Strategy 1: normal click + fill (force)
  try {
    log("[Okta MFA] Entry strategy 1: click + fill (force)");
    await passLoc.click({ timeout: 15000 });
    await passLoc.fill("", { force: true });
    await passLoc.fill(totpCode, { force: true, timeout: 20000 });
    return;
  } catch (e) {
    tryLog("strategy 1", e);
  }

  // Strategy 2: force click (overlay / interceptors)
  try {
    log("[Okta MFA] Entry strategy 2: force click + fill");
    await passLoc.click({ timeout: 10000, force: true });
    await passLoc.fill(totpCode, { force: true, timeout: 20000 });
    return;
  } catch (e) {
    tryLog("strategy 2", e);
  }

  // Strategy 3: focus + keyboard (bypasses some hit-target issues)
  try {
    log("[Okta MFA] Entry strategy 3: focus + keyboard.type");
    await passLoc.focus({ timeout: 10000 });
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.type(totpCode, { delay: 35 });
    return;
  } catch (e) {
    tryLog("strategy 3", e);
  }

  // Strategy 4: DOM assign + input events (SIW sometimes needs synthetic events)
  try {
    log("[Okta MFA] Entry strategy 4: evaluate value + input/change events");
    await passLoc.evaluate((el: unknown, code: string) => {
      const input = el as HTMLInputElement;
      input.focus();
      input.value = code;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }, totpCode);
    return;
  } catch (e) {
    tryLog("strategy 4", e);
  }

  // Strategy 5: pressSequentially after force click
  try {
    log("[Okta MFA] Entry strategy 5: force click + pressSequentially");
    await passLoc.click({ force: true, timeout: 5000 });
    await passLoc.pressSequentially(totpCode, { delay: 40, timeout: 25000 });
    return;
  } catch (e) {
    tryLog("strategy 5", e);
  }

  throw new Error(
    "[Okta MFA] All TOTP entry strategies failed (see preceding [Okta MFA] strategy lines)"
  );
}

async function handleOktaTotpChallenge(page: Page, mfaSecret: string): Promise<void> {
  for (let round = 0; round < MAX_MFA_ROUNDS; round++) {
    log(`[Okta MFA] Waiting for OTP/passcode field (any frame), round ${round + 1}/${MAX_MFA_ROUNDS}...`);
    let passFrame: Frame;
    let passLoc: Locator;
    try {
      const found = await findVisibleMfaPasscodeInAnyFrame(
        page,
        round === 0 ? 30000 : 12000
      );
      passFrame = found.frame;
      passLoc = found.locator;
    } catch {
      if (round === 0) {
        log("[Okta MFA] No OTP field appeared (skipping MFA).");
      }
      break;
    }

    await debugStep(page, { action: "Okta MFA: OTP field visible", target: "credentials.passcode input" });
    log("[Okta MFA] OTP field visible; generating TOTP...");
    const normalizedSecret = normalizeGoogleWorkspaceMfaSecret(mfaSecret);
    let keyBytes: Buffer;
    try {
      keyBytes = base32ToBuffer(normalizedSecret);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log(`[Okta MFA] MFA secret decode failed (expect Base32 or otpauth:// URI): ${msg}`);
      throw e;
    }
    if (keyBytes.length < 16) {
      log(
        `[Okta MFA] Decoded MFA key is ${keyBytes.length} bytes (<128 bits); using RFC 6238 anyway — if verification fails, paste the full Base32 secret from Okta (often 26–32 chars).`
      );
    }
    const totpCode = generateTotpRfc6238(keyBytes);

    const mainPage = passFrame.page();
    await fillOktaTotpCode(passLoc, totpCode, mainPage);
    log("[Okta MFA] TOTP entered.");

    log("[Okta MFA] Submitting (Verify / Next / submit)...");
    try {
      await clickOktaVerifyOrSubmitInFrame(passFrame);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      log(`[Okta MFA] Verify click failed: ${msg}`);
      throw e;
    }

    try {
      await page.waitForNavigation({ waitUntil: "load", timeout: 25000 });
    } catch {
      log("[Okta MFA] Navigation after verify finished or timed out.");
    }
    await page.waitForLoadState("load").catch(() => {});
    await sleep(500);
  }

  await debugStep(page, { action: "Okta MFA: handling finished" });
  log("[Okta MFA] MFA handling finished.");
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
  await debugStep(page, { action: "Okta: Google sign-in page loaded", target: 'input[type="email"]' });

  await page.fill('input[type="email"]', creds.googleUsername);
  await page.click("#identifierNext");
  await debugStep(page, { action: "Okta: submitted Google email", target: "identifier or password field" });

  // Google may show an extra identifier; Okta then often shows its own email/username before password.
  // Repeat identifier submit until a password field appears (bounded).
  let pwdFrame: Frame | null = null;
  let pwdLoc: Locator | null = null;

  for (let step = 0; step < MAX_IDENTIFIER_STEPS; step++) {
    log(`[Okta] Waiting for identifier or password step (any frame), round ${step + 1}/${MAX_IDENTIFIER_STEPS}...`);
    const next = await raceIdentifierOrPassword(page, 30000);

    if (next.kind === "password") {
      log("[Okta] Password field visible.");
      pwdFrame = next.frame;
      pwdLoc = next.locator;
      break;
    }

    log(`[Okta] Filling identifier / email (Google or Okta), round ${step + 1}.`);
    await next.locator.fill(creds.googleUsername);
    await clickFirstSubmitInFrame(next.frame);
    log("[Okta] Submitted identifier; waiting for navigation / next step...");
    try {
      await page.waitForNavigation({ waitUntil: "load", timeout: 25000 });
    } catch {
      log("[Okta] No full navigation after identifier submit (SPA or slow redirect); continuing.");
    }
    await page.waitForLoadState("load").catch(() => {});
    await sleep(400);
  }

  if (!pwdFrame || !pwdLoc) {
    log("[Okta] No password field yet after identifier rounds; waiting for password (any frame)...");
    const found = await findVisibleInAnyFrame(page, PASSWORD_SEL, 30000);
    pwdFrame = found.frame;
    pwdLoc = found.locator;
  }

  await debugStep(page, { action: "Okta: password field found", target: PASSWORD_SEL });
  log("[Okta] Filling password.");
  await pwdLoc.fill(creds.googlePassword);
  await clickFirstSubmitInFrame(pwdFrame);
  await debugStep(page, { action: "Okta: submitted password", target: "MFA passcode or redirect" });

  try {
    await page.waitForNavigation({ waitUntil: "networkidle", timeout: 20000 });
  } catch {
    log("[Okta] Navigation timeout after password, checking for 2FA...");
  }

  if (creds.mfaSecret) {
    await sleep(500);
    await handleOktaTotpChallenge(page, creds.mfaSecret);
  }

  await debugStep(page, { action: "Okta: login flow finished" });
  log("[Okta] Google Workspace / Okta login flow finished.");
}
