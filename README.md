# paseo-continuity

> [!NOTE]
> This project is under construction. The Paseo plugin, the Claude Code, Antigravity, and Codex sensing hooks, and the OpenCode sensing plugin work, but installation is not documented yet; [the continuity intent](docs/changes/continuity/intent.md) describes the planned behavior and open questions.

Aims to keep coding agents working well through long sessions. An agent will see its context pressure as it rises and, at a safe point of its own choosing, compact its context or hand off to a fresh agent, then continue without the user stepping in.

It will work through [Paseo](https://paseo.sh), which drives the agents, with small per-harness hooks that measure context usage. Targets are **Claude Code** and **Antigravity**, then **OpenCode**, then **Codex**.

## Configuration

The pressure levels default to medium at 60% of the context limit or 250k tokens, high at 70% or 400k, and critical at 85% or 500k, or once 32k tokens or fewer remain. The context limit is where the harness compacts on its own, read from its configuration (Claude Code's `autoCompactWindow` or `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, Antigravity's `AGY_CLI_AUTO_COMPACT_OVERRIDE`, OpenCode's `compaction.buffer` and `compaction.auto`, Codex's `model_auto_compact_token_limit` and `model_post_turn_compact_threshold_percent` in the user or system `config.toml`), or the window when that is smaller. Antigravity's server picks its own point when no override is set, which a hook cannot see, so the window stands in. Outside Paseo the Claude Code and Antigravity hooks do not know the window: Claude Code's default counts as 400k unless `CLAUDE_CODE_MAX_CONTEXT_TOKENS` says otherwise, so a model with a smaller window may compact before any notice. To trade cost against quality differently, set `PASEO_CONTINUITY_THRESHOLDS` in the harness's environment to JSON giving every level (for OpenCode, the environment its server starts in, which under Paseo is the Paseo daemon's), for example:

```json
{"medium":{"fraction":0.5,"tokens":200000},"high":{"fraction":0.65,"tokens":300000},"critical":{"fraction":0.8,"tokens":400000,"reserveTokens":40000}}
```

## Development

Development needs Node 22.18 or newer, which runs the TypeScript build script directly. Install the development dependencies and run the gate:

```bash
npm install
npm run check
```

[AGENTS.md](AGENTS.md) describes the repository rules and workflow.

## License

[AGPL-3.0-only](LICENSE). See [NOTICE](NOTICE).
