# paseo-continuity

> [!NOTE]
> This project is in early design. Nothing is implemented or installable yet; [the continuity intent](docs/changes/continuity/intent.md) describes the planned behavior and open questions.

Aims to keep coding agents working well through long sessions. An agent will see its context pressure as it rises and, at a safe point of its own choosing, compact its context or hand off to a fresh agent, then continue without the user stepping in.

It will work through [Paseo](https://paseo.sh), which drives the agents, with small per-harness hooks that measure context usage. Targets are **Claude Code** and **Antigravity**, then **OpenCode**, then **Codex**.

## Development

Development needs Node 22.12 or newer. Install the development dependencies and run the gate:

```bash
npm install
npm run check
```

[AGENTS.md](AGENTS.md) describes the repository rules and workflow.

## License

[AGPL-3.0-only](LICENSE). See [NOTICE](NOTICE).
