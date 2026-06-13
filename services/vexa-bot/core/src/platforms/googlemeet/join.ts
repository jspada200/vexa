import { Locator, Page, ElementHandle } from "playwright";
import { log, randomDelay, callJoiningCallback } from "../../utils";
import {
  logMeetJoinButtonCandidates,
  logResolvedMeetJoinTarget,
  writeMeetPrejoinDomDumpIfEnabled,
  debugStep,
  takeCheckpointScreenshot,
  failJoinStep
} from "../../utils/browserDebug";
import {
  GOOGLE_PAGE_GOTO_TIMEOUT_MS,
  GOOGLE_PAGE_GOTO_WAIT
} from "../../utils/googleNavigation";
import { BotConfig } from "../../types";
import {
  googleNameInputSelectors,
  googleJoinButtonSelectors,
  googleMicrophoneButtonSelectors,
  googleCameraButtonSelectors
} from "./selectors";
import { handleAccountChooserAndReturn, isOnMeet } from "./accountChooser";
import { HumanizedInteractor, MOCAP_LIBRARY } from "./humanized";

const MEET_PREJOIN_CONTROLS_TIMEOUT_MS = 45_000;
const POST_JOIN_REDIRECT_MAX_ROUNDS = 3;

function meetPrejoinSelectorSummary(): string {
  return [
    ...googleNameInputSelectors,
    ...googleJoinButtonSelectors,
    'role=button[name=/^Ask to join$/i]',
    'role=button[name=/^Join meeting$/i]',
    'role=button[name=/^Join now/i]'
  ].join(" | ");
}

function meetJoinSelectorSummary(): string {
  return [
    ...googleJoinButtonSelectors,
    'role=button[name=/^Ask to join$/i]',
    'role=button[name=/^Join meeting$/i]',
    'role=button[name=/^Join now/i]'
  ].join(" | ");
}

function ensureAuthUser(url: string): string {
  try {
    const u = new URL(url);
    if (!u.searchParams.has("authuser")) u.searchParams.set("authuser", "0");
    return u.toString();
  } catch {
    return url.includes("authuser") ? url : `${url}${url.includes("?") ? "&" : "?"}authuser=0`;
  }
}

/**
 * Meet URL for navigations / continue= / account chooser.
 * Okta+SAML: do not force authuser=0 — the Workspace session is often not slot 0, which retriggers
 * the account chooser on every "Join now". Plain google_meet: keep authuser=0 for multi-login hints.
 */
export function meetUrlForBotSession(botConfig: BotConfig, meetingUrl: string): string {
  if (botConfig.platform === "okta_google_workspace") {
    try {
      const u = new URL(meetingUrl);
      u.searchParams.delete("authuser");
      return u.toString();
    } catch {
      return meetingUrl.replace(/[?&]authuser=\d+/gi, "").replace(/\?$/, "");
    }
  }
  return ensureAuthUser(meetingUrl);
}

/** Union of Meet prejoin name inputs. */
function googleMeetNameLocator(page: Page): Locator {
  let combined = page.locator(googleNameInputSelectors[0]!);
  for (let i = 1; i < googleNameInputSelectors.length; i++) {
    combined = combined.or(page.locator(googleNameInputSelectors[i]!));
  }
  return combined;
}

/**
 * Union of Meet **prejoin** join CTAs only.
 * Avoids `button:has-text("Join now")` (substring) and `.first()` on loose OR chains picking
 * the wrong control — use role + accessible name prefix and aria-label^= anchors.
 */
export function googleMeetJoinLocator(page: Page): Locator {
  const byRole = page
    .getByRole("button", { name: /^Ask to join$/i })
    .or(page.getByRole("button", { name: /^Join meeting$/i }))
    .or(page.getByRole("button", { name: /^Join now/i }));
  let byAria = page.locator(googleJoinButtonSelectors[0]!);
  for (let i = 1; i < googleJoinButtonSelectors.length; i++) {
    byAria = byAria.or(page.locator(googleJoinButtonSelectors[i]!));
  }
  return byRole.or(byAria);
}

