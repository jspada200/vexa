import { Locator, Page } from "playwright";
import { log } from "../../utils";
import { debugStep } from "../../utils/browserDebug";
import {
  GOOGLE_NAV_AFTER_CLICK_TIMEOUT_MS,
  GOOGLE_NAV_AFTER_CLICK_WAIT,
  GOOGLE_PAGE_GOTO_TIMEOUT_MS,
  GOOGLE_PAGE_GOTO_WAIT
} from "../../utils/googleNavigation";

/**
 * Options for account chooser handling (Workspace / Okta SSO).
 *
 * Why Meet keeps sending users to the account chooser after "Join now":
 * - Google tracks multiple signed-in accounts (`authuser` is an index: 0, 1, …). Meet may
 *   re-run sign-in to bind the join action to one session; if the active index does not match
 *   the Workspace account from your IdP flow, you get a chooser loop.
 * - SAML / Okta flows often add a session that is not the "primary" cookie jar slot; forcing
 *   `authuser=0` can point at the wrong account.
 * - Community workaround: pass `Email=user@domain` (case-sensitive per Google) on the
 *   account chooser URL together with `continue=<meetUrl>` so Google pins the right account.
 */

export type AccountChooserOptions = {
  /** Workspace / Google login email — used for `Email=` on chooser and to pick the right card */
  workspaceEmail?: string;
};

/** Merge continue + optional Email hints into the current account chooser URL. */
export function accountChooserUrlWithHints(
  currentUrl: string,
  meetingUrl: string,
  workspaceEmail?: string
): string {
  const u = new URL(currentUrl);
  u.searchParams.set("continue", meetingUrl);
  if (workspaceEmail?.trim()) {
    u.searchParams.set("Email", workspaceEmail.trim());
  }
  return u.toString();
}

/**
 * Check if a URL's hostname is meet.google.com (not just present as a
 * substring, e.g. inside a `continue=` query parameter).
 */
export function isOnMeet(url: string): boolean {
  try {
    return new URL(url).hostname === "meet.google.com";
  } catch {
    return false;
  }
}

/**
 * Detect whether the page is on a Google account chooser / sign-in page.
 */
export function isOnAccountChooser(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === "accounts.google.com" || host === "myaccount.google.com";
  } catch {
    return false;
  }
}

/**
 * Click the first account card on the Google "Choose an account" page using
 * DOM evaluate. The modern v3 account chooser uses custom class names that
 * change frequently, so attribute selectors like [data-identifier] are
 * unreliable. Instead we find visible clickable elements whose text contains
 * an email address (has "@").
 */
async function logChooserElement(loc: Locator, strategy: string): Promise<void> {
  try {
    const detail = await loc.first().evaluate((el: Element) => {
      const h = el as HTMLElement;
      const r = h.getBoundingClientRect();
      return {
        tag: h.tagName,
        aria: (h.getAttribute("aria-label") || "").slice(0, 200),
        text: (h.innerText || h.textContent || "").replace(/\s+/g, " ").trim().slice(0, 200),
        w: Math.round(r.width),
        h: Math.round(r.height)
      };
    });
    log(`[AccountChooser] CLICK ${strategy} target=${JSON.stringify(detail)}`);
  } catch {
    log(`[AccountChooser] CLICK ${strategy} (element description unavailable)`);
  }
}

