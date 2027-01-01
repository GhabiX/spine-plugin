# Design notes

This repository is the source of the **SDK-backed** Pi/DSH Spine plugin. Daily
Pi should `pi install` `packages/plugin` from here. EvoClaw vendor copies must
be cut from a git commit of this repo, not a second tree. The separate native
Pi implementation is outside this package. Pi loads the compiled `dist` entry;
TypeScript source changes require the SDK, host, then plugin builds described
[below](#pi-extension). WASM rebuilding is required only for Rust/core changes.

This repository is the portable Spine product boundary for Node agent hosts.
It packages one Rust semantic kernel behind a narrow WASM ABI, a TypeScript SDK,
one shared transaction controller, and explicit Pi and DeepSeek Harness plugin
entrypoints.

The canonical semantics remain in CacheTree's `doc/FormularDef.md`. The sole
current `spine-core` implementation remains in SpineCodex and is identified by
`core-source.json`; this repository never carries a copied reducer.

## Protocol pairing

The portable interface is `spine-sdk/v3`; its current context recipe is
`spine.context.plan.v2`. Recipes contain current ordered cells, while complete
historical memory stays in the semantic tree and typed archive. The recipe no
longer duplicates all historical memory alongside its visible cells.

Upgrade the TS SDK and packaged WASM together, rebuild dependent hosts, and
restart existing processes. Mismatched v1/v2 envelopes are rejected. Existing
Codex/Pi typed session records replay into v2 plans without rewriting the log;
saved v1 recipe snapshots are not accepted as v2. See the
[ABI contract](ABI.md#current-plans-and-durable-history).

## Packages

- `crates/spine-wasm`: stateful, coarse Rust/WASM transaction binding.
- `packages/sdk`: `@spinejit/spine-sdk`, versioned DTOs and the ESM runtime.
  Its `./host` entry is the layer every host plugin shares: the transaction
  controller, the host adapter contract, Spawn coordination, tool input
  decoding and the model-visible text of Spine items. `spine.toml` in this
  package is the SpineConfig every host passes as `configToml`.
- `packages/host`: `@spinejit/spine-host`, the minimal Pi Plugin Host contract
  for ownership, dependency order, namespaces, lifecycle, immutable event
  observation, private storage, and session requests.
- `packages/plugin`: `@spinejit/pi-spinejit`, the Pi plugin (`./pi` entrypoint).
- `packages/dsh`: `@spinejit/dsh-spinejit`, the DeepSeek Harness plugin, being
  rewritten against current DSH. The previous adapter is archived in
  `archive/dsh_adapter_v0_20261027/`.
- `archive/spinetree_plugin_20261027/`: the former `@spinetree/plugin`
  SpineTree coordination plugin, archived on 2026-10-27 together with its
  release gate. It depended on the old blocking Spawn and is no longer built.
- `fixtures/conformance`: host-neutral semantic traces.
- `tests`: native/WASM, recovery, and cross-host equivalence gates.

Pi and DeepSeek Harness history identifiers are transport metadata. They never
become Spine scope parents. Host adapters map typed evidence, persistence,
context publication, lifecycle, and child execution; they do not reduce Spine
state.

## Pi Plugin Host contract

Pi remains the outer host. `@spinejit/spine-host` is a thin contract inside
that host, not another process or runtime. `@spinejit/pi-spinejit` is the
single `spine.canonical` owner for Scope transitions, sampling, projection,
compaction, recovery, and Spawn. The host rejects duplicate owner slots and
namespaces, gives each plugin private storage, and orders activation by
manifest dependencies. The current contract only implements owner claims;
event observation and session requests are host services, not separate
capability kinds.

### Pi session requests

The optional `@spinejit/spine-host/pi` export provides
`createPiSessionAdapter(resolveSession)`. Supply a resolver for caller-owned
PiClient `SessionLease` objects, indexed by Pi session ID:

```ts
import { SpinePluginHost } from "@spinejit/spine-host";
import { createPiSessionAdapter, type PiSessionLease } from "@spinejit/spine-host/pi";

// Populate this map with active leases acquired by the application.
const leases = new Map<string, PiSessionLease>();
const host = new SpinePluginHost({
  sessions: createPiSessionAdapter(sessionId => leases.get(sessionId)),
});
```

The application owns PiClient connection, authentication, lease acquisition,
disposal and reconnection. The adapter checks the session ID and active lease,
then awaits `prompt(text)` or `steer(text)`. Successful resolution returns
`accepted: true`; a missing/inactive lease or a Pi command's `busy` or
`session_locked` error returns `accepted: false`. Other errors propagate
unchanged. The adapter adds no transport or connection lifecycle.

## Pi extension

`@spinejit/pi-spinejit` declares `./dist/pi/extension.js` in `pi.extensions`.
The same compiled module is exposed by `@spinejit/pi-spinejit/pi/extension`
and is included by the package's `files` list. Local directory and packed
installation therefore use the same entry through Pi's loader and host virtual
module support.

For Pi SDK development, run these commands from this repository's root:

```bash
npm run build -w @spinejit/spine-sdk
npm run build -w @spinejit/spine-host
npm run build -w @spinejit/pi-spinejit
pi install /absolute/path/to/spine-plugin/packages/plugin
```

Rebuild after TypeScript changes, then `/reload` or restart Pi and start a new
session. Install dependencies before building; the plugin depends on the matching
SDK/host packages and Pi 1.1.0 rather than bundling them. See the
[package guide](../packages/plugin/README.md#pi-sdk-installation-and-updates).

It registers the four canonical tools (all but `spine_spawn` with
`enableSpawn: false`) and the `/spine-tree` command, and
uses `@spinejit/spine-sdk/node` for the packaged WASM runtime.
Pi reads `packages/sdk/spine.toml` once per extension activation. The tool
catalog and default session runtime share that configuration snapshot; tree
navigation keeps it, while `/new` or reload activates the current disk version.
The text is passed to WASM as `configToml`. The file owns the JIT text, node
text, and tool descriptions that every host plugin uses.
Editing these config fields does not require a WASM rebuild. Parameter-field
descriptions, including the shared `close`/`next` memory guidance, come from
`spine-core/src/tools.rs` and require rebuilding the packaged WASM. Pi's
incremental-memory policy is expressed in the node prompt and configured
`close`/`next` tool descriptions; the shared parameter schema is unchanged.
Hosts that
omit `configToml` still use the `spine-core` embedded default. Before each agent run, the extension's
`before_agent_start` hook extends Pi's assembled system prompt through this
configured runtime. Pi tool names are written in the toml. The extension does not
rewrite them or insert a second copy of the prompt.

Branch policy groups reading, analysis, and verification for one result. Open a
direct child when it needs independent work and can return a useful result;
answer sections and unchanged checks do not by themselves require new branches.
Root-first-open, direct ownership, completion before close/next, and sampling
semantics remain in effect. A user reply alone does not complete an obligation.

Runtime preserves user evidence and child memories. Parent memory adds new
synthesis, changed conclusions, remaining work, and evidence unique to that
branch, rather than copying child memories. Keep facts that would otherwise
leave with the branch's raw history. Node IDs can identify visible memory but
are not a history-retrieval API.

In interactive Pi TUI mode it renders a folded SpineCodex-style pretty tree as an
`aboveEditor` widget keyed by `spine-tree`, with one blank row below the tree
to separate it from the input border, refreshed only when the display
signature changes. A running Spawn child shows `◐` in the tree until its result arrives.
`/spine-tree [node-id]` navigates this same bottom tree and reads node memory
above it (`packages/plugin/src/pi/navigation/`; until 2026-10-29 the separate
`@spinejit/spinetree-navigation` package, archived in
`archive/spinetree_navigation_20261029/`). It works in regular TUI mode,
without modifying Pi or moving the execution cursor. It opens with the cursor's
path and children expanded, as the bottom tree shows them.

The core is the sole widget owner. Navigation requests a copied read-only
snapshot through the versioned `spinejit:tree-view:v1` Pi event when the command
runs and temporarily contributes a bounded view. View failures
stay inside the UI error boundary. Background publications update the default
tree while the browser holds its snapshot; releasing the view displays the latest
tree. This is an in-process extension contract, not a security sandbox.

Core-plan freshness skips repeated WASM previews when no source or sampling
state has changed. It does not cache the current Pi message view. Ordinary
requests and compact summaries synchronously materialize messages from the
published plan, the relevant branch snapshot, and existing source bindings.
Host context edits therefore take effect without inventing a source or commit;
closed scopes still expose only what they keep, their returned memory and, until
their parent closes, the call that closed them. The publication path
also materializes messages, so this change does not establish a speedup.

Before recording an execution or starting Spawn children, the SDK calls the
pure `spine-core` validator through the WASM binding. The plugin does not copy
the canonical byte/count policy; it only shapes a child's result into an arrival
the core accepts (an oversized memory becomes an errored arrival). Pi's own child process stdout/stderr capture remains
owned by Pi and is outside this plugin boundary.

In SDK mode Spine folds the messages the `context` hook receives, not a fresh
copy of the branch, so edits by earlier handlers survive. The hook carries no
entry IDs, so the `message_end` hook returns each user, assistant and tool result
message with a `spineMessageId`, which Pi saves and later hands to `context`.
Spine removes it when it materializes a message. Matching uses that ID, then a tool
call ID, then unchanged role, timestamp and text, each for the whole request before
the next; nothing is inferred from position. An unmatched message is sent once,
where the handler put it, without a label or reasoning, and never decides about the
others, even when it repeats what a checkpoint folded. A matched message does not say
which calls it still has, so each call is traced on its own: by its result, even
under a new ID, or without a result by an ID that only one of Pi's messages used. A
result belongs to the last message before it with its call ID, because a provider can
use its IDs again in each response. A message folds only if all its calls are known
to be its own. Node, memory and birth text is rendered from the call that wrote it as
that call is now, after a saved `context_edit` or a handler's edit. The
`sampling_commit` saved after a reply names that call by its operation and
`origin.execution_ref`, so a refused call
beside it never counts, even under the same ID. A retained node of
a host checkpoint records only the entry, because the commit stays in the session
behind it; a checkpoint from before that record keeps the text it holds. When a call
that changed the tree is missing and another one cannot be traced, it
can be the same call rewritten. That request is materialized from the epoch's
sources in place, without folds, reasoning or the missing call's text, and the
message sampled from it is saved with `spineWithoutReasoning`, so a folded request
does not replay its reasoning. Uncertainty never stops the agent. The
[package guide](../packages/plugin/README.md#context-handler-order) lists what
neither handler order covers.
A co-loaded SpineTree L1 artifact may select st mode at session startup
instead; SDK tools are then hidden
and all SDK context/compaction/navigation hooks are inactive. Discovery and the
fixed per-session mode contract are described in the
[package guide](../packages/plugin/README.md#spinetree--sdk-session-modes).

In the default `"spine"` mode the extension intercepts
`session_before_compact`, asks Pi's model registry for the summary, persists a
typed compact barrier and replacement messages, then publishes the new
projection before allowing Pi to append its acknowledgement entry. A native
compaction entry is accepted during recovery only when paired with the durable
Spine compact entry and marked `fromHook`; an unpaired or non-hook native
compaction fails closed.

In `"host"` mode Pi writes the checkpoint first. Spine then records the folded
messages that survive Pi's saved cut. A synthetic message needs a position for
the next cut but has no editable Pi entry of its own. A checkpoint without a
matching Spine barrier replays from Pi's projection of the retained range.

For Spine-owned compaction, the summary input, tools, preparation and retained
messages share the event's branch snapshot. If the branch changes while the
summary is pending, Spine cancels the compact and preserves the new tail.
Reload shutdown cancels an active operation before disposing the old runtime.
Offline real-Pi checks cover a pending context request; they do not establish
safety for every external asynchronous interleaving.

The current Pi entry and `pi-compact-fallback` 0.2.1 share the
`pi:compaction-owner:v1` check. In `"spine"` mode the extension checks ownership
at `session_start`, after the mode responder is available. A competing owner produces a clear
`Pi compaction plugin conflict` error; experiment launchers must treat that as
an invalid configuration. St mode makes no SDK ownership claim. Subscriptions
belong to the extension runtime and are cleared on reload. Old fallback 0.2.0
bundles and old Spine builds are not covered. Rebuild and reload both entries;
a running process retains its loaded extension. Do not stack compaction owners
that do not implement this protocol.

Archive `durabilityId` is the persist key `archiveRecordId(record)`:
`attempt_id.value` on `sampling_started` and `commit_id.value` on
`sampling_commit`. `record_digest` is not the persist key; recovery accepts it
only as same-day compatibility when that field is present and equals
`durabilityId`. Overflow retry removes only the final retryable
`error`/`length` assistant from replacement context. If Pi signals an abort
after Spine commits but before it receives Pi's acknowledgement, the extension
faults and aborts the live session.
Assistant responses with `stopReason: "deferred"` are rejected because the
sampling contract only admits completed, failed, or cancelled terminals.
Committed input-token accounting records `input + cacheRead + cacheWrite` when
Pi provides safe non-negative values for all three components.
Session-start and session-tree recovery is generation guarded: a stale async
replay is disposed instead of replacing the runtime selected by the latest
session transition, and a new tree transition clears a prior lifecycle fault.

Spawn does not block the parent. `spine_spawn` is staged at `tool_call` like the
other Spine tools and returns an acceptance at once; the children start only
after `turn_end` commits their births, because the tool cannot wait for the
commit of its own turn. Each child inherits the parent's sampling-start session
prefix (`C_child = C_parent · Δ_child`), fixed at birth, by resuming a forked Pi
session file named by its birth: the Pi entry of the sampling that bore it plus
its birth id, since birth ids repeat across the tree branches of one session.
It then receives an identity/peer assignment envelope. The child process loads the same discovered packages/extensions as a
normal Pi agent, keeps the parent's active tool allowlist, and can use
`spine_open` / `spine_close` / `spine_next` / `spine_spawn`. It has no return
tool: as with any subagent, its last reply is what it returns. It starts in the
node its parent spawned it in, which is the parent's: a child closes only the
nodes it opened, so `spine_close` and `spine_next` there are refused with a
tool error that tells it to end with its final reply. The child knows its birth
from its session (Pi: the header's `birth`; DSH: its session id).

Each child's final result returns on its own as an arrival: a custom
`spine.arrival` message sent with `deliverAs: "steer"`, which starts a turn
when the agent is idle. The core admits it as an external input at the cursor
where it arrives, so it stays in context where the model first saw it and is
kept, with user messages and the agent's replies to the user, in the memory of
the node that closes over it. A completed arrival carries the child's
memory; an errored or aborted one carries only a diagnostic. `spine_close` and
`spine_next` are refused while a birth inside the node has not arrived, a child
has not ended while its own children are running, and compaction is cancelled
until every birth has arrived. Stop (an aborted agent run) cancels running
children; their aborted arrivals do not wake the agent. Without a UI (print and
JSON modes, and every child) the settled agent waits for a running child, whose
arrival starts the next turn.

A birth belongs to the session that bore it. A child, or a fork, continues a
prefix that may hold births still unarrived; there they are inherited context
(`◌` in the tree): the session neither runs them nor waits for them, and their
arrivals go only to the session that bore them. An arrival already in the
copied prefix is part of it, so the birth counts as arrived there too.

A child's result is read from its own log, live and after a restart alike, by
one rule every host shares (`childState` in the SDK). The log is the
conversation the child wrote after the prefix it inherited; system messages
and compaction or branch summaries are the host's bookkeeping and not part of
it. The rule gives how many children of its own have not arrived and, once
none has, its end: a last reply (the core's reply: it stopped by itself, with
text and no tool call) is its memory, a last failed model request is errored
with its error text (Pi's `errorMessage`). Anything else, such as a reply
followed by an arrival it has not answered, or a cut-off response, has not
ended. In Pi the log is the child session's active branch past the prefix,
whose entry count the session header records (`inheritedEntryCount`). A child
that exits without an end arrives errored, saying how many of its own children
had not arrived or that it left no final reply; a nonzero exit adds its stderr
to any end.

With a UI, a failed child enters a per-child recovery prompt: `Continue` reuses
the same child session history, `Retry` starts a new attempt from the birth
prefix, and `Abandon` delivers the failure. `Continue` first validates the
existing session header, identity, and active branch through Pi's session
loader and Spine replay preflight. Earlier births and arrivals still count
on that branch, but only a reply or error appended after dispatch can end
the new run.

On restart, Spine skips children whose arrivals are already on the active
Pi branch, even if the next sampling has not committed them yet. For each
missing arrival, Spine reads the child's latest saved session, if any,
as its first attempt without rerunning the child. A child that finished
returns its recorded result. If there is no saved session or the child
did not finish, Spine treats it as aborted.

For a failed or aborted child, the UI offers `Abandon` and, if the child
has a saved session, `Continue`. The birth prefix survives only in that
session, so the initial recovery prompt cannot offer `Retry`. Without a UI,
Spine abandons the failed attempt. Reading a result from disk does not wake
the parent. A child that runs again after `Continue` wakes it on arrival.

An arrival is held until it is in the session. After a Stop, Pi drops queued
steering messages, so the held arrivals that never reached the session are
handed over again without waking the agent; each arrival enters the session
once. The core refuses a different result for a birth that has arrived.

Known limitation: Pi 1.1 gives an extension no signal when `abort()` is called
while the settled agent, without a UI, waits for a child, so that wait ends at
the next arrival rather than at the abort. Print and JSON modes have no abort
command; Ctrl+C in a terminal also reaches the children, which share the
parent's process group. Only an SDK embedding that calls `abort()` with
`hasUI` false meets this.

Three points differ from the confirmed Spawn specification and await
confirmation. Compaction with an unarrived birth is cancelled with a notice
rather than held in the hook; the next compaction after the children arrive
proceeds. The `spine_spawn` receipt carries no child ids: births are numbered
when `turn_end` commits them, and the ids appear with the birth records in the
next context. After a parent restart an unreturned child offers `Continue` or
`Abandon` but not `Retry`, since its birth prefix survives only in the child's
own session.

## DeepSeek Harness extension

The previous adapter targeted an older DSH and the blocking Spawn receipt. It is
archived in `archive/dsh_adapter_v0_20261027/`. `packages/dsh` rewrites it
against DSH with the arrival semantics above (`0.2.0` validates actual
`0.4.0-rc.1` dependencies): the
model context is the DSH session surface, which the plugin edits into the Spine
plan with standard surface replacements, so a session log restores without the
plugin. Open, Close, Next, Spawn, compaction, user anchors and resume work, and
have been run with a real model on DSH `0.4.0-rc.1`. See [its README](../packages/dsh/README.md).

## Development source

The workspace builds against the sibling SpineCodex checkout at the path
recorded in `core-source.json`, which also names the exact SpineCodex
`revision`. `node scripts/verify-core-source.mjs` checks that Cargo uses that
path and that `codex-rs/spine-core` plus the workspace files it inherits
(`codex-rs/Cargo.toml`, `codex-rs/rust-toolchain.toml`) equal that revision,
with no untracked or ignored files. Pass a checkout root to verify another
SpineCodex checkout. `scripts/build-node-wasm.sh` runs the check before and
after its locked Cargo build. The checked-in WASM is therefore determined by
this repository's commit and the core revision; bit-for-bit builds across
toolchains or directories are not claimed.

After generating a Node-targeted `spine_wasm.js` with the exact locked
`wasm-bindgen-cli` version, verify native/WASM equivalence with:

```bash
npm run test:wasm-golden -- /absolute/path/to/spine_wasm.cjs
```
