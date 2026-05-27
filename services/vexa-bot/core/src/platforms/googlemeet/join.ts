import { Locator, Page } from "playwright";
import { log, callJoiningCallback } from "../../utils";
import {
  logMeetJoinButtonCandidates,
  logResolvedMeetJoinTarget,
  writeMeetPrejoinDomDumpIfEnabled,
  debugStep
} from "../../utils/browserDebug";
import {
  GOOGLE_PAGE_GOTO_TIMEOUT_MS,
  GOOGLE_PAGE_GOTO_WAIT
} from "../../utils/googleNavigation";
import { BotConfig } from "../../types";
import { googleNameInputSelectors, googleJoinButtonSelectors } from "./selectors";
import { handleAccountChooserAndReturn, isOnMeet } from "./accountChooser";

const MEET_PREJOIN_CONTROLS_TIMEOUT_MS = 45_000;
const POST_JOIN_REDIRECT_MAX_ROUNDS = 3;

function meetJoinCheckpointScreenshotsEnabled(): boolean {
  const v = process.env.VEXA_BOT_DEBUG;
  return v === "1" || (v || "").toLowerCase() === "true";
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
  await joinLoc.first().waitFor({ state: "visible", timeout: 120000 });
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
    throw new Error(
      `[MeetPrejoin] Refusing Playwright click: resolved target matches account/switch pattern (${reason}).`
    );
  }

  try {
    await joinLoc.first().click({ timeout: 20000, force: true });
  } catch (e) {
    log(
      `Meet prejoin: Playwright Join click failed (${e instanceof Error ? e.message : String(e)}); retry DOM evaluate.`
    );
    const ok = await clickMeetJoinViaDomEvaluate(page, reason);
    if (!ok) throw e;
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
  throw new Error(
    `Timeout (${timeoutMs}ms) waiting for Google Meet name field or Join / Ask to join control`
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

  if (meetJoinCheckpointScreenshotsEnabled()) {
    await page.screenshot({
      path: "/app/storage/screenshots/bot-checkpoint-0-after-navigation.png",
      fullPage: true
    });
    log("Screenshot taken: After navigation to meeting URL");
  }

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

  if (meetJoinCheckpointScreenshotsEnabled()) {
    await page.screenshot({
      path: "/app/storage/screenshots/bot-checkpoint-0-after-ask-to-join.png",
      fullPage: true
    });
    log("Screenshot taken: After clicking Join / Ask to join");
  }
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

export async function joinGoogleMeeting(
  page: Page,
  meetingUrl: string,
  botName: string,
  botConfig: BotConfig
): Promise<void> {
  await page.goto(meetingUrl, { waitUntil: GOOGLE_PAGE_GOTO_WAIT, timeout: GOOGLE_PAGE_GOTO_TIMEOUT_MS });
  await joinGoogleMeetingFromMeetPage(page, botName, botConfig);
}
