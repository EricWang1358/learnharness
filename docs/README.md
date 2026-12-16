# Documentation

## LearnHarness × DSH on Windows

- [在本地 Main 上试一节课](dsh-desktop-verification.md) · [安装与更新](dsh-windows-installer.md)
- [工作区、三种模式与后台助教](dsh-product-decisions.md) · [语音输入与本机模型](dsh-voice-studyhub.md)

The guides below cover the original LearnHarness workflows. The Windows Main build has its own model selection, workspace, and dictation settings.

## User guides

- [Getting started](getting-started.md) — connections, models, sessions, dictation, files, and notes imports.
- [Keyboard shortcuts](keyboard.md) — defaults, rebinding, and navigation.
- [Claude Code](claude-code.md) — use an installed CLI and troubleshoot its connection.
- [Custom and local models](custom-providers.md) — configure an OpenAI-compatible endpoint.
- [Context, caching, and costs](compaction-accounting.md) — understand the session meters and advanced cache preferences.
- [Learning-data skill](../skills/learnharness/SKILL.md) — a read-only guide and standalone readers for local learning records.

## Development and maintenance

- [Development](development.md) — setup, configuration, safe local work, debugging, and checks.
- [Plugin authoring](plugin-authoring.md) — public API, local installation, and [release packaging and catalog discovery](plugin-authoring.md#get-your-plugin-discovered).
- [Architecture](architecture.md) — runtime flows, storage, and integration boundaries.
- [Prompt composition](../src/agent/prompts/README.md) — source fragments and user overrides.
- [Tool-content recovery](tool-content-recovery.md) — display-only recovery of model-authored escaping defects.
- [Desktop builds and releases](desktop-release.md) — packaging, release gates, and updates.

## Teaching method

[The theory of learning and teaching](teaching-methodology.md) is the owner's theory underlying the teaching method. It is not a runtime specification or evidence of measured learning outcomes.

## History

[Archived design documents](archive/README.md) preserve earlier plans and decisions. They are not current specifications or instructions for development.

## About these docs

These guides follow the repository source. For a particular installed release, use the documentation at its Git tag and its release notes. Archived plans are historical; unmerged proposals are not documented as available features.
