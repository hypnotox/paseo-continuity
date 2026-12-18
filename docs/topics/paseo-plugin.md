---
type: Project Topic
title: Paseo plugin
description: How the Paseo plugin gives agents compact_session and handoff_session, runs them after the requesting turn, approves its own tools, publishes per-agent status files, and shows counts, delivery problems and context history for a session; read before changing the plugin entry, server/, or the agent-facing wording.
paths:
  - "index.server.ts"
  - "paseo-plugin.json"
  - "server/**"
  - "shared/guidance.ts"
  - "shared/status.ts"
  - "shared/inserted-context.ts"
  - "shared/session-stats.ts"
  - "shared/stats-contract.ts"
  - "index.client.tsx"
  - "client/**"
  - "shared/history.ts"
  - "scripts/bundle.ts"
  - "tsconfig.frame.json"
  - "tests/chart.test.ts"
---

# Paseo plugin

The repository root is a Paseo plugin (`paseo-plugin.json`, `index.server.ts`, and `index.client.tsx`) compiled directly by Paseo; it requires Paseo 0.20.3 or newer for composer pill items and the timeline's message projection the turn counter reads. Architecture and rationale live in [actions in one Paseo plugin, sensing per harness](../decisions/actions-in-paseo-sensing-per-harness.md) and [turn-end actions through Paseo's queue](../decisions/turn-end-actions-through-paseo-queue.md).

## Bundler constraints

- Paseo accepts only `index.server.ts`, `index.client.ts(x)`, and modules under `server/`, `client/`, and `shared/`. The client bundle runs inside the Paseo app with React supplied by Paseo; `react` and `@types/react` are development dependencies for type checks only. `shared/` may not import Node built-ins because Paseo compiles it as shared code; sensing hooks import `shared/` too.
- On a clean Git install (no `node_modules`), Paseo's bundler resolves only `@getpaseo/plugin/*` and `zod`, rejecting even `import type` from `@getpaseo/client` or `@getpaseo/protocol/*`. Derive needed Paseo types from `@getpaseo/plugin/server` in `server/paseo-types.ts`. Biome enforces both import boundaries.
- `scripts/bundle.ts` builds the dialog's typed browser entry `client/dialog/page.ts` into `client/dialog/script.generated.ts`, a string that Paseo imports into the frame's static HTML. Run `npm run bundle` after editing it or its imports. Keep live values out of the HTML. The browser code has a separate DOM typecheck in `tsconfig.frame.json`.
- The `@getpaseo/plugin` dev dependency can be newer than the minimum Paseo version in `paseo-plugin.json`, so type checks do not catch an API the minimum lacks; treat such fields as optional and keep a fallback.

## Compaction

`agent.open.before` attaches `compact_session` and `handoff_session` and appends guidance from `shared/guidance.ts` on interactive opens across all five providers.

Behavior of `/compact <instructions>` through Paseo (established with Paseo 0.19.3, Claude Code 2.1.339, Antigravity 1.5.26, OpenCode 2.4.5, Codex 0.174.0, omp 19.4.9):

| Provider | Paseo mechanism | Instructions honored | Queued behind running turn |
|---|---|---|---|
| Claude Code | Passes `/compact <instructions>` natively | Yes | Yes (own turn) |
| Antigravity | Passes `/compact <instructions>` over ACP | Yes | Yes (own turn; timeline shows reply) |
| OpenCode | Calls session compaction API | No (dropped) | Yes (own turn) |
| Codex | Calls `thread/compact/start` out of band | No (dropped) | No (cancels active turn; breaks queue) |
| omp | Calls `runtimeSession.compact(instructions)` out of band | Yes | No (aborts active turn; runs under foreground mutation lock with no turn events) |

Codex still accepts only `threadId` for `thread/compact/start` (0.178.0 generated app-server schema and Paseo 0.21.5 provider source). `agent.open.before` selects a strict tool schema per provider. Every harness requires `afterCompactMessage` for the follow-up. Only Claude Code, Antigravity and omp accept optional `instructions` to guide the summary. Keep the two strings separate.

