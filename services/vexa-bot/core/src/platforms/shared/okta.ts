import { Frame, Locator, Page } from "playwright";
import { log } from "../../utils";
import { debugStep, failJoinStep } from "../../utils/browserDebug";
import {
  GOOGLE_PAGE_GOTO_TIMEOUT_MS,
  GOOGLE_PAGE_GOTO_WAIT
} from "../../utils/googleNavigation";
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
/** Google Accounts v3 uses type=text on #identifierId, not type=email. */
const GOOGLE_EMAIL_SEL =
  'input#identifierId:not([disabled]), input[name="identifier"]:not([disabled]), input[type="email"]:not([disabled])';
const PASSWORD_SEL = 'input[type="password"]:not([disabled])';

const MAX_IDENTIFIER_STEPS = 5;
/** First step is Google email; later steps are usually Okta (shorter poll). */
const IDENTIFIER_TIMEOUT_FIRST_MS = 30_000;
const IDENTIFIER_TIMEOUT_OKTA_MS = 25_000;
const PASSWORD_FIND_TIMEOUT_MS = 45_000;
const POST_IDENTIFIER_STEP_TIMEOUT_MS = 45_000;
const MFA_PASSCODE_TIMEOUT_FIRST_MS = 20_000;
const MFA_PASSCODE_TIMEOUT_RETRY_MS = 10_000;
const FRAME_POLL_MS = 150;

function isGoogleAccountsHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "accounts.google.com" || host.endsWith(".google.com");
  } catch {
    return false;
  }
}

function isOktaSamlBootstrapUrl(url: string): boolean {
  try {
    const path = new URL(url).pathname.toLowerCase();
    return path.includes("/sso/saml");
  } catch {
    return false;
  }
}

/** After Google email submit, wait until redirect begins before Okta identifier rounds. */
async function waitUntilLeftGoogleAccounts(page: Page, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isGoogleAccountsHost(page.url())) {
      return;
    }
    await sleep(FRAME_POLL_MS);
  }
  log("[Okta] Still on Google accounts after email submit; continuing to Okta steps anyway.");
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function clickFirstSubmitInFrame(frame: Frame): Promise<void> {
  const submit = frame.locator('input[type="submit"], button[type="submit"]').first();
  await submit.click();
}

/** Okta SIW: Next on identifier step (avoid #okta-signin-submit before password). */
async function clickOktaNextInFrame(frame: Frame): Promise<void> {
  const oktaNextBtn = frame
    .locator('[data-se="o-form-button"]')
    .filter({ hasText: /^next$/i });
  if (await oktaNextBtn.first().isVisible().catch(() => false)) {
    await oktaNextBtn.first().click();
    log("[Okta] Clicked Okta Next (o-form-button).");
    return;
  }

  const nextBtn = frame.getByRole("button", { name: /^next$/i });
  if (await nextBtn.isVisible().catch(() => false)) {
    await nextBtn.click();
    log("[Okta] Clicked Next (button role).");
    return;
  }

  const nextSubmit = frame.locator(
    'input[type="submit"][value="Next"], input[data-type="save"][value="Next"]'
  );
  if (await nextSubmit.first().isVisible().catch(() => false)) {
    await nextSubmit.first().click();
    log("[Okta] Clicked Next (input submit).");
    return;
  }

  await clickFirstSubmitInFrame(frame);
  log("[Okta] Clicked first submit in frame (fallback).");
}

/** Okta SIW: Sign in / Verify on password or MFA step. */
async function clickOktaSignInOrNextInFrame(frame: Frame): Promise<void> {
  const oktaFormBtn = frame
    .locator('[data-se="o-form-button"]')
    .filter({ hasText: /^(sign in|verify|next)$/i });
  if (await oktaFormBtn.first().isVisible().catch(() => false)) {
    await oktaFormBtn.first().click();
    log("[Okta] Clicked Okta o-form-button (Sign in/Verify/Next).");
    return;
  }

  const oktaSubmit = frame.locator('#okta-signin-submit, input[data-type="save"]');
  if (await oktaSubmit.first().isVisible().catch(() => false)) {
    await oktaSubmit.first().click();
    log("[Okta] Clicked Okta sign-in submit.");
    return;
  }

  const signInBtn = frame.getByRole("button", { name: /sign in/i });
  if (await signInBtn.first().isVisible().catch(() => false)) {
    await signInBtn.first().click();
    log("[Okta] Clicked Sign in (button role).");
    return;
  }

  const nextBtn = frame.getByRole("button", { name: /^next$/i });
  if (await nextBtn.isVisible().catch(() => false)) {
    await nextBtn.click();
    log("[Okta] Clicked Next (button role).");
    return;
  }

  await clickFirstSubmitInFrame(frame);
  log("[Okta] Clicked first submit in frame (fallback).");
}

