---
type: Upstream Report Draft
title: "Paseo report draft: /compact on Codex runs out of band and cancels the running turn"
description: Draft issue for Paseo about routing Codex's /compact through the out-of-band path, which cancels the running turn, overtakes queued messages, and holds the queue; filing it is the user's call, and the draft is retired once filed or declined.
---

# /compact on Codex runs out of band and cancels the running turn

**Versions:** Paseo 0.19.3 (`v0.19.3`), Codex CLI 0.174.0.

## What happens

`/compact` sent to a Codex agent with `activeTurnBehavior: "queue"` does not wait for the running turn. It starts compaction at once and:

- cancels the running turn;
- overtakes user messages queued before it;
- leaves the queue held, so those messages wait until another prompt arrives;
- fails a message queued behind it with `ActiveTurnNotSteerable`.

Sent while the agent is idle, it still cancels a user prompt that started a turn a moment earlier, and Codex does not run that prompt again. The user's message is lost apart from the timeline row.

On Claude Code, Antigravity, and OpenCode, a queued `/compact` waits for the turn to end and runs as its own turn.

## Reproduction

1. Start a Codex agent and give it a prompt that runs for a while, for example a shell command `sleep 20`.
2. While it runs, queue a user message, then queue `/compact` with `activeTurnBehavior: "queue"`.
3. The running turn ends `canceled`, compaction runs as an `autonomous-…` turn, and the queue stays held with the user message still in it.

For the idle case, send a prompt to an idle Codex agent and `/compact` about 100 ms later: the prompt's turn ends `canceled` ("interrupted") and is not rerun.

## Cause

`CodexAppServerAgentSession.tryHandleOutOfBand` (`packages/server/src/server/agent/providers/codex-app-server-agent.ts`) claims `/compact` next to `/goal`, and `agent-prompt.ts` runs every claimed prompt through `AgentManager.tryRunOutOfBand` before queuing. The out-of-band path is documented for side-effect commands that leave the foreground turn untouched, such as `/goal pause`. Codex's `thread/compact/start` is not one of them: it runs a compaction turn that cancels whatever turn is active.

## Suggested fix

Route Codex's `/compact` through the ordinary turn path, so that it queues and runs as its own turn as on the other providers, or claim it out of band only while the agent is idle with an empty queue. Separately, `/compact <instructions>` drops the instructions on Codex, because `thread/compact/start` takes none; documenting that would help callers.

## Context

paseo-continuity, a Paseo plugin that lets agents request compaction, works around this on Codex. It waits until the agent is idle with an empty queue, sends `/compact`, and sends again any user prompt that compaction canceled.
