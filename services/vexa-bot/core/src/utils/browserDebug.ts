import * as fs from "fs";
import * as path from "path";
import type { Frame, Locator, Page } from "playwright";

function debugLog(message: string): void {
  console.log(`[BotCore] ${message}`);
}

const SEPARATOR = "═".repeat(60);

let stepCounter = 0;
let currentJoinStep = "join: start";

export function isBotDebugEnabled(): boolean {
  const v = process.env.VEXA_BOT_DEBUG;
  return v === "1" || (v || "").toLowerCase() === "true";
}

/** Directory inside the container where debug screenshots are written. */
export function botScreenshotDir(): string {
  return process.env.VEXA_BOT_DEBUG_DIR || "/tmp/vexa-bot-debug";
}

export function setJoinStep(step: string): void {
  currentJoinStep = step;
}

export function getJoinStep(): string {
  return currentJoinStep;
}

function slugifyLabel(label: string): string {
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "")
    .slice(0, 64);
}

async function writeScreenshot(page: Page, filePath: string): Promise<string | null> {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: filePath, fullPage: true });
    return filePath;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    debugLog(`Screenshot failed (${filePath}): ${msg}`);
    return null;
  }
}

/** Checkpoint screenshot when VEXA_BOT_DEBUG=1. */
export async function takeCheckpointScreenshot(page: Page, label: string): Promise<string | null> {
  if (!isBotDebugEnabled()) return null;
  const filePath = path.join(botScreenshotDir(), `bot-checkpoint-${slugifyLabel(label)}.png`);
  const written = await writeScreenshot(page, filePath);
  if (written) {
    debugLog(`Screenshot: ${written}`);
  }
  return written;
}

/** Failure screenshot — always attempted so join/login failures leave a visual trace. */
export async function takeFailureScreenshot(page: Page, label: string): Promise<string | null> {
  const filePath = path.join(botScreenshotDir(), `bot-failure-${slugifyLabel(label)}.png`);
  const written = await writeScreenshot(page, filePath);
  if (written) {
    debugLog(`Failure screenshot: ${written}`);
  }
  return written;
}

export type JoinFailureDetails = {
  step: string;
  selector: string;
  url: string;
  screenshotPath?: string | null;
  detail?: string;
};

export class BotJoinFailureError extends Error {
  readonly failure: JoinFailureDetails;

  constructor(message: string, failure: JoinFailureDetails) {
    super(message);
    this.name = "BotJoinFailureError";
    this.failure = failure;
  }
}

function pageUrl(page: Page): string {
  try {
    return page.url();
  } catch {
    return "(unavailable)";
  }
}

/** Log step/selector/url and throw — used when join or login cannot find a control. */
export async function failJoinStep(
  page: Page,
  step: string,
  selector: string,
  detail?: string
): Promise<never> {
  setJoinStep(step);
  const url = pageUrl(page);
  const screenshotPath = await takeFailureScreenshot(page, step);

  const lines = [
    SEPARATOR,
    "JOIN FAILURE",
    `Step:       ${step}`,
    `Selector:   ${selector}`,
    `URL:        ${url}`
  ];
  if (detail) {
    lines.push(`Detail:     ${detail}`);
  }
  if (screenshotPath) {
    lines.push(`Screenshot: ${screenshotPath}`);
  }
  lines.push(SEPARATOR);

  for (const line of lines) {
    debugLog(line);
  }

  throw new BotJoinFailureError(lines.join("\n"), {
    step,
    selector,
    url,
    screenshotPath,
    detail
  });
}

/** Emit structured join-failure lines from a caught error (idempotent). */
export function logJoinFailureSummary(error: unknown): void {
  if (error instanceof BotJoinFailureError) {
    for (const line of error.message.split("\n")) {
      debugLog(line);
    }
    return;
  }
  if (error instanceof Error && error.message.includes("JOIN FAILURE")) {
    for (const line of error.message.split("\n")) {
      debugLog(line);
    }
  }
}

export type DebugStepOptions = {
  /** Short label for this step, e.g. "Okta: fill password" */
  action: string;
  /** What element / selector the bot is looking for or interacting with */
  target?: string;
  /** Extra key-value pairs to include in the block */
  detail?: Record<string, string>;
};