### Standard queued path (Claude Code, Antigravity, OpenCode)

- `compact_session` records the pending action (the `/compact` message ID and resume notes) in plugin metadata under `paseo-continuity`, then queues `/compact <instructions>` tagged with a `paseo-continuity-` message ID (`server/compaction.ts`). Paseo delivers it after the turn ends, behind user messages queued earlier.
- `agent.turn.after` settles the entry in the agent's `AgentWork` chain. While `/compact` is still queued, a stop that left the queue held withdraws it; cancellations that release the queue (such as an interrupting message) let compaction run.
- Match the command's `messageId` or `clientMessageId` in the timeline to the turn that ended. Paseo can dispatch queued work before reporting the previous turn's end. Earlier and later turn ends must leave the action intact.
- When that turn ends without cancellation, queue the resume notes even if tools ran, a peer sent a message, the model resumed work, or other turns are running or waiting. The follow-up gives newer user instructions priority and warns against repeating finished work.
- Antigravity's model often keeps working in the compaction turn, even when the instructions do not ask it to, yet in other runs (such as when its summary says to wait) it stops after compacting. Claude Code and OpenCode ended the turn after compacting in the runs checked. On Antigravity the compaction turn has no compaction item, sometimes an assistant reply, and its turn ID is `acp:<message id>`; the plugin relies on neither. (Established with Paseo 0.20.3, Antigravity 1.5.27, Claude Code 2.1.340, and OpenCode 2.5.0 through an isolated daemon with throwaway agents.)
- Failed compactions still report completed turns on Claude Code and Antigravity, so the continue message is neutral and tells the agent how to tell whether compaction ran.
- The action stays live until delivery is resolved. A second request cannot overwrite the notes after the command leaves the queue. Entries from 0.1.0 (`messageIds`) are ignored because that version already queued both messages.

### After-turn path (`compactsOutOfBand`: Codex and omp)

Because Paseo runs `/compact` out of band on Codex and `omp` (`server/providers.ts`), `compact_session` records `compact-after-turn` with the resume notes and any summary instructions and waits (`server/after-turn-compaction.ts`):

1. When the requesting turn completes, the plugin waits for a quiet agent (idle + empty queue, confirmed twice) and sends `/compact` with `interrupt` (with `<instructions>` on `omp`, which honors them; bare `/compact` on Codex, which drops them).
2. **Codex (`compactsAsAutonomousTurn`):** Waits outside the agent's task chain up to 15 minutes for the compaction turn (reported by Paseo 0.19.3 with an `autonomous-` turn ID), then queues the continue message with the resume notes. The plugin recovers user text from turns canceled as `interrupted` in the gap before `/compact` arrives, flagging missing images. Other cancellation reasons or a held queue at interruption or before sending suppress continuation. Paseo 0.21.5’s Codex adapter can also report `interrupted` on Stop, and the queue holds only an existing inbox (from the installed provider and queue code). Without a visible stop signal, recovery takes precedence and may replay a stopped prompt. The plugin records interrupted turn IDs while waiting so it can recover the prompt text after a restart. A stopped compaction turn ends without a continue message.
3. **omp (foreground mutation lock):** Paseo's `omp` provider runs `runtimeSession.compact(instructions)` inside `AgentManager.runForegroundMutation` without emitting `agent.turn.after`. The plugin therefore queues the resume notes immediately outside the agent's task chain, and Paseo serializes it behind compaction. A user prompt arriving in the narrow gap before `/compact` is aborted by `omp` (which resumes interrupted turns itself) without timeline recovery; stopping a running compaction may still run an already-dispatched continue message.
4. **Cancellations (shared):** A stopped or interrupted requesting turn cancels compaction silently so it cannot start another turn. A message reaching the agent before it is quiet, a steered message (detected via last user message time), a failed requesting turn, or a failed `/compact` send cancels compaction with a notice. For a message queued during the requesting turn, Paseo has usually started its turn before `agent.turn.after`, so the notice follows the agent's answer.