/** Close mic/camera error popovers and similar layers that intercept clicks on "Join now". */
async function dismissMeetPrejoinOverlays(page: Page): Promise<void> {
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press("Escape").catch(() => {});
    await page.waitForTimeout(180);
  }
  const dismissSelectors = [
    'button[aria-label="Close"]',
    'button[aria-label*="Close"]',
    'button[aria-label*="Dismiss"]',
    'button:has-text("Got it")',
    'button:has-text("OK")',
    '[role="button"][aria-label="Close"]'
  ];
  for (const sel of dismissSelectors) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      log(`Meet prejoin: CLICK dismiss_overlay selector=${sel}`);
      await loc.click({ timeout: 2500, force: true }).catch(() => {});
      log(`Meet prejoin: dismissed overlay (${sel})`);
      await page.waitForTimeout(250);
    }
  }
}

/** Labels that must never be treated as prejoin Join (would open account chooser / sign-in). */
const MEET_PREJOIN_CLICK_EXCLUDE =
  /other ways to join|use another account|switch account|switch accounts|change account|change google account|sign in with google|add account/i;

/**
 * Click the largest visible prejoin Join control; log exact target (not "Switch account", etc.).
 */
async function clickMeetJoinViaDomEvaluate(page: Page, reason: string): Promise<boolean> {
  const result = await page.evaluate(() => {
    const norm = (s: string) => s.replace(/\s+/g, " ").trim();
    const candidates = Array.from(
      document.querySelectorAll("button, [role='button']")
    ) as HTMLElement[];
    const matches: HTMLElement[] = [];
    for (const el of candidates) {
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      const text = norm(el.innerText || el.textContent || "");
      const aria = norm(el.getAttribute("aria-label") || "");
      const title = norm(el.getAttribute("title") || "");
      const merged = `${text} ${aria} ${title}`.toLowerCase();
      if (
        /other ways to join|use another account|switch account|switch accounts|change account|change google account|sign in with google|add account/i.test(
          merged
        )
      ) {
        continue;
      }
      if (/^ask to join$/i.test(text) || /^ask to join$/i.test(aria)) {
        matches.push(el);
        continue;
      }
      if (/^join meeting$/i.test(text) || /^join meeting$/i.test(aria)) {
        matches.push(el);
        continue;
      }
      if (/^join now/i.test(text) || /^join now/i.test(aria)) {
        matches.push(el);
      }
    }
    if (matches.length === 0) return { ok: false as const };
    matches.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    });
    const el = matches[0]!;
    const r = el.getBoundingClientRect();
    const detail = {
      tag: el.tagName,
      id: el.id || "",
      className:
        typeof el.className === "string" ? el.className.replace(/\s+/g, " ").trim().slice(0, 160) : "",
      aria: (el.getAttribute("aria-label") || "").slice(0, 220),
      title: (el.getAttribute("title") || "").slice(0, 120),
      text: (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 220),
      x: Math.round(r.x),
      y: Math.round(r.y),
      w: Math.round(r.width),
      h: Math.round(r.height)
    };
    el.click();
    return { ok: true as const, detail };
  });

  if (result.ok) {
    log(`[MeetPrejoin:${reason}] CLICK (DOM) element=${JSON.stringify(result.detail)}`);
  } else {
    log(`[MeetPrejoin:${reason}] CLICK (DOM): no prejoin Join match after exclusions`);
  }
  return result.ok;
}

async function logPlaywrightClickTarget(
  joinLoc: Locator,
  reason: string
): Promise<{ unsafe: boolean }> {
  try {
    const { detail, merged } = await joinLoc.first().evaluate((el: Element) => {
      const h = el as HTMLElement;
      const r = h.getBoundingClientRect();
      const text = (h.innerText || h.textContent || "").replace(/\s+/g, " ").trim().slice(0, 220);
      const aria = (h.getAttribute("aria-label") || "").slice(0, 220);
      const title = (h.getAttribute("title") || "").slice(0, 120);
      const detail = {
        tag: h.tagName,
        id: h.id || "",
        className:
          typeof h.className === "string" ? h.className.replace(/\s+/g, " ").trim().slice(0, 160) : "",
        aria,
        title,
        text,
        x: Math.round(r.x),
        y: Math.round(r.y),
        w: Math.round(r.width),
        h: Math.round(r.height)
      };
      const merged = `${text} ${aria} ${title}`.toLowerCase();
      return { detail, merged };
    });
    const unsafe =
      /other ways to join|use another account|switch account|switch accounts|change account|change google account|sign in with google|add account/i.test(
        merged
      );
    log(
      `[MeetPrejoin:${reason}] CLICK (Playwright) will use element=${JSON.stringify(detail)}` +
        (unsafe ? " | REFUSING — matches account/switch pattern" : "")
    );
    return { unsafe };
  } catch (e) {
    log(
      `[MeetPrejoin:${reason}] logPlaywrightClickTarget failed: ${e instanceof Error ? e.message : String(e)}`
    );
    return { unsafe: false };
  }
}

