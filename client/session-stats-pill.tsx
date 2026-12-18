import { type PluginComposerPillItemProps, useSubscription } from "@getpaseo/plugin/client";
import {
  ComposerPill,
  HtmlFrame,
  type HtmlFrameHandle,
  Icon,
  Modal,
  StreamedText,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  compactNotation,
  type StatsView,
  spelledOut,
  worthShowing,
} from "../shared/session-stats.ts";
import { sessionHistorySubscription, sessionStatsSubscription } from "../shared/stats-contract.ts";
import type { Colors, DialogMessage } from "./dialog/messages.ts";
import { type FrameAttempt, fallbackText, frameAfterError } from "./dialog/status.ts";
import { dialogHtml } from "./dialog/template.ts";

type Send = (message: DialogMessage) => void;

function History({ agentId, send }: { agentId: string; send: Send }) {
  const stream = useSubscription(sessionHistorySubscription, { agentId }, (batch) =>
    send({ kind: "history", batch }),
  );
  useEffect(() => {
    if (stream.status === "error" || stream.status === "closed") send({ kind: "disconnected" });
  }, [stream.status, send]);
  return null;
}

interface DetailsProps {
  agentId: string;
  view: StatsView;
  colors: Colors;
  statsFailed: boolean;
  onClose(): void;
}

function Details({ agentId, view, colors, statsFailed, onClose }: DetailsProps) {
  const frame = useRef<HtmlFrameHandle>(null);
  const [ready, setReady] = useState(0);
  const [attempt, setAttempt] = useState<FrameAttempt>("first");
  const [height, setHeight] = useState(470);
  const send = useCallback<Send>((message) => frame.current?.postMessage(message), []);
  useEffect(() => {
    if (ready) send({ kind: "stats", view, colors, statsFailed });
  }, [ready, view, colors, statsFailed, send]);

  if (attempt === "failed")
    return <StreamedText phase="complete" text={fallbackText(view, statsFailed)} />;
  return (
    <>
      <HtmlFrame
        key={attempt}
        ref={frame}
        html={dialogHtml}
        autoHeight={false}
        height={height}
        scrollEnabled={false}
        onMessage={(message) => {
          if (message === "ready") setReady((n) => n + 1);
          else if (message === "close") onClose();
          else if (typeof message === "number" && Number.isFinite(message) && message > 0)
            setHeight(message);
        }}
        onError={({ type }) => setAttempt(frameAfterError(attempt, ready > 0, type))}
      />
      {ready > 0 && <History key={ready} agentId={agentId} send={send} />}
    </>
  );
}

function AgentPill({ agentId, theme }: PluginComposerPillItemProps) {
  const [view, setView] = useState<StatsView>();
  const [open, setOpen] = useState(false);
  const stats = useSubscription(sessionStatsSubscription, { agentId }, setView);
  if (!view || (!open && !worthShowing(view))) return null;
  const title = view.countsUnavailable ? "Session activity" : spelledOut(view.sinceInput);
  const label = view.countsUnavailable
    ? view.problem
      ? "Check session"
      : "Context"
    : compactNotation(view.sinceInput);
  return (
    <>
      <ComposerPill
        icon={view.problem ? "TriangleAlert" : view.operation ? "Clock" : "Repeat"}
        label={label}
        title={[title, view.problem ?? view.operation].filter(Boolean).join(" · ")}
        onPress={() => setOpen(true)}
      />
      <Modal
        title="Session activity"
        icon={<Icon name="Activity" size={18} color={theme.colors.foregroundMuted} />}
        open={open}
        onOpenChange={setOpen}
      >
        <Modal.Content>
          {open && (
            <Details
              agentId={agentId}
              view={view}
              colors={theme.colors}
              statsFailed={stats.status === "error" || stats.status === "closed"}
              onClose={() => setOpen(false)}
            />
          )}
        </Modal.Content>
      </Modal>
    </>
  );
}

/** Key the subscription and the open dialog together so changing agents cannot mix readings. */
export function SessionStatsPill(props: PluginComposerPillItemProps) {
  return <AgentPill key={props.agentId} {...props} />;
}