### Delivery and recovery

- `server/delivery.ts` saves the text, stable ID and attempt before sending. Queued and dispatching items still belong to Paseo. Confirmation requires both absence from the queue and a matching transcript user message. A batched message can carry the ID in either field. Check older pages back to the attempt because `wholeTurns` extends the oldest row to a turn boundary and `limit` counts rows (Paseo 0.21.6 SQLite timeline source).
- Retry a rejected or interrupted send once with identical text and ID after checking both sources. Paseo 0.21.6 deduplicates queued IDs and completed receipts by agent and request fingerprint (message delivery and receipts source). Never repeat an accepted send on missing history alone. A held queue can mean Stop or a provider rejection. Leave the queue untouched. A stall, missing confirmation or persistent read error triggers a Paseo notification and an issue in metadata. Retry a rate-limited notification once.
- Live turns and restart recovery share `server/cancellations.ts`. Capture a hold immediately at interruption, retain each cancellation until its effects are saved, and match the original command even if it is now a resume delivery. The omp foreground send can dispatch before its reply. Keep the delivery slot until that reply is saved or the monitor confirms the transcript.
- `server/recovery.ts` serializes checks with turn hooks through `AgentWork`. After a plugin restart the first hook or subscription that supplies the Paseo API starts a scan. A command in the transcript that has stopped running can still get its follow-up after a grace period for late turn ends. Never replay a native command or infer permission to start a handoff. A Stop that occurred entirely while the plugin was down may be indistinguishable from completion.
- Verified on an isolated Paseo 0.21.6 daemon with scripted loopback model responses, Claude Code 2.1.352 and Codex 0.178.0. A peer message queued during compaction arrived with the follow-up in one Claude request and in a separate turn before it on Codex. Both showed the notes in the transcript and emptied the queue. Reloading during Codex compaction recovered the notes on the next plugin activity.

## Handoff

`handoff_session` (`server/handoff.ts`) replaces the agent with a fresh successor once the requesting turn finishes:

- **Preconditions:** Refuses while non-archived subagents exist (agents labeled `paseo.parent-agent-id` that are not closed, because archiving the parent archives or detaches them), while messages are queued, or while another action is live.
- **Pending state:** Records kickoff, requesting turn ID, and last user message time in `paseo-continuity` metadata, with a queue watcher already active. The request becomes executable only after confirming the entry and requesting turn. An unsuccessful confirmation withdraws the matching action and releases the watcher. Stale entries whose turn no longer runs are cleared with a notice.
- **Message cancellation:** A stopped or interrupted turn cancels the handoff silently. A queued message (caught by the watcher), steered message (moved last user message time at turn end), failed turn, or failed preflight cancels the handoff with a wrapped notice. Waiting messages stay untouched in Paseo's queue and the notice is queued behind them, because Paseo has no atomic queue edit and withdrawing to prepend risks dropping user prompts. Plugin messages are identified by the `paseo-continuity-` ID prefix (`server/pending.ts`).
- **Preparation** runs outside the 30-second turn hook. Wait for two quiet reads 250 ms apart within 10 seconds, recheck subagents, and create the successor without a prompt. Carry workspace, parent, title, background flag, provider, model, mode, thinking level and session stats. Record a timeline cursor and check the origin is still quiet. Only an unstarted successor can be rolled back if a prompt intervenes.
- **Takeover** uses `server/transfer.ts`. On the predecessor, persist the successor ID and a delivery record before sending a wrapped kickoff. A lost acknowledgement must never cause a new successor or a prompt telling the predecessor to continue. Confirm the kickoff through the queue and transcript, replace it with a retirement marker and recheck subagents and input before archiving. Retry archival once, then warn through Paseo.
- **Peer wakes** can reopen the predecessor. Read every row since the saved cursor. Only `agent_message` tool calls with the `paseo-agent-message:` prefix and event `message` count as peer input. Notifications share that prefix. Forward peer text using its original sender, optional server ID and message ID to the current successor. Skip a return to the sender. Save the source cursor after each successful send or skip because a retry after another handoff reaches a new recipient with separate receipts. Recheck for late input before archiving again. Preserve human input here and keep the original route for earlier agents. Ambiguous history and mixed input must never authorize archival.
- **Verification** on an isolated Paseo 0.21.6 daemon with Claude Code 2.1.352 and scripted responses covered two consecutive handoffs, a peer send to the first archived ID reaching the latest successor under the original sender, rearchival, and a human prompt reopening a predecessor. The turn hook cannot veto the first model call. Retired agents also get instructions at interactive open to leave peer traffic alone. There is no atomic archive-if-quiet operation.
- **Creation settings:** `agent.create.before` captures `systemPrompt`, `mcpServers`, and `toolPolicy` in metadata (`server/creation.ts`), because agent snapshots omit them. This copy is readable through the daemon API, including any credentials in MCP server definitions. Provider options and launch environment are not carried over.
- **Predecessor link:** `createSuccessor` sets the public metadata key `"paseo-continuity.predecessor"` to the immediate predecessor's agent ID (`origin.id`). Probing Paseo 0.19.3 with an isolated daemon and stub provider established that creation `metadata` on both `workspace.agents.create` and `agents.create` reaches `agent.create.before` (preserved by `recordCreation`), `agent.open.before` (`reason: "create"`), `agent.create.after`, and `agent.refresh()`. Creation still precedes acceptance of the kickoff. Other plugin metadata is internal.