/**
 * Structured debug block emitted for every significant page interaction.
 *
 * Enable with VEXA_BOT_DEBUG=1.  Output looks like:
 *
 *   ═══════════════════════════════════════════════════
 *   STEP 3 │ Okta: fill password
 *   URL:        https://sso.example.com/login/…
 *   Target:     input[type="password"]
 *   Screenshot: /tmp/vexa-bot-debug/step-003-okta-fill-password.png
 *   ═══════════════════════════════════════════════════
 *
 * Always returns the screenshot path (or null).
 */
export async function debugStep(page: Page, opts: DebugStepOptions): Promise<string | null> {
  if (!isBotDebugEnabled()) return null;

  setJoinStep(opts.action);
  stepCounter++;
  const num = stepCounter;

  const url = pageUrl(page);

  const lines: string[] = [
    SEPARATOR,
    `STEP ${num} │ ${opts.action}`,
    `URL:        ${url}`
  ];

  if (opts.target) {
    lines.push(`Target:     ${opts.target}`);
  }

  if (opts.detail) {
    for (const [k, v] of Object.entries(opts.detail)) {
      lines.push(`${k}:${" ".repeat(Math.max(1, 12 - k.length))}${v}`);
    }
  }

  let screenshotPath: string | null = null;
  try {
    const dir = botScreenshotDir();
    fs.mkdirSync(dir, { recursive: true });
    const slug = opts.action
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "")
      .slice(0, 50);
    screenshotPath = path.join(dir, `step-${String(num).padStart(3, "0")}-${slug}.png`);
    await page.screenshot({ path: screenshotPath, fullPage: true });
  } catch (e) {
    screenshotPath = `(failed: ${e instanceof Error ? e.message : String(e)})`;
  }
  lines.push(`Screenshot: ${screenshotPath}`);
  lines.push(SEPARATOR);

  for (const l of lines) {
    debugLog(l);
  }

  return typeof screenshotPath === "string" && !screenshotPath.startsWith("(") ? screenshotPath : null;
}

/** Visible inputs + buttons collected from a single frame (same-origin only). */
export type AuthFrameDomDigest = {
  frameIndex: number;
  url: string;
  skipReason?: string;
  visibleInputs: Array<{
    type: string;
    name: string;
    id: string;
    autocomplete: string;
    placeholder: string;
  }>;
  submitLikeLabels: string[];
};

export type AuthDomSummary = {
  guessedStep: string;
  frames: AuthFrameDomDigest[];
};

export type PageDiagnostics = {
  url: string;
  title: string;
  frameUrls: string[];
  screenshotPath: string | null;
  auth_dom: AuthDomSummary;
};

type EvaluateDigest = {
  visibleInputs: AuthFrameDomDigest["visibleInputs"];
  submitLikeLabels: string[];
};

async function collectAuthDomFromFrame(frame: Frame, frameIndex: number): Promise<AuthFrameDomDigest> {
  let url = "";
  try {
    url = frame.url();
  } catch {
    url = "(unavailable)";
  }

  try {
    const data = await frame.evaluate((): EvaluateDigest => {
      function visible(el: HTMLElement): boolean {
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) {
          return false;
        }
        const r = el.getBoundingClientRect();
        return r.width > 1 && r.height > 1;
      }

      const visibleInputs: EvaluateDigest["visibleInputs"] = [];
      document.querySelectorAll("input").forEach((node) => {
        const el = node as HTMLInputElement;
        if (el.type === "hidden" || !visible(el)) return;
        visibleInputs.push({
          type: el.type || "",
          name: el.name || "",
          id: el.id || "",
          autocomplete: el.autocomplete || "",
          placeholder: (el.placeholder || "").slice(0, 48)
        });
      });

      const submitLikeLabels: string[] = [];
      const candidates = document.querySelectorAll(
        "button, input[type='submit'], input[type='button'], [role='button']"
      );
      candidates.forEach((node) => {
        if (!visible(node as HTMLElement) || submitLikeLabels.length >= 14) return;
        const el = node as HTMLElement;
        const input = node as HTMLInputElement;
        const text = (el.innerText || input.value || el.getAttribute("aria-label") || "")
          .trim()
          .replace(/\s+/g, " ")
          .slice(0, 72);
        if (text) submitLikeLabels.push(text);
      });

      return { visibleInputs, submitLikeLabels };
    });

    return { frameIndex, url, visibleInputs: data.visibleInputs, submitLikeLabels: data.submitLikeLabels };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      frameIndex,
      url,
      skipReason: `evaluate failed (${msg})`,
      visibleInputs: [],
      submitLikeLabels: []
    };
  }
}