async function clickMeetJoinPrimary(page: Page, botName: string, reason: string): Promise<void> {
  await dismissMeetPrejoinOverlays(page);
  await logMeetJoinButtonCandidates(page, reason);
  await writeMeetPrejoinDomDumpIfEnabled(page, reason);

  const joinLoc = googleMeetJoinLocator(page);
  try {
    await joinLoc.first().waitFor({ state: "visible", timeout: 120000 });
  } catch {
    return await failJoinStep(
      page,
      `Meet: click Join (${reason})`,
      meetJoinSelectorSummary(),
      "Join / Ask to join control not visible after 120s"
    );
  }
  await joinLoc.first().scrollIntoViewIfNeeded().catch(() => {});
  await page.waitForTimeout(350);

  await logResolvedMeetJoinTarget(page, joinLoc, reason);

  // Prefer DOM click on the **largest** strict prejoin match (avoids .first() picking a small/wrong node).
  const domOk = await clickMeetJoinViaDomEvaluate(page, reason);
  if (domOk) {
    log(`${botName} finished Join action via DOM (${reason}).`);
    return;
  }

  const { unsafe } = await logPlaywrightClickTarget(joinLoc, reason);
  if (unsafe) {
    return await failJoinStep(
      page,
      `Meet: click Join (${reason})`,
      meetJoinSelectorSummary(),
      "Resolved target matches account/switch pattern — refusing to click"
    );
  }

  try {
    await joinLoc.first().click({ timeout: 20000, force: true });
  } catch (e) {
    log(
      `Meet prejoin: Playwright Join click failed (${e instanceof Error ? e.message : String(e)}); retry DOM evaluate.`
    );
    const ok = await clickMeetJoinViaDomEvaluate(page, reason);
    if (!ok) {
      return await failJoinStep(
        page,
        `Meet: click Join (${reason})`,
        meetJoinSelectorSummary(),
        `Playwright and DOM join clicks failed: ${e instanceof Error ? e.message : String(e)}`
      );
    }
  }
  log(`${botName} finished Join action via Playwright (${reason}).`);
}

/**
 * If the prejoin screen still shows Join / Ask to join, click it (e.g. first click missed or UI redraw).
 */
export async function tryClickGoogleMeetPrejoinJoin(page: Page): Promise<boolean> {
  const joinLoc = googleMeetJoinLocator(page);
  if (!(await joinLoc.first().isVisible().catch(() => false))) {
    return false;
  }
  log("Google Meet prejoin: primary Join control still visible — clicking.");
  await dismissMeetPrejoinOverlays(page);
  await joinLoc.first().scrollIntoViewIfNeeded().catch(() => {});
  const phase = "try_prejoin_join";
  if (await clickMeetJoinViaDomEvaluate(page, phase)) return true;
  const { unsafe } = await logPlaywrightClickTarget(joinLoc, phase);
  if (unsafe) {
    log(`[MeetPrejoin:${phase}] Skipping Playwright click — target looks like account/switch.`);
    return false;
  }
  try {
    await joinLoc.first().click({ timeout: 20000, force: true });
  } catch (e) {
    log(`Prejoin Join Playwright click failed: ${e instanceof Error ? e.message : String(e)}`);
    const ok = await clickMeetJoinViaDomEvaluate(page, phase);
    if (!ok) return false;
  }
  return true;
}

/**
 * Signed-in users often land on "Ready to join?" with no name field — only "Join now".
 */
