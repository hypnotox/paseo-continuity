---
type: Project Topic
title: Paseo plugin
description: How the Paseo plugin gives agents compact_session and handoff_session, runs them after the requesting turn, approves its own tools, and publishes per-agent status files; read before changing the plugin entry, server/, or the agent-facing wording.
paths:
  - "index.server.ts"
  - "paseo-plugin.json"
  - "server/**"
  - "shared/guidance.ts"
  - "shared/status.ts"
  - "shared/inserted-context.ts"
---

# Paseo plugin

The repository root is a Paseo plugin: `paseo-plugin.json` and `index.server.ts`, which Paseo compiles itself. Paseo accepts only modules under `server/`, `client/`, and `shared/` from an entry, and `shared/` may not import Node built-ins; the sensing hooks import `shared/` too. Paseo resolves `@getpaseo/plugin/*` and `zod` at runtime; the repository has them as development dependencies for types and tests only. The architecture and its reasons are in [actions in one Paseo plugin, sensing per harness](../decisions/actions-in-paseo-sensing-per-harness.md) and [turn-end actions through Paseo's queue](../decisions/turn-end-actions-through-paseo-queue.md).

## Compaction

`agent.open.before` attaches `compact_session` and `handoff_session` and appends the system guidance from `shared/guidance.ts` for interactive opens, on every provider.

The tool records the pending action in the agent's plugin metadata under `paseo-continuity`, then queues `/compact <instructions>` and a continue message with its own message IDs. Paseo runs them after the turn ends, in order, each slash command as its own turn; user messages queued meanwhile keep their place. On OpenCode and Codex, whose compaction drops the instructions, the continue message repeats them. A failed compaction still ends its turn as completed on Claude Code and Antigravity, so the continue message tells the agent how to tell whether compaction ran instead of the plugin reporting it.

Codex runs `/compact` at once even when queued, cancelling the running turn (`compactsOutOfBand` in `server/providers.ts`), so on Codex the tool only records the request for its turn, with the instructions, as `compact-after-turn` (`server/codex-compaction.ts`). When that turn completes, the plugin waits for a quiet agent as a handoff does, sends `/compact` with `interrupt`, and waits up to 15 minutes for the compaction turn, which Paseo 0.19.3 reports with an `autonomous-` turn ID; then it queues the continue message with the instructions, also after the timeout. The wait runs outside the agent's task chain, so other work for the agent does not queue behind it. A user prompt that started a turn just before `/compact` ends `canceled` before the compaction turn starts, and Codex does not rerun it, so the plugin reads that turn's user messages from the timeline at once and appends their text after the continue notice; images are not sent again, and the notice says so. A message that reaches the agent before it is quiet, steered into the requesting turn (seen, as for a handoff, by the last user message time), or a stopped or failed requesting turn cancels the compaction with a notice, and so does a failed `/compact` send; Paseo has usually started a message queued during the requesting turn before the turn-end hook runs, so the notice then follows the agent's answer to it; a stopped compaction turn ends it without a continue message. A plugin restart during the wait loses the continue message.

The first `agent.turn.after` after the tool call belongs to the requesting turn; it clears the pending action. If a stop ended the turn, Paseo holds the queue and would run the messages after the user's next prompt, so the plugin withdraws them; the tool does the same if the stop arrives while it is still queuing. A cancellation that releases the queue, such as an interrupting message, lets the compaction run. A pending entry whose messages have left the queue is stale, because a restarted plugin can miss the turn end, and a new request replaces it.

## Handoff

`handoff_session` refuses while the agent has subagents that are not archived (agents labeled `paseo.parent-agent-id` with its ID that are not closed, because archiving the parent archives or detaches finished children too), while messages are queued for it, or while another action is live. Otherwise it records the kickoff, the running turn's ID, and the agent's last user message time in the same metadata entry, watches the agent's queue, and reads the entry back, refusing if a stop or a parallel `compact_session` call replaced it (`server/handoff.ts`). The entry is stale once that turn no longer runs; a turn end for another turn leaves a live entry alone and clears a stale one with a notice.

Any message that reaches the agent before the handoff runs cancels it, and the agent gets a wrapped notice saying why. A queued message cancels it at once through the queue watcher. A steered message enters the running turn without passing the queue, so the turn end compares the agent's last user message time with the recorded one. A stopped, interrupted, or failed turn cancels it too. Paseo's queue cannot insert ahead of an item, so when every waiting message is a plain user message the plugin withdraws them and sends them again, the first with the notice in front and attachments kept. Other senders' messages, queued provider switches, and a leading slash command would change on resend, so then the notice is queued after them. Paseo records the plugin's own sends as user messages, so the plugin tells its own queued messages apart by the `paseo-continuity-` ID prefix (`server/pending.ts`).

When the requesting turn completes, the plugin waits until the agent is idle with an empty queue on two reads 250 ms apart, because idle flickers at turn boundaries, and gives up after ten seconds. A new turn or a queued message in the meantime cancels the handoff. It then checks for subagents again, creates the successor without a prompt in the same workspace, under the same parent, with the same title, background flag, provider, model, mode, and thinking level (`successorSpec`), and confirms once more that the old agent is quiet; if a user prompt reached it meanwhile, it archives the successor and notifies the old agent. Otherwise it sends the wrapped kickoff and archives the old agent; if archiving fails, the old agent is told not to continue. This runs outside the `agent.turn.after` hook, which Paseo times out after 30 seconds.

## Turn actions

Handoff and Codex compaction are both actions that run when the turn that requested them ends, and share their steps (`server/turn-action.ts`): recording for the running turn and reading the entry back, claiming it at the turn end (an entry for another turn stays while that turn runs; a stale entry, a stopped turn, or a failed turn cancels the action), the quiet check, and notices that go in front of withdrawn plain user messages. `AgentWork` (`server/agent-work.ts`) runs each agent's tasks in order, so a queue watcher and the turn end cannot both act, and passes turn ends to tasks waiting for them. The `agent.turn.after` hook hands it every turn end first, synchronously and outside the task chain, because a waiting task holds the chain; it then settles only the kind of pending action the payload metadata names, and skips agents with none.

The successor gets the system prompt, MCP servers, and tool policy only from metadata the plugin stored in `agent.create.before` (`server/creation.ts`), because the agent snapshot does not expose them. Paseo already stores these settings in its own agent records; the metadata copy also makes them readable through the daemon API, including any credentials in MCP server definitions. Provider options and the creation environment are not carried over.

## Permissions

Plugin tools reach agents through Paseo's injected MCP server, so they need Paseo tools enabled (`daemon.tools.enabled`). Claude Code's default mode, Antigravity's default mode, and Codex's `auto` mode ask permission for them, each in its own request shape; `agent.permission.before` approves the plugin's own tools (`server/permissions.ts`).

## Status files

The plugin subscribes to agent updates with the first hook call, since only hooks receive the Paseo API, and writes `~/.cache/paseo-continuity/agents/<agent id>.json` for each agent whose interactive session was opened with the tools: at the open, with the agent ID alone, because a hook can run before Paseo reports any usage, then with `usage` (used tokens, window size, and the time it saw that usage). It writes usage only when it changes, because the snapshot's own update time also moves for unrelated activity. It removes the file when the agent closes or is archived, and the whole directory when the plugin stops, so a file's presence means the agent's session has the tools; it cannot tell whether Paseo tools are enabled. One agent's writes and removals run in order, each write through its own temporary file and a rename. The location ignores `XDG_CACHE_HOME` so the daemon and harness processes agree.

## Verifying changes

Unit tests cover the wording, permission matching, pending metadata, creation capture, the compaction request and settlement, the handoff coordinator, and the Codex compaction path against fake agent handles (`tests/fake-agent.ts`), the status publisher, and the status store. Behavior inside Paseo needs an isolated daemon (`paseo daemon run --home <tmp>` with its own `config.json` port, plugins enabled, and Paseo tools on), the plugin installed from the checkout with `paseo plugin install <path>`, and throwaway agents. Run the CLI with `PASEO_AGENT_ID`, `PASEO_WORKSPACE_ID`, `PASEO_AGENT_CWD`, and `PASEO_HOME` unset when the session itself runs inside Paseo, or it targets the caller's workspace. Antigravity agents started by any daemon write tool schemas into `~/.gemini/antigravity-cli/mcp/paseo/`; remove the files for tools the live daemon does not have afterwards. A script against the daemon's WebSocket with `@getpaseo/client` can create agents with a parent and a system prompt, which the CLI cannot.