async function clickAccountViaDomEval(page: Page, preferredEmail?: string): Promise<boolean> {
  const pref = (preferredEmail || "").trim().toLowerCase();
  const result = await page.evaluate((prefLower) => {
    const all = document.querySelectorAll("li, div, a, button, [role='link']");
    const matches: HTMLElement[] = [];
    for (const node of all) {
      const el = node as HTMLElement;
      const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();

      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") continue;
      const r = el.getBoundingClientRect();
      if (r.width < 30 || r.height < 20) continue;

      if (!/@/.test(text)) continue;
      if (/use another account|switch account/i.test(text)) continue;
      if (r.height > 300) continue;

      matches.push(el);
    }
    let chosen: HTMLElement | null = null;
    if (prefLower) {
      chosen =
        matches.find((el) =>
          (el.innerText || el.textContent || "").toLowerCase().includes(prefLower)
        ) || null;
    }
    if (!chosen && matches.length > 0) chosen = matches[0]!;
    if (!chosen) return { ok: false as const };
    const r = chosen.getBoundingClientRect();
    const detail = {
      tag: chosen.tagName,
      aria: (chosen.getAttribute("aria-label") || "").slice(0, 200),
      text: (chosen.innerText || chosen.textContent || "").replace(/\s+/g, " ").trim().slice(0, 200),
      w: Math.round(r.width),
      h: Math.round(r.height)
    };
    chosen.click();
    return { ok: true as const, detail };
  }, pref);

  if (result.ok) {
    log(`[AccountChooser] CLICK dom_eval_email_card target=${JSON.stringify(result.detail)}`);
  }
  return result.ok;
}

/**
 * Handle the Google account chooser page: try multiple strategies to select
 * the first listed account, then wait for the resulting navigation.
 * Returns true if an account was clicked (regardless of where it navigated).
 */
export async function selectAccountOnChooser(
  page: Page,
  preferredEmail?: string
): Promise<boolean> {
  await page.waitForLoadState(GOOGLE_PAGE_GOTO_WAIT).catch(() => {});

  const emailTrim = preferredEmail?.trim();
  if (emailTrim) {
    const esc = emailTrim.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const byRow = page.getByRole("button", { name: new RegExp(esc, "i") });
    if (await byRow.first().isVisible().catch(() => false)) {
      await logChooserElement(byRow, `playwright_button_role_email:${emailTrim}`);
      await Promise.all([
        page.waitForNavigation({ waitUntil: GOOGLE_NAV_AFTER_CLICK_WAIT, timeout: GOOGLE_NAV_AFTER_CLICK_TIMEOUT_MS }).catch(() => {}),
        byRow.first().click({ timeout: 5000 })
      ]);
      return true;
    }
    const byList = page.locator("li, [role='link'], a").filter({ hasText: new RegExp(esc, "i") }).first();
    if (await byList.isVisible().catch(() => false)) {
      await logChooserElement(byList, `playwright_list_link_email:${emailTrim}`);
      await Promise.all([
        page.waitForNavigation({ waitUntil: GOOGLE_NAV_AFTER_CLICK_WAIT, timeout: GOOGLE_NAV_AFTER_CLICK_TIMEOUT_MS }).catch(() => {}),
        byList.click({ timeout: 5000 })
      ]);
      return true;
    }
  }

  // Dump visible account-like elements for diagnostics
  const entries = await page.evaluate(() => {
    const out: string[] = [];
    const all = document.querySelectorAll("li, div[role='link'], a, [data-identifier], [data-email]");
    for (const node of all) {
      const el = node as HTMLElement;
      const text = (el.innerText || "").replace(/\s+/g, " ").trim().slice(0, 120);
      if (!text || text.length < 3) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 20 || r.height < 10) continue;
      const st = window.getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") continue;
      if (/@/.test(text) || /choose|account/i.test(text)) {
        out.push(`[${el.tagName} ${r.width.toFixed(0)}x${r.height.toFixed(0)}] "${text.slice(0, 100)}"`);
      }
    }
    return out;
  }).catch(() => [] as string[]);

  for (const e of entries) {
    log(`[AccountChooser] visible entry: ${e}`);
  }

  // Strategy 1: Playwright attribute-based selectors (older Google UI)
  const attrSelectors = [
    '[data-identifier]',
    '[data-email]',
    '[data-authuser="0"]',
    '[data-profileindex="0"]',
    '.JDAKTe'
  ];
  for (const sel of attrSelectors) {
    const loc = page.locator(sel).first();
    if (await loc.isVisible().catch(() => false)) {
      await logChooserElement(loc, `playwright_attr:${sel}`);
      await Promise.all([
        page.waitForNavigation({ waitUntil: GOOGLE_NAV_AFTER_CLICK_WAIT, timeout: GOOGLE_NAV_AFTER_CLICK_TIMEOUT_MS }).catch(() => {}),
        loc.click({ timeout: 5000 })
      ]);
      return true;
    }
  }

  // Strategy 2: DOM evaluate — find the element with an email in its text
  log("[AccountChooser] Attribute selectors missed; trying DOM evaluate click on email element...");
  const navPromise = page
    .waitForNavigation({ waitUntil: GOOGLE_NAV_AFTER_CLICK_WAIT, timeout: GOOGLE_NAV_AFTER_CLICK_TIMEOUT_MS })
    .catch(() => {});
  const clicked = await clickAccountViaDomEval(page, emailTrim);
  if (clicked) {
    log("[AccountChooser] DOM evaluate click fired — waiting for navigation...");
    await navPromise;
    return true;
  }

  // Strategy 3: first account row with an email — never "Use another account" / "Switch account"
  const textLoc = page
    .locator("li")
    .filter({ hasNotText: /use another account|switch account/i })
    .filter({ hasText: /@/ })
    .first();
  if (await textLoc.isVisible().catch(() => false)) {
    await logChooserElement(textLoc, "playwright_first_li_with_email");
    await Promise.all([
      page.waitForNavigation({ waitUntil: GOOGLE_NAV_AFTER_CLICK_WAIT, timeout: GOOGLE_NAV_AFTER_CLICK_TIMEOUT_MS }).catch(() => {}),
      textLoc.click({ timeout: 5000 })
    ]);
    return true;
  }

  log("[AccountChooser] Could not find any account to click.");
  return false;
}

