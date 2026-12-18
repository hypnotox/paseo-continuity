import type { HtmlFrameErrorEvent } from "@getpaseo/plugin/client/ui";
import { type StatsView, spelledOut } from "../../shared/session-stats.ts";

const reload = "Session updates paused. Reload Paseo to reconnect.";

export type FrameAttempt = "first" | "retry" | "failed";

/** Paseo web can report a missed load handshake as a navigation error under load. */
export function frameAfterError(
  attempt: Exclude<FrameAttempt, "failed">,
  ready: boolean,
  error: HtmlFrameErrorEvent["type"],
): FrameAttempt {
  if (attempt === "first" && !ready && (error === "navigation" || error === "load")) return "retry";
  return "failed";
}

/** The stats subscription lives with the composer. Only history restarts on dialog open. */
export function activityWarning(state: {
  statsFailed: boolean;
  historyFailed: boolean;
  partial: boolean;
}) {
  if (state.statsFailed) return reload;
  if (state.historyFailed) return "History updates paused. Reopen session activity to reconnect.";
  if (state.partial) return "Some earlier readings are unavailable.";
  return undefined;
}

/** Delivery warnings and counts must remain readable even when the frame fails. */
export function fallbackText(view: StatsView, statsFailed: boolean) {
  const lines = [view.problem ?? view.operation];
  if (!view.countsUnavailable) {
    lines.push(spelledOut(view.sinceInput), spelledOut(view.session, "session"));
  }
  lines.push(
    statsFailed ? reload : "The graph could not load. Close and reopen the dialog to retry.",
  );
  return lines.filter(Boolean).join("\n\n");
}