function guessAuthStep(frames: AuthFrameDomDigest[], mainUrl: string): string {
  const inputs = frames.flatMap((f) => f.visibleInputs);
  const hasPasscode = inputs.some(
    (i) =>
      /passcode|otp|totp|verify|challenge/i.test(i.name) ||
      i.autocomplete === "one-time-code"
  );
  if (hasPasscode) return "mfa_totp_or_okta_verify";

  const hasPassword = inputs.some((i) => i.type === "password");
  if (hasPassword) return "password";

  const hasUserId = inputs.some(
    (i) => i.name === "identifier" || i.type === "email" || /user|login|username/i.test(i.name)
  );
  if (hasUserId) return "username_or_identifier";

  if (/\/sso\/saml/i.test(mainUrl) || frames.some((f) => /\/sso\/saml/i.test(f.url))) {
    return "saml_bootstrap_no_password_visible (auto-post form, push, or alternate UI)";
  }

  if (inputs.length === 0) {
    return "no_visible_inputs (captcha, interstitial, redirect, or cross-origin content)";
  }

  return "unknown_form";
}

export async function logAuthDomSummary(page: Page, context: string): Promise<AuthDomSummary> {
  const frames = page.frames();
  const digests: AuthFrameDomDigest[] = [];
  for (let i = 0; i < frames.length; i++) {
    digests.push(await collectAuthDomFromFrame(frames[i]!, i));
  }

  const mainUrl = (() => {
    try {
      return page.url();
    } catch {
      return "";
    }
  })();

  const guessedStep = guessAuthStep(digests, mainUrl);

  debugLog(`[Debug:${context}] auth_guessed_step=${guessedStep}`);
  for (const f of digests) {
    if (f.skipReason) {
      debugLog(`[Debug:${context}] frame[${f.frameIndex}] dom=${f.skipReason}`);
      continue;
    }
    const inputSummary =
      f.visibleInputs.length === 0
        ? "(none)"
        : f.visibleInputs
            .map((i) => `${i.type}|name=${i.name}|id=${i.id}|ac=${i.autocomplete}`)
            .join(" ; ");
    debugLog(`[Debug:${context}] frame[${f.frameIndex}] inputs=${inputSummary}`);
    if (f.submitLikeLabels.length > 0) {
      debugLog(
        `[Debug:${context}] frame[${f.frameIndex}] buttons=${f.submitLikeLabels.join(" | ")}`
      );
    }
  }

  return { guessedStep, frames: digests };
}

/**
 * Logs URL, title, frame URLs, and optionally writes a full-page screenshot.
 * Set VEXA_BOT_DEBUG_SCREENSHOTS=0 to skip writing PNG files (URLs still logged).
 */
export async function logPageDiagnostics(page: Page, context: string): Promise<PageDiagnostics> {
  const url = (() => {
    try {
      return page.url();
    } catch {
      return "(unavailable)";
    }
  })();

  let title = "";
  try {
    title = await page.title();
  } catch {
    title = "(unavailable)";
  }

  let frameUrls: string[] = [];
  try {
    frameUrls = page.frames().map((f) => {
      try {
        return f.url();
      } catch {
        return "(frame url unavailable)";
      }
    });
  } catch {
    frameUrls = ["(frames unavailable)"];
  }

  debugLog(`[Debug:${context}] url=${url}`);
  debugLog(`[Debug:${context}] title=${title}`);
  frameUrls.forEach((u, i) => debugLog(`[Debug:${context}] frame[${i}]=${u}`));

  let auth_dom: AuthDomSummary = { guessedStep: "(unavailable)", frames: [] };
  try {
    auth_dom = await logAuthDomSummary(page, context);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    debugLog(`[Debug:${context}] auth_dom collection failed: ${msg}`);
  }

  let screenshotPath: string | null = null;
  const screenshotsEnabled = process.env.VEXA_BOT_DEBUG_SCREENSHOTS !== "0";

  if (screenshotsEnabled) {
    const baseDir = botScreenshotDir();
    try {
      fs.mkdirSync(baseDir, { recursive: true });
      const safeContext = context.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
      screenshotPath = path.join(baseDir, `${safeContext}-${Date.now()}.png`);
      await page.screenshot({ path: screenshotPath, fullPage: true });
      debugLog(`[Debug:${context}] screenshot=${screenshotPath}`);
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      debugLog(`[Debug:${context}] screenshot failed: ${msg}`);
    }
  }

  return { url, title, frameUrls, screenshotPath, auth_dom };
}

