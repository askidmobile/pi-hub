import { execFile } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

/**
 * User notifications (stage 4 FR-322): a task became an orphan, a question waits too long.
 * Always a line in `logs/notify.log`; a desktop notification when the hub runs in the user's
 * desktop session (macOS Notification Center, Linux `notify-send` with a display). The text is
 * passed as an argument, never through a shell. A notification never breaks the hub.
 * Limitation (D-317): with the hub on a build-box the desktop notification shows there.
 */
export type NotifyKind = "orphaned" | "question_waiting";

export interface NotifyEvent {
  kind: NotifyKind;
  task_id: string;
  text: string;
}

export type DesktopNotify = (title: string, text: string) => void;

export class Notifier {
  constructor(
    private readonly logFile: string,
    private readonly desktop: DesktopNotify | null = defaultDesktop(),
  ) {}

  send(e: NotifyEvent): void {
    try {
      mkdirSync(dirname(this.logFile), { recursive: true });
      appendFileSync(this.logFile, `${JSON.stringify({ time: new Date().toISOString(), ...e })}\n`);
    } catch {
      // the log is best effort
    }
    try {
      this.desktop?.("pi-hub", e.text);
    } catch {
      // a missing notifier must never break the hub
    }
  }
}

/** The platform's desktop notification, or null when there is none to show it. */
export function defaultDesktop(
  platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): DesktopNotify | null {
  if (platform === "darwin") {
    return (title, text) => {
      // AppleScript string literals: escape backslashes and quotes; the script is one argv item.
      const q = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      execFile(
        "osascript",
        ["-e", `display notification ${q(text)} with title ${q(title)}`],
        () => {},
      );
    };
  }
  if (platform === "linux" && (env.DISPLAY || env.WAYLAND_DISPLAY)) {
    return (title, text) => {
      execFile("notify-send", [title, text], () => {});
    };
  }
  return null;
}