async function waitForPostIdentifierStep(page: Page, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      if (isGoogleAccountsHost(frame.url())) {
        continue;
      }
      const pwdLoc = frame.locator(PASSWORD_SEL).first();
      if (await pwdLoc.isVisible().catch(() => false)) {
        return true;
      }
    }
    await sleep(FRAME_POLL_MS);
  }
  return false;
}

/**
 * Okta OTP / Verify: prefer an explicit "Verify" control in the same frame as the passcode field.
 */
async function clickOktaVerifyOrSubmitInFrame(frame: Frame): Promise<void> {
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
  timeoutMs: number,
  step: string
): Promise<{ frame: Frame; locator: Locator }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (const frame of page.frames()) {
      const loc = frame.locator(selector).first();
      if (await loc.isVisible().catch(() => false)) {
        return { frame, locator: loc };
      }
    }
    await sleep(FRAME_POLL_MS);
  }
  return await failJoinStep(
    page,
    step,
    selector,
    `Timeout (${timeoutMs}ms) waiting for visible element in any frame`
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
      if (isGoogleAccountsHost(frame.url())) {
        continue;
      }
      const pwdLoc = frame.locator(PASSWORD_SEL).first();
      if (await pwdLoc.isVisible().catch(() => false)) {
        return { kind: "password", frame, locator: pwdLoc };
      }
    }
    for (const frame of page.frames()) {
      if (isGoogleAccountsHost(frame.url())) {
        continue;
      }
      const idLoc = frame.locator(IDENTIFIER_SEL).first();
      if (await idLoc.isVisible().catch(() => false)) {
        return { kind: "identifier", frame, locator: idLoc };
      }
    }
    await sleep(FRAME_POLL_MS);
  }
  return await failJoinStep(
    page,
    "Okta: identifier or password step",
    `${IDENTIFIER_SEL} | ${PASSWORD_SEL}`,
    `Timeout (${timeoutMs}ms) waiting for identifier or password in any frame`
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
    await sleep(FRAME_POLL_MS);
  }
  return await failJoinStep(
    page,
    "Okta MFA: passcode field",
    OKTA_PASSCODE_LOCATORS.map((_, i) => `credentials.passcode[variant=${i}]`).join(" | ") +
      ` | ${MFA_FALLBACK_SEL}`,
    `Timeout (${timeoutMs}ms) waiting for visible Okta MFA passcode input`
  );
}