/**
 * Log which element the Playwright join locator would use first (count + description).
 * Helps confirm we click Meet prejoin "Join now" / "Ask to join", not another control.
 */
export async function logResolvedMeetJoinTarget(
  page: Page,
  joinLoc: Locator,
  phase: string
): Promise<void> {
  try {
    const count = await joinLoc.count();
    const first = joinLoc.first();
    const desc = await first
      .evaluate((el: Element) => {
        const h = el as HTMLElement;
        return {
          tag: h.tagName,
          role: h.getAttribute("role") || "",
          aria: (h.getAttribute("aria-label") || "").slice(0, 120),
          text: (h.innerText || h.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120)
        };
      })
      .catch(() => ({ error: "evaluate failed" }));
    debugLog(`[MeetPrejoin:${phase}] join locator matches=${count} primary_target=${JSON.stringify(desc)}`);
  } catch (e: unknown) {
    debugLog(
      `[MeetPrejoin:${phase}] logResolvedMeetJoinTarget failed: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

/** Log visible controls whose text/label looks like Meet prejoin Join CTAs (debug stuck prejoin). */
export async function logMeetJoinButtonCandidates(page: Page, phase: string): Promise<void> {
  try {
    const rows = await page.evaluate(() => {
      const out: Array<{ text: string; aria: string; tag: string; w: number; h: number }> = [];
      document.querySelectorAll("button, [role='button']").forEach((node) => {
        const el = node as HTMLElement;
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return;
        const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 72);
        const aria = (el.getAttribute("aria-label") || "").trim().slice(0, 72);
        if (!/join now|ask to join|join meeting/i.test(text) && !/join now|ask to join|join meeting/i.test(aria)) {
          return;
        }
        out.push({ text, aria, tag: el.tagName, w: Math.round(r.width), h: Math.round(r.height) });
      });
      return out;
    });
    debugLog(`[MeetPrejoin:${phase}] join-like controls=${JSON.stringify(rows)}`);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    debugLog(`[MeetPrejoin:${phase}] join candidates failed: ${msg}`);
  }
}

/**
 * When VEXA_BOT_DEBUG_DOM=1 or true, write a JSON snapshot of visible buttons to VEXA_BOT_DEBUG_DIR.
 */
export async function writeMeetPrejoinDomDumpIfEnabled(page: Page, label: string): Promise<string | null> {
  const enabled =
    process.env.VEXA_BOT_DEBUG_DOM === "1" ||
    String(process.env.VEXA_BOT_DEBUG_DOM || "").toLowerCase() === "true";
  if (!enabled) return null;

  const baseDir = botScreenshotDir();
  try {
    fs.mkdirSync(baseDir, { recursive: true });
    const snapshot = await page.evaluate(() => {
      const rows: Array<Record<string, string | number>> = [];
      document.querySelectorAll("button, [role='button']").forEach((node) => {
        const el = node as HTMLElement;
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return;
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return;
        const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 120);
        rows.push({
          tag: el.tagName,
          text,
          aria: (el.getAttribute("aria-label") || "").slice(0, 120),
          role: el.getAttribute("role") || "",
          x: Math.round(r.x),
          y: Math.round(r.y),
          w: Math.round(r.width),
          h: Math.round(r.height)
        });
      });
      return { url: location.href, title: document.title, buttons: rows };
    });
    const safe = label.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
    const outPath = path.join(baseDir, `meet-prejoin-dom-${safe}-${Date.now()}.json`);
    fs.writeFileSync(outPath, JSON.stringify(snapshot, null, 2), "utf8");
    debugLog(`[MeetPrejoin] dom dump wrote ${outPath}`);
    return outPath;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    debugLog(`[MeetPrejoin] dom dump failed: ${msg}`);
    return null;
  }
}
