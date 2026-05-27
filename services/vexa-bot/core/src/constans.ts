// User Agent for consistency - Updated to modern Chrome version for Google Meet compatibility
export const userAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36";

// Relaxed TLS validation for local/dev and self-signed backends (default on).
// Omitted for okta_google_workspace — use stock Chrome + mounted mkcert CA instead.
const sslCertificateRelaxationArgs = [
  "--ignore-certificate-errors",
  "--ignore-ssl-errors",
  "--ignore-certificate-errors-spki-list",
];

// Base browser launch arguments (shared across all modes)
const baseBrowserArgs = [
  "--incognito",
  "--no-sandbox",
  "--disable-setuid-sandbox",
  "--disable-features=IsolateOrigins,site-per-process",
  "--disable-infobars",
  "--disable-gpu",
  "--use-fake-ui-for-media-stream",
  "--use-file-for-fake-video-capture=/dev/null",
  // Omit --disable-web-security and --allow-running-insecure-content so auth / Meet
  // behave closer to stock Chrome (Same-Origin Policy, mixed content blocking).
  "--disable-features=VizDisplayCompositor",
  "--disable-site-isolation-trials"
];

export type GetBrowserArgsOptions = {
  /**
   * Default true. Set false for Google Workspace + Okta SAML flows: incognito partitions
   * storage and can prevent Google from committing account choice across accounts.google.com ↔ Meet
   * redirects within a single run (reported as account-chooser loops). Still a fresh context each
   * process — no cross-run profile reuse.
   */
  incognito?: boolean;
  /**
   * Default true. Set false for okta_google_workspace: rely on mounted mkcert CA and strict TLS
   * instead of --ignore-certificate-errors / --ignore-ssl-errors.
   */
  ignoreCertificateErrors?: boolean;
};

/**
 * Get browser launch arguments based on voice agent state.
 *
 * When voiceAgentEnabled is false (default):
 *   --use-file-for-fake-audio-capture=/dev/null  → silence as mic input
 *
 * When voiceAgentEnabled is true:
 *   Omit the fake-audio-capture flag so Chromium reads from PulseAudio default
 *   source (virtual_mic remap of tts_sink.monitor), allowing TTS audio into meeting.
 */
export function getBrowserArgs(
  voiceAgentEnabled: boolean = false,
  opts?: GetBrowserArgsOptions
): string[] {
  let args = [...baseBrowserArgs];
  if (opts?.incognito === false) {
    args = args.filter((a) => a !== "--incognito");
  }
  if (opts?.ignoreCertificateErrors) {
    args.push(...sslCertificateRelaxationArgs);
  }

  if (voiceAgentEnabled) {
    // Audio: Omit --use-file-for-fake-audio-capture so Chromium reads from
    // PulseAudio default source (virtual_mic → tts_sink.monitor).
    // This allows TTS audio played to tts_sink to enter the meeting as mic input.
    //
    // Video: Keep --use-file-for-fake-video-capture=/dev/null (from base args).
    // Our getUserMedia patch in the init script intercepts video requests and
    // returns a canvas stream. The replaceTrack in enableCamera() swaps the
    // WebRTC sender track for our canvas track.
    //
    // NOTE: Do NOT use --use-fake-device-for-media-stream here — it creates
    // Chromium-internal fake devices that bypass PulseAudio entirely,
    // preventing TTS audio from reaching the meeting.
  } else {
    // Silence mic input when voice agent is not active
    args.push("--use-file-for-fake-audio-capture=/dev/null");
  }

  return args;
}

// Default browser args for backward compatibility (voice agent disabled)
export const browserArgs = getBrowserArgs(false);
