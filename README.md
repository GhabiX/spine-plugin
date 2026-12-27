# Spine for Pi & DeepSeek Harness

[![arXiv](https://img.shields.io/badge/arXiv-2610.37224-b31b1b.svg)](https://arxiv.org/abs/2610.37224) [![pi-spinejit](https://img.shields.io/npm/v/@spinejit/pi-spinejit?label=%40spinejit%2Fpi-spinejit)](https://www.npmjs.com/package/@spinejit/pi-spinejit) [![dsh-spinejit](https://img.shields.io/npm/v/@spinejit/dsh-spinejit?label=%40spinejit%2Fdsh-spinejit)](https://www.npmjs.com/package/@spinejit/dsh-spinejit) [![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

English | [简体中文](README.zh-CN.md)

**Your agent's context, shaped like its task.**

In long-horizon coding runs, agents need full details while a subtask is running, but only its conclusion once it is done. Flat-history harnesses hit three core challenges:

1. **Structural mismatch**: Real coding tasks are recursive trees of nested subtasks, while LLMs read one flat linear tape—keeping everything bloats context, and editing the middle breaks prompt/KV caching.
2. **Unmanaged implicit boundaries**: Agents already mark local scope in prose (*"First, I'll write a repro test to isolate the bug"*), but harnesses do not track or manage those boundaries—and compaction slices right across them.
3. **Context length vs. task lifecycle**: Global compaction fires on a fixed token threshold instead of local task state and lifecycle—dropping live facts an active parent task still needs and causing drift (while spawning subagents for sequential steps adds heavy cross-session context-resending overhead).

**Spine** makes a persistent task tree (**`SpineTree`**) the source of truth and compiles it into minimal effective LLM context before every call: sequential steps open and close locally (`Open`, `Close`, `Next`), independent branches scale out in parallel (`Spawn`), and finished subtasks fold into concise conclusions while active parent tasks stay full and verbatim.

In the Spine paper ([arXiv:2610.37224](https://arxiv.org/abs/2610.37224)), integrating Spine into Pi improves **SWE-Milestone Score by 9.5%–17.5%** across `Gemini 3.8 Flash` and open-weight `Qwen 3.8 27B` (**8 → 14** resolved on `Qwen 3.8 27B`), while cutting average input tokens by **67.8%** and total API cost by **45.4%** on `Gemini 3.8 Flash` (**-47% input / -32% cost** on `Qwen 3.8 27B`).

## Highlights

- **Managed boundaries (`Open` / `Close` / `Next` / `Spawn`).** Local sequential steps and parallel subtrees live in one `SpineTree` outside chat, so compaction never slices across task boundaries and serial work avoids subagent overhead.
- **Lifecycle-driven folding (no separate summarization pass).** Closing a subtask folds its noisy trace immediately into a concise conclusion while full context is fresh; raw logs stay archived losslessly on the tree.
- **Prefix-cache safe by construction.** DFS compiles the tree as a LIFO stack so completed inner subtasks fold strictly at the active right edge, leaving all earlier context byte-identical and KV caching warm.
- **Portable Spine SDK.** Shared Rust/WASM runtime core (`@spinejit/spine-sdk`) powering Pi, DeepSeek Harness, and [SpineCodex](https://github.com/GhabiX/SpineCodex).

## Install & Use

### 1. Spine for Pi (`@spinejit/pi-spinejit`)

```bash
pi install npm:@spinejit/pi-spinejit

# Recommended companion: compact terminal process tree (supports regular & fullscreen modes)
pi install npm:@spinejit/pi-compact-tree
```

Start Pi and the agent organizes multi-step work on `SpineTree` automatically. The live tree widget above the input shows active progress (`◉` active, `✓` completed); run `/spine-tree` at any time to browse the full tree and inspect any node's memory without disturbing the session. Package details: [packages/plugin](packages/plugin/README.md).

Experimental: Spine can also hand its folded context to a compactor of your choice, such as Codex V2 or a function you write: see [Your own compaction](packages/plugin/README.md#your-own-compaction-experimental).

> Upgrading from the legacy `@spinejit/spine-plugin` name? Run `pi remove npm:@spinejit/spine-plugin` first.

<details>
<summary>View Spine for Pi live demo (task tree &amp; /spine-tree memory browser)</summary>

<br />

![Spine for Pi live demo](doc/images/pi-spine.gif)

</details>

### 2. Spine for DeepSeek Harness (`@spinejit/dsh-spinejit`)

Version `0.2.0` needs DSH `0.4`. On DSH `0.2.x`, install `@spinejit/dsh-spinejit@0.1.5`; DSH `0.3` is not supported.

Add the plugin to your DSH Web or Desktop profile—the bundle automatically configures Spine as the context manager (disabling built-in flat compaction and tool-result pruning):

```bash
# For DSH Web
dsh plugin --profile web add @spinejit/dsh-spinejit
dsh web

# For DSH Desktop (macOS bundled CLI; restart DeepSeek Harness.app and open a new chat)
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add @spinejit/dsh-spinejit
```

The live `SpineTree` renders in the input dock of the Web / Desktop clients and above the prompt in `dsh-tui`. Package details: [packages/dsh](packages/dsh/README.md).

<details>
<summary>View Spine for DeepSeek Harness live demo</summary>

<br />

![Spine for DeepSeek Harness live demo](doc/images/dsh-spine.gif)

</details>

## Spine Ecosystem & Companion Pi Extensions

- **[SpineCodex](https://github.com/GhabiX/SpineCodex)** — Standalone OpenAI Codex distribution with Spine built in (`npm install -g @spinejit/spine-codex@latest`).
- **Companion Pi extensions**:
  - [`@spinejit/pi-compact-tree`](https://github.com/GhabiX/pi-compact-tree) — Compact process tree for Pi's terminal UI (`regular` & `fullscreen` modes).
  - [`@spinejit/pi-background-job`](https://github.com/GhabiX/pi-background-job) — Background jobs and log monitors that wake the agent on exit or matching output.
  - [`@spinejit/pi-btw-cached`](https://github.com/GhabiX/pi-btw-cached) — `/btw` side questions sharing the main session's prompt-cache prefix without polluting history.
  - [`@spinejit/pi-timeout-policy`](https://github.com/GhabiX/pi-timeout-policy) — Unified foreground timeout policy across `bash`, `grep`, and `find`.

Source layout and architecture notes: [doc/DESIGN.md](doc/DESIGN.md). Licensed under [Apache-2.0](LICENSE).

## Citation

```bibtex
@misc{xiang2026spine,
  title         = {Spine: Compiling Subtask Trees into Structured Context for Long-Horizon Coding Agents},
  author        = {Jiahong Xiang and Kunqiu Chen and Lingming Zhang and Yuqun Zhang},
  year          = {2026},
  eprint        = {2610.37224},
  archivePrefix = {arXiv},
  primaryClass  = {cs.SE},
  url           = {https://arxiv.org/abs/2610.37224}
}
```