async function fillOktaTotpCode(passLoc: Locator, totpCode: string, page: Page): Promise<void> {
  await passLoc.scrollIntoViewIfNeeded().catch(() => {});
  await passLoc.waitFor({ state: "visible", timeout: 10_000 });

  const tryLog = (step: string, err: unknown) => {
    const msg = err instanceof Error ? err.message : String(err);
    log(`[Okta MFA] ${step} failed: ${msg}`);
  };

  // Strategy A: DOM assign + input events (fast path for Okta SIW)
  try {
    log("[Okta MFA] Entry strategy A: evaluate value + input/change events");
    await passLoc.evaluate((el: unknown, code: string) => {
      const input = el as HTMLInputElement;
      input.focus();
      input.value = code;
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new Event("change", { bubbles: true }));
    }, totpCode);
    return;
  } catch (e) {
    tryLog("strategy A", e);
  }

  // Strategy B: normal click + fill (force)
  try {
    log("[Okta MFA] Entry strategy B: click + fill (force)");
    await passLoc.click({ timeout: 8_000 });
    await passLoc.fill("", { force: true });
    await passLoc.fill(totpCode, { force: true, timeout: 8_000 });
    return;
  } catch (e) {
    tryLog("strategy B", e);
  }

  // Strategy C: force click (overlay / interceptors)
  try {
    log("[Okta MFA] Entry strategy C: force click + fill");
    await passLoc.click({ timeout: 5_000, force: true });
    await passLoc.fill(totpCode, { force: true, timeout: 8_000 });
    return;
  } catch (e) {
    tryLog("strategy C", e);
  }

  // Strategy D: focus + keyboard (bypasses some hit-target issues)
  try {
    log("[Okta MFA] Entry strategy D: focus + keyboard.type");
    await passLoc.focus({ timeout: 5_000 });
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    await page.keyboard.type(totpCode, { delay: 20 });
    return;
  } catch (e) {
    tryLog("strategy D", e);
  }

  // Strategy E: pressSequentially after force click
  try {
    log("[Okta MFA] Entry strategy E: force click + pressSequentially");
    await passLoc.click({ force: true, timeout: 4_000 });
    await passLoc.pressSequentially(totpCode, { delay: 25, timeout: 12_000 });
    return;
  } catch (e) {
    tryLog("strategy E", e);
  }

  return await failJoinStep(
    page,
    "Okta MFA: TOTP entry",
    'input[name="credentials.passcode"]',
    "All TOTP entry strategies failed (see preceding [Okta MFA] strategy lines)"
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
        round === 0 ? MFA_PASSCODE_TIMEOUT_FIRST_MS : MFA_PASSCODE_TIMEOUT_RETRY_MS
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
      await page.waitForNavigation({ waitUntil: GOOGLE_PAGE_GOTO_WAIT, timeout: 20_000 });
    } catch {
      log("[Okta MFA] Navigation after verify finished or timed out.");
    }
    await page.waitForLoadState(GOOGLE_PAGE_GOTO_WAIT).catch(() => {});
    await sleep(300);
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
    waitUntil: GOOGLE_PAGE_GOTO_WAIT,
    timeout: GOOGLE_PAGE_GOTO_TIMEOUT_MS
  });
  const googleEmail = await findVisibleInAnyFrame(
    page,
    GOOGLE_EMAIL_SEL,
    30_000,
    "Okta: Google email field"
  );
  await debugStep(page, { action: "Okta: Google sign-in page loaded", target: GOOGLE_EMAIL_SEL });

  await googleEmail.locator.fill(creds.googleUsername);
  await googleEmail.frame.locator("#identifierNext").click();
  await debugStep(page, { action: "Okta: submitted Google email", target: "identifier or password field" });
  await waitUntilLeftGoogleAccounts(page, 30_000);

  let pwdFrame: Frame | null = null;
  let pwdLoc: Locator | null = null;

  for (let step = 0; step < MAX_IDENTIFIER_STEPS; step++) {
    const stepTimeout =
      step === 0 ? IDENTIFIER_TIMEOUT_FIRST_MS : IDENTIFIER_TIMEOUT_OKTA_MS;
    log(`[Okta] Waiting for identifier or password step (any frame), round ${step + 1}/${MAX_IDENTIFIER_STEPS}...`);
    const next = await raceIdentifierOrPassword(page, stepTimeout);

    if (next.kind === "password") {
      log("[Okta] Password field visible.");
      pwdFrame = next.frame;
      pwdLoc = next.locator;
      break;
    }

    log(`[Okta] Filling identifier / email (Google or Okta), round ${step + 1}.`);
    await next.locator.fill(creds.googleUsername);
    await clickOktaNextInFrame(next.frame);
    log("[Okta] Submitted identifier; waiting for password or redirect...");
    const passwordReady = await waitForPostIdentifierStep(page, POST_IDENTIFIER_STEP_TIMEOUT_MS);
    if (passwordReady) {
      log("[Okta] Password field appeared after identifier submit.");
      const found = await findVisibleInAnyFrame(
        page,
        PASSWORD_SEL,
        5_000,
        "Okta: password field"
      );
      pwdFrame = found.frame;
      pwdLoc = found.locator;
      break;
    }
    if (isOktaSamlBootstrapUrl(page.url())) {
      log("[Okta] Still on SAML bootstrap after identifier; will retry if rounds remain.");
    }
    try {
      await page.waitForNavigation({ waitUntil: GOOGLE_PAGE_GOTO_WAIT, timeout: 5_000 });
    } catch {
      log("[Okta] No full navigation after identifier submit (SPA or slow redirect); continuing.");
    }
    await page.waitForLoadState(GOOGLE_PAGE_GOTO_WAIT).catch(() => {});
    await sleep(200);
  }

  if (!pwdFrame || !pwdLoc) {
    log("[Okta] No password field yet after identifier rounds; waiting for password (any frame)...");
    const found = await findVisibleInAnyFrame(
      page,
      PASSWORD_SEL,
      PASSWORD_FIND_TIMEOUT_MS,
      "Okta: password field"
    );
    pwdFrame = found.frame;
    pwdLoc = found.locator;
  }

  await debugStep(page, { action: "Okta: password field found", target: PASSWORD_SEL });
  log("[Okta] Filling password.");
  await pwdLoc.fill(creds.googlePassword);
  await clickOktaSignInOrNextInFrame(pwdFrame);
  await debugStep(page, { action: "Okta: submitted password", target: "MFA passcode or redirect" });

  try {
    await page.waitForNavigation({ waitUntil: GOOGLE_PAGE_GOTO_WAIT, timeout: 20_000 });
  } catch {
    log("[Okta] Navigation timeout after password, checking for 2FA...");
  }

  if (creds.mfaSecret) {
    await sleep(300);
    await handleOktaTotpChallenge(page, creds.mfaSecret);
  }

  await debugStep(page, { action: "Okta: login flow finished" });
  log("[Okta] Google Workspace / Okta login flow finished.");
}