/**
 * Full handler: if the page is on Google account chooser / myaccount,
 * select the account and navigate back to the meeting URL.
 * Returns true if the page ends up on meet.google.com.
 */
export async function handleAccountChooserAndReturn(
  page: Page,
  meetingUrl: string,
  opts?: AccountChooserOptions
): Promise<boolean> {
  const currentUrl = page.url();
  if (isOnMeet(currentUrl)) return true;
  if (!isOnAccountChooser(currentUrl)) return false;

  const workspaceEmail = opts?.workspaceEmail;

  log(`[AccountChooser] Page is on ${currentUrl}`);
  await debugStep(page, {
    action: "AccountChooser: detected",
    target: workspaceEmail
      ? `account card / Email=${workspaceEmail}`
      : "account card with email",
    detail: workspaceEmail ? { workspaceEmail } : undefined
  });

  if (new URL(currentUrl).hostname === "accounts.google.com") {
    try {
      const enhanced = accountChooserUrlWithHints(currentUrl, meetingUrl, workspaceEmail);
      if (enhanced !== currentUrl) {
        log(`[AccountChooser] Re-loading chooser with continue + Email hints...`);
        await page.goto(enhanced, {
          waitUntil: GOOGLE_PAGE_GOTO_WAIT,
          timeout: GOOGLE_NAV_AFTER_CLICK_TIMEOUT_MS
        });
        if (isOnMeet(page.url())) return true;
      }
    } catch {}

    await selectAccountOnChooser(page, workspaceEmail);
    await page.waitForTimeout(1000);
    await debugStep(page, { action: "AccountChooser: after account click", target: "redirect to Meet" });
    if (isOnMeet(page.url())) {
      log("[AccountChooser] Redirected to Meet after account selection.");
      return true;
    }
  }

  // Ended up on myaccount.google.com or elsewhere — navigate to Meet
  log(`[AccountChooser] After account selection, page is at ${page.url()}; going to Meet...`);
  await page.goto(meetingUrl, { waitUntil: GOOGLE_PAGE_GOTO_WAIT, timeout: 30000 }).catch(() => {});
  await page.waitForTimeout(1000);
  return isOnMeet(page.url());
}