## Turn actions and coordination

- `server/turn-action.ts` shares turn-end steps between handoff and after-turn compaction: recording and re-reading pending state, claiming at turn end, quiet checks, and queueing plugin notices.
- `AgentWork` (`server/agent-work.ts`) serializes per-agent tasks (requests, queue watchers, and turn ends, so parallel tool calls or a watcher and turn end cannot race) and dispatches turn ends to waiters. `agent.turn.after` notifies waiters synchronously outside the task chain before settling the action named in metadata.

## Permissions

Plugin tools reach agents through Paseo's injected MCP server (`paseo`)—or as native host tools on `omp`—so they require `daemon.tools.enabled`. Claude Code's `default` mode, Antigravity's `default` mode, Codex's `auto` mode, and `omp`'s `ask` mode prompt for them, each in its own request shape; `agent.permission.before` auto-approves this plugin's own tools via `ownToolApproval` (`server/permissions.ts`). Since Paseo 0.20, MCP tool requests from Claude Code, Antigravity, and Codex carry `request.mcp` (`{ server, tool }`), which decides when present. Antigravity's requests no longer match the older shape: they are named `paseo.<tool>` instead of `call_mcp_tool`, while `input` still holds `ServerName`, `ToolName`, and `Arguments` (established with Paseo 0.20.3 and Antigravity in `default` mode through an isolated daemon with throwaway agents: release 0.1.1 left `paseo.compact_session` waiting for approval). Requests without `request.mcp` (all on Paseo 0.19, and on 0.20 omp's host-tool questions and some Codex elicitations) fall back to each harness's own shape. On `omp`, host-tool approvals arrive as `kind: "question"` (`name: "OMP select"`, `metadata.extensionUiMethod: "select"`), where plain `{ behavior: "allow" }` is treated as denied—the response must supply `{ updatedInput: { answers: { [answerHeader]: "Approve Once" | "Approve" } } }`.

## Turn counter

Each agent's turn counter counts model steps, compactions, and handoffs since the last input and since its session started (`server/session-stats.ts`, `shared/session-stats.ts`). The sensing integrations count steps and compactions into counts files ([Sensing hooks](sensing.md#activity-counts)); the plugin adds handoffs, input marks, and continuity. Rationale: [Turn counting in the sensing integrations](../decisions/turn-counting-in-sensing-integrations.md).