async function waitForNameFieldOrJoinControl(
  page: Page,
  timeoutMs: number
): Promise<"with_name" | "join_only"> {
  const nameLoc = googleMeetNameLocator(page).first();
  const joinLoc = googleMeetJoinLocator(page).first();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await nameLoc.isVisible().catch(() => false)) {
      return "with_name";
    }
    if (await joinLoc.isVisible().catch(() => false)) {
      return "join_only";
    }
    await page.waitForTimeout(400);
  }
  return await failJoinStep(
    page,
    "Meet: wait for prejoin controls",
    meetPrejoinSelectorSummary(),
    `Timeout (${timeoutMs}ms) waiting for name field or Join / Ask to join control`
  );
}

/**
 * Continues Meet join after the page has already navigated to the meeting URL
 * (e.g. after SSO). Used by `google_meet` and `okta_google_workspace`.
 */
export type JoinGoogleMeetingFromMeetPageOptions = {
  /** Set when joining callback was already sent (e.g. okta_google_workspace before SSO). */
  skipJoiningCallback?: boolean;
};

export async function joinGoogleMeetingFromMeetPage(
  page: Page,
  botName: string,
  botConfig: BotConfig,
  options?: JoinGoogleMeetingFromMeetPageOptions
): Promise<void> {
  await page.bringToFront();

  await takeCheckpointScreenshot(page, "after-navigation");

  if (!options?.skipJoiningCallback) {
    try {
      await callJoiningCallback(botConfig);
      log("Joining callback sent successfully");
    } catch (callbackError: any) {
      log(`Warning: Failed to send joining callback: ${callbackError.message}. Continuing with join process...`);
    }
  }

  log("Waiting for Meet prejoin controls (name field or Join)...");
  const prejoinKind = await waitForNameFieldOrJoinControl(page, MEET_PREJOIN_CONTROLS_TIMEOUT_MS);

  if (prejoinKind === "with_name") {
    log("Name input visible (guest prejoin).");
    await debugStep(page, { action: "Meet: guest prejoin with name field", target: googleNameInputSelectors.join(" | ") });

    await page.waitForTimeout(300);
    const nameField = googleMeetNameLocator(page).first();
    await nameField.fill(botName);
  } else {
    log("No name field — signed-in Meet prejoin; skipping name entry.");
    await debugStep(page, { action: "Meet: signed-in prejoin (no name field)", target: "Join now / Ask to join button" });
  }

  // Do not toggle mic/camera on prejoin: in headless/docker that often opens "Microphone not found"
  // toasts that sit above the main Join CTA and block real clicks. Mute in-meeting if needed later.

  // Join loop: click Join → handle redirects → re-navigate if needed → retry
  const meetingUrl = botConfig.meetingUrl!;
  const MAX_JOIN_ATTEMPTS = 3;
  for (let attempt = 1; attempt <= MAX_JOIN_ATTEMPTS; attempt++) {
    log(`Join attempt ${attempt}/${MAX_JOIN_ATTEMPTS}...`);
    await debugStep(page, { action: `Meet: join attempt ${attempt}/${MAX_JOIN_ATTEMPTS}`, target: "Join now / Ask to join button" });

    // If a prior attempt left us on account chooser / Google sign-in, recover before waiting for Join.
    if (!isOnMeet(page.url())) {
      log(`[Join] Pre-attempt ${attempt}: not on Meet (${page.url()}); chooser recovery...`);
      await handlePostJoinRedirects(page, meetingUrl, botConfig);
      if (!isOnMeet(page.url())) {
        await page.goto(meetUrlForBotSession(botConfig, meetingUrl), {
          waitUntil: GOOGLE_PAGE_GOTO_WAIT,
          timeout: GOOGLE_PAGE_GOTO_TIMEOUT_MS
        });
        await page.waitForTimeout(1000);
      }
      try {
        await waitForNameFieldOrJoinControl(page, 45000);
      } catch {
        log(`[Join] Pre-attempt ${attempt}: prejoin controls not ready; continuing anyway...`);
      }
    }

    await clickMeetJoinPrimary(page, botName, `join_attempt_${attempt}`);
    await page.waitForTimeout(800);

    // Handle any Google account chooser / sign-in redirect
    await handlePostJoinRedirects(page, meetingUrl, botConfig);
    await debugStep(page, { action: `Meet: post-join redirect check (attempt ${attempt})` });

    // If we're on Meet and the Join button is gone, we're done with prejoin.
    // Do NOT call tryClickGoogleMeetPrejoinJoin here: after account-chooser recovery Join is often
    // still visible (waiting room / second tap) — an extra click re-opens the chooser and loops.
    const currentUrl = page.url();
    const joinStillVisible = await googleMeetJoinLocator(page)
      .first()
      .isVisible()
      .catch(() => false);
    if (isOnMeet(currentUrl) && !joinStillVisible) {
      log("On meet.google.com and Join control is gone — join succeeded.");
      await debugStep(page, { action: "Meet: join succeeded — entering meeting" });
      break;
    }

    // If we're not on Meet at all, navigate back for the next attempt
    if (!isOnMeet(currentUrl)) {
      log(`[Join] Not on Meet after attempt ${attempt} (url=${currentUrl}); navigating back...`);
      await page.goto(meetUrlForBotSession(botConfig, meetingUrl), {
        waitUntil: GOOGLE_PAGE_GOTO_WAIT,
        timeout: GOOGLE_PAGE_GOTO_TIMEOUT_MS
      });
      await page.waitForTimeout(1000);
      // Wait for the prejoin screen again
      try {
        await waitForNameFieldOrJoinControl(page, 30000);
      } catch {
        log("[Join] Could not find prejoin controls after re-navigation; continuing...");
      }
    }
  }

  await takeCheckpointScreenshot(page, "after-ask-to-join");
}

