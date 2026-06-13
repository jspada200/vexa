/** Platforms that use the same in-meeting Google Meet UI (selectors, WebRTC hooks). */
export function isGoogleMeetPlatform(platform: string): boolean {
  return platform === "google_meet" || platform === "okta_google_workspace";
}