- **State:** Metadata key `paseo-continuity.stats` holds the owner agent ID, counts carried from predecessors (session and since input), and the last input mark: its time and, once known, the counts files' totals at that time. Since-input counts place each occurrence by its time while the counts file keeps the times around the mark (the latest 64), so occurrences a hook counts late still land on the right side; the tracker saves the totals on every counts change, watched or not, and they take over afterwards. A mark only moves forward, since `agent.turn.before` does not wait and two turns' hooks can finish out of order.
- **Input:** `agent.turn.before` reads the latest whole turn and, if the hook was delayed and its turn is missing, the previous one. Paseo's `limit` counts rows before expansion to the oldest touched turn. Report timeline errors through the hook. Paseo 0.20.3 shows a person's text as a `user_message` and delivers agent messages, notifications (`agent_finished`, `agent_errored`, `agent_needs_permission`, `agent_closed`), schedules (`heartbeat`), and change request updates as completed tool calls with `paseo-agent-message:`, `paseo-system:`, or `paseo-change-request:` call IDs; an agent message names its sender in `agentMessage.sender.id`. A turn resets the counter when its leading delivered items, before the model's first output, include a `user_message` without the `paseo-continuity-` ID prefix or an `agent_message` from the agent's parent. Messages steered into a running turn never start one; a message that arrives after the agent settled starts a new turn and resets. The leading items are in the timeline when `agent.turn.before` runs (established with Paseo 0.20.3 and Claude Code 2.1.340 through an isolated daemon with throwaway agents).
- **Sessions:** A handoff successor is created with the predecessor's view as carried counts plus one handoff, owned by the predecessor; the successor adopts stats whose owner matches its `paseo-continuity.predecessor` and rewrites the owner. Stats with any other owner, such as metadata copied into a new agent, start a new session. Paseo's fork builds a prompt for a new agent rather than copying the agent.
- **Counts files:** Named by agent ID, or `opencode-<session id>` for OpenCode agents from `persistence.sessionId` (Paseo 0.20.3 reports Codex's thread ID, OpenCode's `ses_…` session ID, and Claude Code's session ID there; Antigravity's is a wrapped plugin value). The tracker watches the counts directory and removes an agent's counts when it is archived or removed, not when it closes, since a closed agent can resume. Files of agents archived while the plugin was not running, or written by a hook after the archive, stay behind; they are small and nothing reads them.
- **History:** A successor inherits the list of predecessor history file names and handoff times in `paseo-continuity.stats`. Use the latest handoff snapshot for the OpenCode session ID even if the agent feed is behind. Carry known totals and history if saving the predecessor's input mark fails. Ignore samples after the cutoff so an agent reopening later cannot alter the successor's graph. Missing history leaves a handoff marker. The modal's `session-history` subscription reads [sensed history](sensing.md#context-history) in order, sends batches of up to 512 rows, then follows the current file from the last complete line. Earlier segments are read only once per subscription.
- **Subscription:** `session-stats` (`shared/stats-contract.ts`) pushes the first available view for an agent, then changes only. A missing OpenCode session ID or unreadable counts file preserves the last good counts and saved input totals. Before the first successful read, a successor can still show inherited counts. A handoff in that interval carries the known lower bound from predecessors and saved input totals. Pending actions and problems are visible even before the first counts. Raw window usage from Paseo is a fallback when counts are unavailable and does not establish a pressure level.
- The composer pill displays since-input counts as `12t · 1c · 0h` once the session exceeds one turn or has a compaction or handoff. A pending action, alert, or fallback window reading can surface it earlier. Keep it accessible when input resets the count.
- Pressing the pill opens Paseo's `Modal`. The client mounts the history subscription only after the sandboxed `HtmlFrame` has registered its message listener. A frame reload starts a fresh subscription and changing agents remounts the pill. Send theme and stats separately from history. The frame reports visible height because automatic sizing can include collapsed content. It relays Escape because key events stay inside it.
- `client/dialog/chart.ts` orders the readings by time. Only readings strictly after the last compaction or handoff can represent current pressure. Unknown limits switch the graph to tokens. Tap, hover and arrow keys inspect individual readings.
- In the Paseo 0.21.6 web client in Chromium, an isolated daemon with throwaway Codex agents and scripted model responses showed a handoff carrying history and counts. Additional synthetic histories exercised both themes, narrow layouts, live appends, empty data and delayed readings across a reset.
- **Live check:** Established end to end with Paseo 0.20.3 and Claude Code 2.1.340 on an isolated daemon, plugin installed from a clean copy, throwaway agent, and project-level sensing hooks: sequential steps, reset on a new message, a manual `/compact` (counted at the next hook, placed before the input), `compact_session` with its continue message (no reset), and a handoff (successor adopts carried counts plus one handoff; the predecessor's counts file is removed on archive).

## Agent feed

`AgentFeed` (`server/agent-feed.ts`) holds the one agent-list subscription and fans updates out to the status publisher and the turn counter. The first hook call or subscription handler starts it, since only those receive the Paseo API. Concurrent calls share an in-flight start. A failed start retries on the next call. The feed subscribes with background agents included and follows each page of the directory (200 entries per page in Paseo 0.21.6, from the server source). Live updates and removals take precedence over later pages.

## Status files

- Follows agent updates through the agent feed and writes `~/.cache/paseo-continuity/agents/<agent id>.json` for every interactively opened agent (`server/status-publisher.ts`, `server/status-store.ts`).
- Writes `{ agentId }` immediately at session open—before Paseo reports any usage—so hooks know the continuity tools are present from the first tool call. Adds `usage` (used tokens, window size, timestamp) only when usage changes, avoiding noise from unrelated snapshot updates.
- Paseo keeps `lastUsage` in memory only (empty after daemon restart). Paseo 0.20.3 updates it on Claude Code at each request's `message_start` and `message_delta`, on Codex per response, on OpenCode per step, on Antigravity on ACP `usage_update`, and on `omp` from a poller during turns (read from its provider adapters).
- Removes an agent's status file and sibling `<agent id>.*` hook state files on close or archive, and removes only the statuses this plugin instance published on plugin stop so another daemon sharing `HOME` keeps its files. Writes and removals serialize per agent via atomic temp-file renames. The path ignores `XDG_CACHE_HOME` so the daemon and harness processes always agree.

## Verifying changes

- **Unit tests:** Cover wording, permission matching, pending metadata, creation capture, queued compaction (against a fake timeline), handoff, after-turn compaction (Codex and omp) against fake handles (`tests/fake-agent.ts`), status publisher, agent feed, status store, session stats, turn input classification, the stats tracker, and the counts store.
- **Live Paseo checks:** Run an isolated daemon (`paseo daemon run --home <tmp>` with a throwaway port, `pluginsEnabled: true`, `daemon.tools.enabled: true`, and `agents.providers.omp.enabled: true` when testing `omp`), install the plugin with `paseo plugin install <git-url-or-path>`, and use throwaway agents. Release and acceptance checks must install from a clean Git clone without `node_modules`, because installing a checkout with `node_modules` present masks Paseo bundler resolution failures. Unset `PASEO_AGENT_ID`, `PASEO_WORKSPACE_ID`, `PASEO_AGENT_CWD`, and `PASEO_HOME` when running inside Paseo.
- **Antigravity caveat:** Antigravity agents started by any daemon write tool schemas into `~/.gemini/antigravity-cli/mcp/paseo/` (or `$ANTIGRAVITY_APP_DATA_DIR/mcp/paseo/` when set); remove probe-only files afterwards.
- **Turn counter checks:** Include a stretch with no subscriber (no pill open, no RPC observer), since an attached observer keeps the view path running and can hide state that is only maintained there.
- **Parent/systemPrompt tests:** Use `@getpaseo/client` over WebSocket to create agents with a parent and custom system prompt (the CLI does not expose those flags).