/**
 * After clicking Join, Google may redirect to account chooser or myaccount.
 * Select the account on the chooser and navigate back to Meet.
 */
async function handlePostJoinRedirects(
  page: Page,
  meetingUrl: string,
  botConfig: BotConfig
): Promise<void> {
  const meetCanonical = meetUrlForBotSession(botConfig, meetingUrl);
  const workspaceEmail = botConfig.credentials?.googleUsername;

  for (let round = 0; round < POST_JOIN_REDIRECT_MAX_ROUNDS; round++) {
    await page.waitForTimeout(800);
    await page.waitForLoadState(GOOGLE_PAGE_GOTO_WAIT).catch(() => {});

    if (isOnMeet(page.url())) return;

    log(`[PostJoin] Not on Meet (round ${round + 1}): ${page.url()}`);
    const ok = await handleAccountChooserAndReturn(page, meetCanonical, {
      workspaceEmail
    });
    if (ok) return;

    log(`[PostJoin] Navigating directly to Meet...`);
    await page.goto(meetCanonical, { waitUntil: GOOGLE_PAGE_GOTO_WAIT, timeout: 30_000 });
    await page.waitForTimeout(1000);
    if (isOnMeet(page.url())) return;
  }
}

// Google Meet now blocks browser-synthetic input (Playwright/CDP clicks have
// isTrusted=false and no real pointer movement). "humanized" mode routes join
// interactions through real OS-level XTEST input along recorded-style mouse
// trajectories. Default it on for Google Meet; allow explicit override/opt-out.
export function resolveUiInteractionMode(botConfig: BotConfig): "humanized" | "synthetic" {
  if (botConfig.uiInteractionMode) return botConfig.uiInteractionMode;
  return botConfig.platform === "google_meet" ? "humanized" : "synthetic";
}

/**
 * Wait for the FIRST of an ordered selector list to appear (locale-agnostic
 * selectors first, English text fallbacks last). Returns the matched handle and
 * the selector that won. On total failure: screenshot + LOUD throw with the full
 * list tried (no-fallbacks.md — a missing control fails with a logged reason +
 * screenshot, never a silent skip).
 */
