# codex-skills

Reusable Codex skills for VS Code and Codex CLI.

## Included skills

- `codex-history-reconcile`
  Repair missing Codex sidebar history after switching API key auth, ChatGPT account auth, or Copilot auth.

## Install

Copy the desired skill folder into:

- Windows: `%USERPROFILE%\\.codex\\skills\\`
- macOS/Linux: `~/.codex/skills/`

For example, install:

- `skills/codex-history-reconcile`

so it becomes:

- `~/.codex/skills/codex-history-reconcile`

## Requirements

`codex-history-reconcile` uses Node.js with `node:sqlite`.

- Recommended: Node.js 24+
- Also requires local Codex state files such as `.codex/state_5.sqlite`

Python is optional for this skill's normal runtime, but useful for validating skills with the Skill Creator tooling.

## Usage

Example prompt:

`Use $codex-history-reconcile to restore Codex history after I switched API key or login mode.`
