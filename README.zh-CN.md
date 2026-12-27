# Spine 插件：Pi 与 DeepSeek Harness

[![arXiv](https://img.shields.io/badge/arXiv-2610.37224-b31b1b.svg)](https://arxiv.org/abs/2610.37224) [![pi-spinejit](https://img.shields.io/npm/v/@spinejit/pi-spinejit?label=%40spinejit%2Fpi-spinejit)](https://www.npmjs.com/package/@spinejit/pi-spinejit) [![dsh-spinejit](https://img.shields.io/npm/v/@spinejit/dsh-spinejit?label=%40spinejit%2Fdsh-spinejit)](https://www.npmjs.com/package/@spinejit/dsh-spinejit) [![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

[English](README.md) | 简体中文

**让智能体的上下文与任务树自然对齐。**

在长程编码任务中，智能体在子任务进行时需要完整细节，但子任务完成后只需要结论。扁平历史框架天然面临三个核心挑战：

1. **结构失配**：真实编码任务是嵌套子任务的递归树，而大模型只能读取一维线性序列——全量保留会让上下文持续膨胀，修改中间历史又会破坏前缀缓存（KV cache）。
2. **隐式边界失管**：智能体原本就会在思考里自然划定局部范围（例如“我先写个复现测试定位 bug”），但框架既不追踪也不管理这些边界，一旦触发压缩就会横切任务边界。
3. **上下文长度与任务生命周期脱节**：全局压缩只在固定 token 阈值触发，与局部任务状态和生命周期无关——容易裁掉父任务仍在依赖的活信息并导致跑偏；而为串行步骤频繁派生子智能体又会带来沉重的跨会话上下文重传开销。

**Spine** 以持久化子任务树（**`SpineTree`**）作为唯一真相源，在每次调用模型前将其即时编译为最小有效上下文：串行局部步骤直接在当前会话内轻量开合（`Open`、`Close`、`Next`），独立分支按需并行委派（`Spawn`），子任务一完成即折叠为简洁结论，外层活跃任务保持完整原文。

在 Spine 论文（[arXiv:2610.37224](https://arxiv.org/abs/2610.37224)）中，接入 Spine 后 Pi 在 **SWE-Milestone** 上搭配 `Gemini 3.8 Flash` 与开源模型 `Qwen 3.8 27B` 分别取得 **9.5%** 与 **17.5%** 的得分提升（`Qwen 3.8 27B` 解决数从 **8 → 14**）；搭配 `Gemini 3.8 Flash` 时单次平均输入减少 **67.8%**、总成本降低 **45.4%**（搭配 `Qwen 3.8 27B` 单次输入减少 **47%**、成本降低 **32%**）。

## 核心特性

- **显式受管边界（`Open` / `Close` / `Next` / `Spawn`）。** 本地串行子任务与并行子树统一纳入对话流之外的 `SpineTree` 管理，压缩不会横切任务边界，串行步骤也无需子智能体开销。
- **生命周期驱动即时折叠（无需额外摘要轮次）。** 子任务结项时趁上下文清晰当场收起为简洁结论，全部原始探索过程无损归档在树中可随时回查。
- **结构上天然保前缀缓存。** 深度优先（DFS）按后进先出栈顺序编译任务树，已完成步骤严格在上下文最右侧活跃末端折叠，更早的前序上下文逐字节不变，KV cache 持续命中。
- **跨平台可移植核心。** 底层基于统一的 Rust/WASM 运行时 SDK（`@spinejit/spine-sdk`），与 [SpineCodex](https://github.com/GhabiX/SpineCodex) 共享一致的核心语义。

## 安装与使用

### 1. Spine for Pi（`@spinejit/pi-spinejit`）

```bash
pi install npm:@spinejit/pi-spinejit

# 推荐搭配：紧凑终端过程树插件（支持 regular 与 fullscreen 双模式）
pi install npm:@spinejit/pi-compact-tree
```

安装后启动 Pi 即可自动按工作树推进任务。输入框上方实时展示当前子任务树进度（`◉` 进行中，`✓` 已完成）；随时输入 `/spine-tree` 即可浏览整棵任务树并查看任意节点的记忆，不会打断当前会话。详见 [packages/plugin](packages/plugin/README.md)。

实验性：Spine 也可以把折好的上下文交给你选的压缩器，比如 Codex V2，或你自己写的一个函数。用法见 [Your own compaction](packages/plugin/README.md#your-own-compaction-experimental)。

> 若从旧包名 `@spinejit/spine-plugin` 升级，请先执行 `pi remove npm:@spinejit/spine-plugin`。

<details>
<summary>点击查看 Spine for Pi 实机演示动图（任务树流转与 /spine-tree 记忆浏览）</summary>

<br />

![Spine for Pi 实机演示动图](doc/images/pi-spine.gif)

</details>

### 2. Spine for DeepSeek Harness（`@spinejit/dsh-spinejit`）

`0.2.0` 需要 DSH `0.4`；DSH `0.2.x` 请安装 `@spinejit/dsh-spinejit@0.1.5`；不支持 DSH `0.3`。

将插件添加至 DSH 的 `web` 或 `desktop` profile 即可（插件会自动接管上下文生命周期，关闭默认的扁平压缩与输出裁剪）：

```bash
# DSH Web 端
dsh plugin --profile web add @spinejit/dsh-spinejit
dsh web

# DSH macOS 桌面端（安装后重启一次 DeepSeek Harness.app 并新建对话即可生效）
"/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh" plugin --profile desktop add @spinejit/dsh-spinejit
```

任务树会在 DSH Web / Desktop 客户端输入栏上方以及 `dsh-tui` 终端提示符上方实时渲染。详见 [packages/dsh](packages/dsh/README.md)。

<details>
<summary>点击查看 Spine for DeepSeek Harness 实机演示动图</summary>

<br />

![Spine for DeepSeek Harness 实机演示动图](doc/images/dsh-spine.gif)

</details>

## 开源生态与配套插件

- **[SpineCodex](https://github.com/GhabiX/SpineCodex)** —— 内置 Spine 的开源 OpenAI Codex 发行版（`npm install -g @spinejit/spine-codex@latest`）。
- **配套 Pi 插件系列**：
  - [`@spinejit/pi-compact-tree`](https://github.com/GhabiX/pi-compact-tree) —— Pi 终端紧凑过程树视图（支持 `regular` 与 `fullscreen` 双模式）。
  - [`@spinejit/pi-background-job`](https://github.com/GhabiX/pi-background-job) —— 后台任务与日志监听（进程退出或命中日志自动唤醒智能体）。
  - [`@spinejit/pi-btw-cached`](https://github.com/GhabiX/pi-btw-cached) —— 复用主会话前缀缓存的 `/btw` 旁路提问，不污染主历史。
  - [`@spinejit/pi-timeout-policy`](https://github.com/GhabiX/pi-timeout-policy) —— 统一管理 `bash`、`grep`、`find` 前台工具超时策略。

源码结构与设计说明见 [doc/DESIGN.md](doc/DESIGN.md)。采用 [Apache-2.0](LICENSE) 许可证。

## 引用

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
