# Agent guide

`paseo-continuity` lets coding agents in long sessions sense context pressure and compact or hand off at a safe point. One Paseo plugin performs compaction and handoff across harnesses, and small per-harness hooks sense context usage. Targets, in priority order: Claude Code and Antigravity, then OpenCode, then Codex; omp is out of scope. The project is in early design: the direction is agreed, the architecture is open, and nothing is implemented yet. [The continuity intent](docs/changes/continuity/intent.md) holds the agreed direction and open questions. Own correctness across the target harnesses and contributor guidance as well as the immediate change.

## Repository rules

- Probe and verify harness and Paseo behavior only with throwaway agents and a throwaway `HOME`, or with configuration inside a throwaway project directory, never this repository: configuration here loads into every session the user opens in it. Do not change anyone's live harness or Paseo configuration, or install a plugin or hook into it, without the user's approval.
- Paseo test agents are visible to the user: tell the user before creating them, and archive them when the probe ends.
- Never commit credentials, tokens, session data, or machine-specific absolute paths.
- Docs describe how a harness or Paseo behaves in general, including version requirements, the version and method a behavior was established with, and what is not established. Do not record anyone's local setup, paths, or run logs.
- Preserve unrelated work. Use Conventional Commits with one concern per commit, through ordinary local `git commit` with the existing Git identity and signing configuration.

## Workflow

This repository uses the AWF workflow skills (or `./awf docs <page>` when native skills are unavailable): at the start of work, run `./awf resolve` for the paths you work on and read every returned topic; load applicable `awf-*` skills as work enters their scope—including `awf-completion` for every change to tracked files, even small fixes. When authoring Markdown under `docs/`, follow `./awf docs knowledge`.

Use installed `agentic-*` skills according to their descriptions for shared engineering methods; that doctrine stays at its [canonical source](https://github.com/hypnotox/agentic-skills) and is not duplicated here.

Edit `AGENTS.md` and `CLAUDE.md` directly; they are author-owned (`./awf docs agents`).

## Commands and gates

- `npm install`: development dependencies only; there is no lockfile. Development needs Node 22.12 or newer.
- `npm run check`: formatting, lint, types, dead code, and tests. `npm run format` applies formatting and import order. Use `npx vitest run <file>` for narrow feedback while editing.
- `./awf check`: validate the `docs/` knowledge bundle, topic selectors, and generated outputs. After changing the AWF version, run `./awf render` first to refresh the fixed AWF skills and launch infrastructure; rendering never rewrites agent guides or topics.

Before committing, review the full diff, stage the complete change, then run `npm run check` and `./awf check`. AWF checks the working tree, not an isolated staged snapshot.

## References

- [README.md](README.md): user-facing behavior, once implemented.
- `docs/topics/`: current path-routed project knowledge.
- `docs/decisions/`: enduring decision records.
- `docs/changes/` and `docs/plans/`: working definitions and plans for changes in progress.
