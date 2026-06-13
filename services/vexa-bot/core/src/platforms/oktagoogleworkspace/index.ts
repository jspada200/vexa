import { Page } from "playwright";
import { BotConfig } from "../../types";
import { runMeetingFlow, PlatformStrategies } from "../shared/meetingFlow";
import { joinOktaGoogleWorkspaceMeeting } from "./join";
import { waitForGoogleMeetingAdmission, checkForGoogleAdmissionSilent } from "../googlemeet/admission";
import { startGoogleRecording } from "../googlemeet/recording";
import { prepareForRecording, leaveGoogleMeet } from "../googlemeet/leave";
import { startGoogleRemovalMonitor } from "../googlemeet/removal";

export async function handleOktaGoogleWorkspace(
  botConfig: BotConfig,
  page: Page,
  gracefulLeaveFunction: (
    page: Page | null,
    exitCode: number,
    reason: string,
    errorDetails?: any
  ) => Promise<void>
): Promise<void> {
  const strategies: PlatformStrategies = {
    join: async (page: Page | null, botConfig: BotConfig) => {
      await joinOktaGoogleWorkspaceMeeting(
        page as Page,
        botConfig.meetingUrl!,
        botConfig.botName,
        botConfig
      );
    },
    waitForAdmission: waitForGoogleMeetingAdmission as any,
    checkAdmissionSilent: checkForGoogleAdmissionSilent as any,
    prepare: prepareForRecording as any,
    startRecording: startGoogleRecording as any,
    startRemovalMonitor: startGoogleRemovalMonitor as any,
    leave: leaveGoogleMeet
  };

  await runMeetingFlow(
    "okta_google_workspace",
    botConfig,
    page,
    gracefulLeaveFunction,
    strategies
  );
}
