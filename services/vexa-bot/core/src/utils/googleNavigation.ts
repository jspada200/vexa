/**
 * Google/Okta/Meet pages keep background requests open; `networkidle` often waits 30–60s+.
 * Use `load` plus selector waits in callers.
 */
export const GOOGLE_PAGE_GOTO_WAIT = "load" as const;
export const GOOGLE_PAGE_GOTO_TIMEOUT_MS = 45_000;
export const GOOGLE_NAV_AFTER_CLICK_WAIT = "load" as const;
export const GOOGLE_NAV_AFTER_CLICK_TIMEOUT_MS = 15_000;
