# Pi SpineJIT

SpineJIT context management for Pi, backed by the portable Spine SDK.
Install one package; npm installs the SDK and host dependencies automatically:

```bash
pi install npm:@spinejit/pi-spinejit
```

Developed and tested against Pi `1.1.0`. The last state developed
against Pi 0.87.1 is tagged `pi-0.87-final`.

## Browsing the tree

The tree above the input shows every step: `✓` finished, `◉` where the agent is.
Run `/spine-tree` to browse it, or `/spine-tree 1.2` to open node 1.2's memory.

- Up/down select a node; left/right collapse or expand; Enter reads its memory.
- In memory, up/down scroll and PageUp/PageDown turn pages. Tab switches between
  the node's own summary and its full memory, which includes what its children
  returned. Escape goes back to the tree, then exits.

Browsing does not switch the session, move the agent or send a message.

## Turning Spawn off

`enableSpawn: false` leaves Spine serial: `spine_spawn` is not registered or
mentioned in the prompt, calls to it are refused, and no child runs again after a
restart. Trees that already spawned still open, and removing the option brings
Spawn back. It is an option in code, so load Spine from a small extension of your
own, installed as in [Your own compaction](#your-own-compaction-experimental):

```ts
import { createPiExtension } from "@spinejit/pi-spinejit/pi/extension";

export default createPiExtension({ enableSpawn: false });
```

## Recommended Pi plugins

We also publish these Pi plugins, which work alongside this one:

| Package | Source | Description |
| --- | --- | --- |
| [`@spinejit/pi-background-job`](https://www.npmjs.com/package/@spinejit/pi-background-job) | [`GhabiX/pi-background-job`](https://github.com/GhabiX/pi-background-job) | Background jobs and output monitors for Pi: exits and new log lines wake the agent by themselves. |
| [`@spinejit/pi-btw-cached`](https://www.npmjs.com/package/@spinejit/pi-btw-cached) | [`GhabiX/pi-btw-cached`](https://github.com/GhabiX/pi-btw-cached) | /btw side questions for Pi: ask about the main session while it runs, on the same prompt-cache prefix; runs no tools, saves nothing to history. |
| [`@spinejit/pi-compact-tree`](https://www.npmjs.com/package/@spinejit/pi-compact-tree) | [`GhabiX/pi-compact-tree`](https://github.com/GhabiX/pi-compact-tree) | Compact process tree for Pi's terminal UI: tool calls fold into one-line summaries and thinking into titles, with a borderless input and a one-line footer. |
| [`@spinejit/pi-timeout-policy`](https://www.npmjs.com/package/@spinejit/pi-timeout-policy) | [`GhabiX/pi-timeout-policy`](https://github.com/GhabiX/pi-timeout-policy) | One timeout policy for Pi's foreground tools: 60s when unset, 2h at most, and timeouts for grep and find too. |

```bash
pi install npm:@spinejit/pi-background-job
pi install npm:@spinejit/pi-btw-cached
pi install npm:@spinejit/pi-compact-tree
pi install npm:@spinejit/pi-timeout-policy
```

## Migrating from @spinejit/spine-plugin

The public package is now `@spinejit/pi-spinejit`. Stop the current session,
then replace the old installation:

```bash
pi remove npm:@spinejit/spine-plugin
pi install npm:@spinejit/pi-spinejit
```

Use `--local` on both commands for project installations, then restart Pi.
Do not load both names together. Update pinned package settings and imports to
the new name; all exported subpaths remain available. SDK and host names stay
the same.

## Spine plugin prompt configuration

Pi loads its prompt configuration from `spine.toml` in `@spinejit/spine-sdk`,
the SpineConfig every host plugin shares. This file
overrides the embedded `spine-core` prompt defaults, so updating the shared WASM
artifact alone does not update Pi's configured wording.

Each extension activation reads one configuration snapshot for its tool catalog
and default runtime. Tree navigation reuses it; `/new` and reload read the file
again. A custom runtime factory remains responsible for its own configuration.

The default node body is empty. Each `<spine_node>` (an opened node's in the
result of the call that opened it, a folded node's projected) still includes
its identity, summary, and stable status; the global JIT prompt explains those
boundaries once. An explicit nonempty `prompt.node` remains supported. Tool
descriptions retain the operation and returned-memory guidance.

Pi and SpineCodex now use the v6 recursive-call policy: each branch owns an
outcome, Close returns one level, and new work begins under its direct owner.
The global policy and Open/Close/Next descriptions are synchronized, with host
tool names adapted. Node bodies remain empty; Spawn and parameter schemas are
unchanged. The v6 Pi training and unseen-task PoC passed the exercised ownership
and return cases; repeated memory and broader lifecycle coverage remain limits.

## Pi SDK installation and updates

This package is the SDK-backed Pi SpineJIT extension. Its Pi manifest and package
export both select `dist/pi/extension.js`, which is included in the package.
The native Pi implementation is a separate project.

From this repository's root, build the TypeScript packages in dependency order:

```bash
npm run build -w @spinejit/spine-sdk
npm run build -w @spinejit/spine-host
npm run build -w @spinejit/pi-spinejit
pi install /absolute/path/to/spine-plugin/packages/plugin
```

Users install only the Pi package; npm
resolves the matching SDK and host dependencies automatically:

```bash
pi install npm:@spinejit/pi-spinejit
```

Local directory installation and packed installation use the same compiled
entry. After source changes, rebuild these packages, then `/reload` or restart
Pi and start a new session. A `spine.toml` wording change needs extension
reactivation, but does not require a TypeScript or WASM rebuild. Normal Pi
0.87.1 `/new` also reactivates extensions; a tree navigation is not a reload.

The package depends on matching SDK and host packages and Pi 1.1.0. In a local
checkout, workspace dependencies must already be installed. A packed consumer
must resolve those dependencies too; the plugin tarball does not bundle them.
Spawn's default child invocation passes the currently loaded extension module,
so the formal `dist` entry is also the explicit child entry.

## SpineTree / SDK session modes

The same Pi configuration may load this package and the SpineTree
L1/native artifact. At `session_start`, the plugin synchronously queries L1 on
`pi.events` channel `spinetree:mode` with `{ cwd, sessionId, mode? }`. Only L1
owns discovery; no responder means `sdk`. The decision is frozen for that
session. Creating a tree mid-session takes effect in a new session, not during
the current run. Both extension load orders are supported.

In `st` mode every `spine_*` tool is re-registered as `hidden`, so neither the
model nor codemode/`ctx.executeTool()` can reach it. SDK context, sampling,
compaction, ownership claims and navigation are inactive. Work uses shell `st`
and delegate/job workers; their branch caps are the results. In `sdk` mode the
existing SDK tools, context projection, compaction, Spawn and navigation remain
the active path. An SDK conversation is not migrated into a st conversation.

Compaction-owner conflict checking occurs at SDK `session_start`, after mode
selection, rather than factory activation; st sessions never claim SDK ownership.
A conflicting SDK compaction configuration is still invalid and must not run.

## Runtime composition

`extendSystemPrompt(base)` composes an original host base with enabled Spine
prompt sections. Pass the original base for every call, not an earlier composed
result. The host text is preserved as supplied, including any literal examples
of Spine tags. Pi's sampling hook receives fresh original system options and
performs this composition once for the request.

## Local development build

The development `spine-core` source is fixed by `core-source.json` as SpineCodex
revision `cb01f18b0113ada388b0ede69b36c1194513a240` plus the versioned patch
`provenance/spine-core-cb01f18.patch`. The declaration records the full core
file inventory and hashes, including prompt composition fixes and the v6
configuration. It does not claim those changes are in the upstream commit.

Build with the repository's `scripts/build-node-wasm.sh`, an explicitly selected
shared Cargo target cache, and `wasm-bindgen 0.2.127`. The script produces
`packages/sdk/wasm/node/spine_wasm*`, loaded by `packages/sdk/dist/node.js`.
The script verifies the declared source before and after its locked Cargo build.
See the repository README for source reconstruction. Build evidence is recorded
in `tasks/sdk_review_branch_e2e_20260928_1232/evidence/core-provenance/`.
No release or publication is implied by this local development build.

## Provider message ordering

Spine items stay at their projected positions in the conversation. Folded
node descriptors, memory, births and arrivals are Pi custom messages, which Pi
sends to every provider as user messages in place; kept replies are assistant
messages. None of them is a system message, so no provider moves them into the
initial system content. An opened node's descriptor is not a message of its
own: it is in the result of the `spine_open` or `spine_next` call that opened
it, since Gemini read a user message right after a function response as a new
user turn and often returned `MALFORMED_RESPONSE`. Opening a node only appends
to the request. A
node just closed shows as it was until a model response after it completes; the
request after that has it folded. A response that failed or was cancelled, such
as one Pi retries, folds nothing. So closing a node also only appends to the
request. A folded node starts with
its descriptor, now `status="closed"` (its id and goal), then shows the user
messages, replies and arrivals it keeps in the order they came, then its
memory. The `spine_close` call folds with the node's work, and `spine_close`
must be the only tool call in its response, since its memory is written before
other calls' results exist. A birth record shows only the branch's id and
summary: the assignment is in the parent's own `spine_spawn` call and is
addressed to the child.

## Context handler order

Extensions that change Pi's `context` messages can load before or after Spine.

A handler that runs before Spine edits the full history. Spine folds the edited
messages, so text the handler removed or masked does not come back. To know which
Pi entry each message came from, Spine gives every user, assistant and tool result
message an id (`spineMessageId`). Pi saves it in the session file. Spine takes it
out of the messages it returns, so it does not reach the model.

- A message with an id is matched by it. Edit a copy (`{ ...message, content }`)
  or the message itself, and the id stays.
- A tool call or result without one is matched by its call id.
- Any other message without an id is matched only if its role, time and text are
  unchanged. Custom messages and summaries, which Pi rebuilds from its own record,
  need only the same time.
- Spine's ids are matched first across the whole request, then call ids, then the
  rest. If a handler splits a message, the part with the call stands for it.
- Each call in a message is checked on its own. Its result tells where it comes
  from, even under a new call id. Without a result, a call id tells if only one
  message has used it. A message with a call that is not known to be its own is not
  matched, so that nothing from outside a fold disappears into it.
- What is left counts as the handler's own. It is sent once, as it came and where
  the handler put it, without a `[U#]` label. Only its reasoning is left out,
  because Spine cannot tell which prefix it was sampled behind. The rest still
  folds, and the other labels keep their numbers. A call and its result stay
  together, so calls that a handler groups across a fold are sent with their
  results, next to the memory.
- Matched messages are sent in Pi's order.
- Dropping a message that called Spine, or its result, is allowed. The node and
  its memory stay, because Spine keeps its own record of them.
- When a handler changes what a Spine call says, the node, memory or birth that
  repeats it says the same. Only the call that changed the tree counts, not one
  that Spine refused in the same response. To change the text for good, save the
  edit with Pi's `context_edit`.

When that does not tell which Spine call is which, such as after new call ids
without the results, Spine does not guess from their order. It sends that request
without new folds, so that nothing repeats a refused call or
what the handler removed. What a checkpoint has folded stays folded, as far as
Spine can still identify it: a call and result from inside the fold that a
handler rebuilds without either id could be new work, so Spine sends them.
Reasoning is left out of such a request, and what the model reasons there is not
sent later, because reasoning is only valid behind the prefix it was sampled
behind. Spine shows a warning, or prints it to stderr without a UI. The agent
and its spawned children go on, and the next request folds as usual. If every
request is rebuilt this way, none is folded: load Spine before that extension.

Text has no id of its own. If a handler puts the text of another message into one
inside a fold, without a call of that message beside it, that text folds too.

Messages saved before this release have no id. One that a handler edits is sent as
it came until it is compacted away. A session that an early host-mode release
compacted without saving entry ids is sent as the handler left it, which can show
again what that checkpoint folded.

A handler that runs after Spine sees the folded messages, including memory, and
has the last word on that request. Load a filter that must catch everything
there, or use Pi's `context_with_system`. Edits saved to the Pi branch apply in
either order.

Neither order covers these cases:

- Compaction requests are built from the session, not from `context`. A
  `context` filter does not change them, with or without Spine.
- An extension that rebuilds the whole request from the session log undoes
  Spine's folds when it runs after Spine. Do not load one together with Spine.

## Compaction summary budget

Applies only to the default Spine-owned compaction mode (`compaction: "spine"`).
Compaction requests use the active model's `maxTokens`, not a fraction of
`reserveTokens`, matching current Pi's native summary output limit. Reasoning
shares the output budget: a smaller reserve-derived cap can end a request before
any summary text is produced. Empty, failed, and aborted summaries still cancel
compaction without replacing the session context.

## Host-managed compaction

Pass `compaction: "host"` to `createPiExtension({ compaction: "host" })` (from
`@spinejit/pi-spinejit/pi/extension`; default is `"spine"`) when Pi's built-in
compactor or another compaction extension owns summarization and checkpoint
persistence. In `"host"` mode, Spine does not claim `pi:compaction-owner:v1`,
does not call a model, and treats the persisted compaction `summary` and
`details` as opaque. During `session_before_compact`, Spine still cancels if
spawned children have not arrived, replaces `preparation.messagesToSummarize`
(and `turnPrefixMessages` on split turns) in place with its folded task-tree
projection, and returns `undefined`; during `session_compact`, it writes the
anchored `spine.compact.v1` barrier against the persisted compaction entry.

Spine uses the cut Pi actually saved, even if it differs from the proposed
cut. A fold in the kept range stays folded across reloads and later compactions.
Editing a retained message changes what the model sees. Editing a tool result
hidden inside a closed node does not bring it back.

Constraints in `"host"` mode:

- Load Spine before an external compactor so it receives the folded
  `session_before_compact` lists. If it also transforms the checkpoint in
  `context`, [either order](#context-handler-order) works.
- In-place `session_before_compact` projection relies on Pi passing the same
  `preparation` object through the hook chain and into built-in `compact()`.
- Host-compacted sessions cannot be reopened in default `"spine"` mode;
  reopening requires `compaction: "host"`.

### Your own compaction (experimental)

Since 0.1.10, `compaction` also takes a function. Spine decides what is folded;
the function decides how to compact it. Everything above about `"host"` mode
holds, and `"host"` itself is the function that does nothing. The function's
input may still change between 0.1.x versions, so pin the version you build on.

A function cannot go in `settings.json`, so load Spine from a small extension of
your own instead of the package:

```bash
pi remove npm:@spinejit/pi-spinejit   # do not load Spine twice
mkdir -p ~/.pi/agent/extensions/spine && cd ~/.pi/agent/extensions/spine
npm install --omit=peer --save-exact @spinejit/pi-spinejit@0.1.12
```

and put one of the examples below in `~/.pi/agent/extensions/spine/index.ts`.
Existing sessions open with it; once it has compacted a session, that session cannot
go back to the default mode.

The function gets Pi's `event`, with the lists in `event.preparation` already
folded, and:

- `messages`: the whole folded context in order. Each message has the `entryId`
  it came from, or the `coveredEntryIds` Spine wrote it in place of, and the
  `part` it falls in: `checkpoint`, `history`, `turnPrefix` or `kept`.
- `branchEntries`: `event.branchEntries` folded the same way, for a compactor that
  reads entries. Use Pi's `buildSessionProjection` to read the active range.
  A cut can mark a position with no visible message. To choose a new cut,
  use an `entryId` in `messages`, not a synthetic entry ID from this copy.

It returns Pi's own `{ compaction }` or `{ cancel: true }`, or nothing to leave
the work to Pi or an extension loaded after Spine. If it throws, the error is
shown and the context stays. It is not called while spawned children are running.

This one keeps the memories and calls no model:

```ts
import { createPiExtension } from "@spinejit/pi-spinejit/pi/extension";

export default createPiExtension({
  compaction: ({ event, messages }) => {
    const summary = messages.flatMap(({ part, message }) => {
      if (part === "kept") return [];
      if (message.role === "compactionSummary") return [message.summary];
      const keep = message.role === "user" || (message.role === "custom" && message.customType === "spine.memory");
      return keep ? [text(message.content)] : [];
    }).join("\n\n");
    const { firstKeptEntryId, tokensBefore } = event.preparation;
    return { compaction: { summary, firstKeptEntryId, tokensBefore } };
  },
});

const text = (content: string | readonly { type: string; text?: string }[]) =>
  typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
```

This one hands the folded branch to a compactor that reads `event.branchEntries`,
such as Codex V2 in `@howaboua/pi-codex-provider`, loaded after Spine:

```ts
export default createPiExtension({
  compaction: ({ event, branchEntries }) => { event.branchEntries = branchEntries; },
});
```

A child started from the packaged extension file cannot receive the function; it
uses `"host"`.

Low-level replay via `buildPiReplayPlan` takes matching
`compactionMode: "spine" | "host"` (default `"spine"`) and a
`projectSession` callback (such as Pi's `buildSessionProjection`) when
replaying unanchored host compactions.

## Sampling boundary

One Spine sampling is one Pi agent-loop model request. It begins in the
`context` hook, after the request context is published and materialized, and
ends at `turn_end`, which Pi emits on every path, including run failures.
`before_provider_request` is not a sampling boundary: Pi's cache warmer replays
the last request with `maxTokens: 1` through that hook without a turn, while a
tool call runs (`cacheWarming: "streaming"`) or after the run settles
(`"idle"`). Spine leaves those replays alone.

## Durable message order

Pi 0.87.1 can persist context-only custom messages after a turn without calling
extension message handlers. Before admitting a user or custom steering/follow-up
message, the plugin admits that durable tail first. Context preparation also
reconciles the tail. This preserves source order across sampling commits and
recovery, including a silent custom update followed by a queued custom message.
Assistant and tool-result events retain normal sampling order; they do not
trigger full replay while Spawn terminal staging may still be uncommitted.