export async function waitForAnySelector(
  page: Page,
  selectors: string[],
  timeoutMs: number,
  label: string
): Promise<{ handle: ElementHandle<Element>; selector: string }> {
  // First selector to MATCH wins; a per-selector timeout/parse rejection must
  // NOT abort the others (so the locale-agnostic + English fallbacks all get a
  // fair chance). We resolve on first success and only fail once every selector
  // has settled without a match.
  const winner = await new Promise<{ handle: ElementHandle<Element>; selector: string } | null>((resolve) => {
    let pending = selectors.length;
    let settled = false;
    if (pending === 0) { resolve(null); return; }
    for (const sel of selectors) {
      page
        .waitForSelector(sel, { timeout: timeoutMs, state: "visible" })
        .then((el) => {
          if (!settled && el) { settled = true; resolve({ handle: el as ElementHandle<Element>, selector: sel }); }
          else if (--pending === 0 && !settled) { settled = true; resolve(null); }
        })
        .catch(() => {
          if (--pending === 0 && !settled) { settled = true; resolve(null); }
        });
    }
  });

  if (winner) {
    log(`Located ${label} via selector: ${winner.selector}`);
    return winner;
  }

  return await failJoinStep(
    page,
    `Meet: locate ${label}`,
    selectors.join(" | "),
    `Could not locate ${label} by any locale-agnostic or English selector after ${timeoutMs}ms`
  );
}

export async function joinGoogleMeeting(
  page: Page,
  meetingUrl: string,
  botName: string,
  botConfig: BotConfig
): Promise<void> {
  await page.goto(meetingUrl, { waitUntil: "domcontentloaded" });
  await page.bringToFront();

  await takeCheckpointScreenshot(page, "after-navigation");

  // --- Call joining callback to notify meeting-api that bot is joining ---
  // Fix 2: Propagate JOINING callback failure — bot must NOT proceed if server rejected
  await callJoiningCallback(botConfig);
  log("Joining callback sent successfully");

  // Brief wait for page elements to settle (networkidle already ensures page loaded)
  await page.waitForTimeout(1000);

  // --- Humanized input layer (defeats Google Meet input-authenticity detection) ---
  const uiMode = resolveUiInteractionMode(botConfig);
  let humanizer: HumanizedInteractor | null = null;
  if (uiMode === "humanized") {
    humanizer = new HumanizedInteractor(MOCAP_LIBRARY, {
      log,
      onMissScreenshot: async (p, reason) => {
        await takeCheckpointScreenshot(p, "humanized-click-miss");
        log(`📸 Screenshot: humanized click abandoned as off-target — ${reason}`);
      },
    });
    if (!(await humanizer.available())) {
      log("WARNING: humanized UI mode requested but xdotool/X display is unavailable — falling back to synthetic input. Install xdotool+xclip in the bot image.");
      humanizer = null;
    } else {
      log("Humanized UI interaction mode active (OS-level XTEST input).");
    }
  }

  // Click a resolved element handle via humanized motion, falling back to a
  // synthetic handle click if humanized interaction is off or errors.
  const clickHandle = async (handle: ElementHandle<Element>, label: string): Promise<void> => {
    if (humanizer) {
      try {
        await humanizer.navigateAndClick(page, handle);
        return;
      } catch (e) {
        log(`Humanized click failed for '${label}' (${e}); falling back to synthetic click.`);
      }
    }
    await handle.click();
  };

  // Fill a text field via humanized click+paste, falling back to page.fill.
  const fillField = async (
    handle: ElementHandle<Element>,
    selector: string,
    text: string,
    label: string
  ): Promise<void> => {
    if (humanizer) {
      try {
        await humanizer.fillField(page, handle, text);
        return;
      } catch (e) {
        log(`Humanized fill failed for '${label}' (${e}); falling back to page.fill.`);
      }
    }
    await page.fill(selector, text);
  };

  if (botConfig.authenticated) {
    // Authenticated flow: browser is logged into Google, skip name input
    log("Authenticated mode: skipping name input (using Google account identity)");

    // Wait for the lobby to fully load (SPA needs time after domcontentloaded)
    log("Waiting for lobby to load...");
    await page.waitForTimeout(5000);

    // Diagnostic screenshot to see what the lobby shows
    await takeCheckpointScreenshot(page, "auth-lobby");

    // Mute mic and camera if visible
    try {
      const micHandle = await page.waitForSelector(googleMicrophoneButtonSelectors[0], { timeout: 3000 });
      if (micHandle) { await clickHandle(micHandle, "microphone"); log("Microphone muted."); }
    } catch (e) {
      log("Microphone already muted or not found.");
    }

    try {
      const cameraHandle = await page.waitForSelector(googleCameraButtonSelectors[0], { timeout: 3000 });
      if (cameraHandle) { await clickHandle(cameraHandle, "camera"); log("Camera turned off."); }
    } catch (e) {
      log("Camera already off or not found.");
    }

    // Authenticated users may see different buttons:
    // - "Join now" — standard authenticated join
    // - "Switch here" — same account already in the meeting
    // - "Ask to join" — cookies didn't load (fallback to anonymous)
    const joinNowSelector = 'button:has-text("Join now")';
    const switchHereSelector = 'button:has-text("Switch here")';
    const askToJoinSelector = googleJoinButtonSelectors[0];

    try {
      // Race: wait for any join button
      const joinButton = await Promise.race([
        page.waitForSelector(joinNowSelector, { timeout: 30000 }).then(el => ({ el, type: 'join_now' as const })),
        page.waitForSelector(switchHereSelector, { timeout: 30000 }).then(el => ({ el, type: 'switch_here' as const })),
        page.waitForSelector(askToJoinSelector, { timeout: 30000 }).then(el => ({ el, type: 'ask_to_join' as const })),
      ]);

      if (joinButton.type === 'join_now') {
        await clickHandle(joinButton.el!, "join_now");
        log("Bot joined Google Meet as authenticated user (Join now).");
      } else if (joinButton.type === 'switch_here') {
        await clickHandle(joinButton.el!, "switch_here");
        log("Bot joined Google Meet as authenticated user (Switch here — same account already in call).");
      } else {
        // Cookies didn't work — fall back to anonymous join
        log("WARNING: Authenticated mode but 'Ask to join' found instead of 'Join now'. Cookies may not be loaded.");
        log("Falling back to anonymous-style join...");

        // Fill name since we're in anonymous territory
        try {
          const nameFieldSelector = googleNameInputSelectors[0];
          const nameField = await page.$(nameFieldSelector);
          if (nameField) {
            await fillField(nameField, nameFieldSelector, botName, "name");
            log(`Filled bot name: ${botName}`);
          }
        } catch (e) {
          log("No name field to fill.");
        }

        await clickHandle(joinButton.el!, "ask_to_join");
        log(`Bot joined Google Meet via fallback (Ask to join).`);
      }
    } catch (e) {
      const authJoinSelectors = [joinNowSelector, switchHereSelector, askToJoinSelector].join(" | ");
      return await failJoinStep(
        page,
        "Meet: authenticated join button",
        authJoinSelectors,
        `No join button found after 30s (${e instanceof Error ? e.message : String(e)})`
      );
    }

    await takeCheckpointScreenshot(page, "after-join-now");
  } else {
    // Anonymous flow: enter bot name and ask to join
    log("Attempting to find name input field...");

    const { handle: nameHandle, selector: nameFieldSelector } = await waitForAnySelector(
      page,
      googleNameInputSelectors,
      120000,
      "name input"
    );
    log("Name input field found.");

    await takeCheckpointScreenshot(page, "name-field-found");

    await fillField(nameHandle!, nameFieldSelector, botName, "name");

    // Mute mic and camera if available
    try {
      const micHandle = await page.waitForSelector(googleMicrophoneButtonSelectors[0], { timeout: 1000 });
      if (micHandle) await clickHandle(micHandle, "microphone");
    } catch (e) {
      log("Microphone already muted or not found.");
    }

    try {
      const cameraHandle = await page.waitForSelector(googleCameraButtonSelectors[0], { timeout: 1000 });
      if (cameraHandle) await clickHandle(cameraHandle, "camera");
    } catch (e) {
      log("Camera already off or not found.");
    }

    const { handle: joinHandle } = await waitForAnySelector(
      page,
      googleJoinButtonSelectors,
      60000,
      "join button"
    );
    await clickHandle(joinHandle!, "ask_to_join");
    log(`${botName} joined the Google Meet Meeting.`);

    await takeCheckpointScreenshot(page, "after-ask-to-join");
  }
}
