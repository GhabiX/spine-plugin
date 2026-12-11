import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import {
  buildSessionProjection,
  convertToLlm,
  sessionEntryToContextMessages,
  type CompactionEntry,
  type CompactionResult,
  type ContextEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionFactory,
  type SessionBeforeCompactEvent,
  type SessionCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type {
  CommitBindingRef,
  PluginManifest,
  PostCommitRecord,
  SpinePlugin,
} from "@spinejit/spine-host";
import {
  createNodeSpineRuntime,
  type NodeSpineRuntime,
} from "@spinejit/spine-sdk/node";
import {
  loadSpineConfigToml,
  runSpawnChild,
  SpineToolInputError,
  type FinishSamplingResult,
  type HostContextEnvelope,
  type PublishedContext,
  type SpawnChildContext,
  type SpawnChildTerminal,
  type SpawnRecoveryPolicy,
} from "@spinejit/spine-sdk/host";
import { Type } from "typebox";

import { watchParent } from "./parent-watch.js";
import type { SpawnArrival, SpawnTask, SpineProjection } from "@spinejit/spine-sdk";
import {
  buildChildContinuation,
  childSessionPath,
  inspectChildSession,
  latestChildSession,
  readChildSessionIdentity,
  readChildState,
  writeChildPrefixSession,
  type ChildBirthRef,
  type ChildSessionScope,
} from "./child-session.js";
import { createPiSpineAdapter } from "./index.js";
import {
  buildCompactBarrier,
  decodeSpawnTasks,
  operationFromPiToolCall,
  PiSamplingLifecycle,
  PiSamplingLifecycleError,
  PiSpineToolLimitError,
  PI_SPINE_TOOL_NAMES,
} from "./lifecycle.js";
import {
  arrivalMessage,
  arrivalOf,
  isPiHostSystemMessage,
  materializePiContextCells,
  type MaterializedPiContextCell,
  type PiAgentMessage,
  type PiSourceBindings,
} from "./messages.js";
import {
  canonicalizeExtensionPath,
  extractCliExtensionPaths,
  filterChildExtensionPaths,
  resolvePiInvocation,
} from "./invocation.js";
import { linesComponent } from "./tui-width.js";
import {
  PI_COMPACT_ENTRY_TYPE,
  SPINE_COMPACTION_INPUT_REQUEST,
  type PiCompactionOwnership,
  type SpineCompactionPreparationInput,
} from "./protocol.js";
import {
  buildPiReplayPlan,
  recoverPiSession,
  type PiBranchEntry,
  type PiReplaySource,
  type SpineCompactionInputProjection,
  type SpineCompactionInputQuery,
  type SpineCompactionInputRequest,
} from "./recovery.js";

import { SpineTreeDisplay } from "./tree-view.js";
import { SPINE_TREE_VIEW_REQUEST } from "./tree-view-contract.js";
import { registerSpineTreeNavigation } from "./navigation/index.js";
import { queryPiSpineMode, type PiSpineMode } from "./session-mode.js";
import {
  formatBirths,
  isSpineToolName,
  SpawnChildren,
  spineChildAssignmentText,
  spineToolRefusal,
  spineToolResult,
  unarrivedBirths,
  type SpawnBirth,
  type SpineToolName,
} from "@spinejit/spine-sdk/host";
import {
  renderSpawnAccepted,
  renderSpawnCall,
  spawnAcceptedDetails,
} from "./spawn-view.js";

export {
  SPINE_COMPACTION_INPUT_REQUEST,
  type PiCompactionOwnership,
  type SpineCompactionInputProjection,
  type SpineCompactionInputQuery,
  type SpineCompactionInputRequest,
  type SpineCompactionPreparationInput,
};

const CHILD_FLAG = "spine-child";
const CHILD_COMPACTION_FLAG = "spine-child-compaction";
const PARENT_PID_FLAG = "spine-parent-pid";
/** Empirical upper bound for Pi's SIGTERM cleanup before the orphan is forced out. */
const ORPHAN_EXIT_GRACE_MS = 6000;
const EXTENSION_MODULE_PATH = fileURLToPath(import.meta.url);

export interface PiExtensionRuntimeFactory {
  create(thread: string): NodeSpineRuntime;
}

export interface PiChildInvocationContext {
  /** The child's birth node id, dotted. */
  readonly producer: string;
  readonly attempt: number;
  readonly mode: "initial" | "continue" | "retry";
  readonly sessionId: string;
  readonly sessionPath: string;
  readonly assignment: string;
  readonly task: SpawnTask;
}

export interface PiChildInvocation {
  readonly command: string;
  readonly args?: readonly string[];
  /** Additional extension modules passed in order; entries already in args are omitted and [] skips appending a default. */
  readonly extensionPaths?: readonly string[];
}

export type PiChildInvocationFactory = (
  context: PiChildInvocationContext,
) => PiChildInvocation | Promise<PiChildInvocation>;

export interface PiSamplingCommitPublication {
  readonly effectType: string;
  readonly binding?: CommitBindingRef;
}

export interface CreatePiExtensionOptions {
  /**
   * Controls who owns session compaction in SDK mode:
   * - `"spine"` (default): Spine owns compaction, summarizes context, and claims `pi:compaction-owner:v1`.
   * - `"host"`: Pi built-in compaction or another extension owns compaction; Spine supplies folded task-tree
   *   projection input and aligns its barrier to the persisted checkpoint on `session_compact`.
   */
  compaction?: PiCompactionOwnership;
  runtimeFactory?: PiExtensionRuntimeFactory;
  childInvocation?: PiChildInvocationFactory;
  onSessionReady?: (info: {
    sessionId: string;
    thread: string;
    epoch: number;
    scopeCursor: readonly number[];
    runtime: NodeSpineRuntime;
    entries: readonly SessionEntry[];
    projectCompactionInput: (query: SpineCompactionInputQuery) => Promise<SpineCompactionInputProjection>;
  }) => Promise<void> | void;
  onSamplingCommitPublication?: (info: { sessionId: string; commit: FinishSamplingResult; entries: readonly SessionEntry[] }) => Promise<PiSamplingCommitPublication | void> | PiSamplingCommitPublication | void;
  onSamplingCommit?: (info: { sessionId: string; commit: FinishSamplingResult; entries: readonly SessionEntry[] }) => Promise<void> | void;
}

export const SPINE_CANONICAL_PLUGIN_MANIFEST: PluginManifest = {
  schema: "spine-host/v1",
  id: "@spinejit/pi-spinejit",
  version: "0.1.0",
  owns: ["spine.canonical"],
  toolNamespace: "spine",
  commandNamespace: "spine",
};

export interface CreatePiSpinePluginOptions extends CreatePiExtensionOptions {
  pi: ExtensionAPI;
}

interface PendingSpineCompaction {
  readonly summary: string;
  readonly firstKeptEntryId: string | undefined;
  readonly tokensBefore: number;
}

interface ActivePiSession {
  sessionId: string;
  lifecycle: PiSamplingLifecycle;
  runtime: NodeSpineRuntime;
  children: SpawnChildren;
  latestContext: PublishedContext;
  materializeMessages(branch: readonly PiBranchEntry[]): PiAgentMessage[];
  materializeCells(branch: readonly PiBranchEntry[]): MaterializedPiContextCell[];
}

interface MutableSessionSlot {
  mode: PiSpineMode | undefined;
  current: ActivePiSession | null;
  initialization: Promise<ActivePiSession> | null;
  generation: number;
  fault: unknown;
  notified: boolean;
  pendingSpineCompaction: PendingSpineCompaction | null;
  compactionAbortCleanup: (() => void) | null;
  treeDisplay: SpineTreeDisplay;
  samplingPrefix: unknown[] | null;
}

/** Creates a real Pi extension factory backed by the packaged Node/WASM SDK. */
export function createPiExtension(options: CreatePiExtensionOptions = {}): ExtensionFactory {
  return (pi) => activatePiExtension(pi, options);
}

export function createPiSpinePlugin(options: CreatePiSpinePluginOptions): SpinePlugin {
  return {
    manifest: SPINE_CANONICAL_PLUGIN_MANIFEST,
    activate(context) {
      activatePiExtension(options.pi, options, context?.effects?.publishCommitted);
    },
  };
}

export default createPiExtension();

function activatePiExtension(
  pi: ExtensionAPI,
  options: CreatePiExtensionOptions,
  publishCommitted?: (record: PostCommitRecord) => Promise<void>,
): void {
  if (options.compaction !== undefined && options.compaction !== "spine" && options.compaction !== "host") {
    throw new Error(`Unsupported Pi Spine compaction mode: ${String(options.compaction)}`);
  }
  const getCompactionMode = (): PiCompactionOwnership => {
    if (options.compaction !== undefined) return options.compaction;
    const inherited = pi.getFlag(CHILD_COMPACTION_FLAG);
    if (pi.getFlag(CHILD_FLAG) === true && typeof inherited === "string" && inherited.length > 0) {
      if (inherited === "host" || inherited === "spine") return inherited;
      throw new Error(`Unsupported Pi Spine compaction mode: ${inherited}`);
    }
    return "spine";
  };
  // Ownership is decided at session_start, after every extension factory has
  // registered its synchronous mode responder. Load order cannot select mode.
  const compactionOwnerEvent = "pi:compaction-owner:v1";
  const configToml = loadSpineConfigToml();
  const runtimeFactory = options.runtimeFactory ?? {
    create: (thread: string) => createNodeSpineRuntime({
      thread,
      features: ["jit", "spawn"],
      configToml,
    }),
  };

  pi.registerFlag(CHILD_FLAG, {
    description: "Run as a Spine Spawn child",
    type: "boolean",
    default: false,
  });
  pi.registerFlag(CHILD_COMPACTION_FLAG, {
    description: "Compaction ownership inherited by a Spine Spawn child running the canonical extension module",
    type: "string",
  });
  pi.registerFlag(PARENT_PID_FLAG, {
    description: "PID of the Spine Spawn parent; the child exits when that process is gone",
    type: "string",
  });
  const slot: MutableSessionSlot = {
    mode: undefined,
    current: null,
    initialization: null,
    generation: 0,
    fault: null,
    notified: false,
    pendingSpineCompaction: null,
    compactionAbortCleanup: null,
    treeDisplay: new SpineTreeDisplay(),
    samplingPrefix: null,
  };
  registerSpineTools(pi, slot, configToml);
  const modes = new Map<string, PiSpineMode>();
  pi.on("session_start", (_event, ctx) => {
    const sessionId = ctx.sessionManager.getSessionId();
    const mode = modes.get(sessionId) ?? queryPiSpineMode(pi, ctx);
    modes.set(sessionId, mode);
    const previousMode = slot.mode;
    slot.mode = undefined;
    if (mode === "st") {
      // Inactive alone is insufficient: codemode/deferred tools remain callable.
      registerSpineTools(pi, slot, configToml, "hidden");
      slot.generation += 1;
      disposeCurrent(slot);
      slot.initialization = null;
      slot.treeDisplay.reset();
    } else {
      const compactionMode = getCompactionMode();
      if (compactionMode === "spine") {
        const claim: { owner?: string } = {};
        pi.events.emit(compactionOwnerEvent, claim);
        if (claim.owner !== undefined && claim.owner !== "@spinejit/pi-spinejit") {
          throw new Error(`Pi compaction plugin conflict: @spinejit/pi-spinejit cannot load with ${claim.owner}. Enable only one compaction plugin.`);
        }
      }
      if (previousMode === "st") registerSpineTools(pi, slot, configToml);
    }
    slot.mode = mode;
  });
  pi.events.on(SPINE_TREE_VIEW_REQUEST, (request) => {
    if (slot.mode !== "sdk" || slot.current === null || slot.fault !== null) return;
    slot.treeDisplay.offer(request, slot.generation, slot.current.latestContext.projection);
  });
  pi.events.on(SPINE_COMPACTION_INPUT_REQUEST, (rawRequest) => {
    if (slot.mode !== "sdk" || slot.current === null || slot.fault !== null) return;
    const compactionMode = getCompactionMode();
    if (compactionMode !== "host") return;
    if (!isCompactionInputRequest(rawRequest)) return;
    if (rawRequest.sessionId !== slot.current.sessionId) return;
    const projection = tryProjectCompactionInputSync(slot.current, rawRequest, compactionMode);
    if (projection !== null) {
      rawRequest.accept(projection);
    }
  });
  registerSpineTreeNavigation(pi);
  registerLifecycleHandlers(
    pi,
    slot,
    runtimeFactory,
    getCompactionMode,
    options.onSessionReady,
    options.onSamplingCommitPublication,
    options.onSamplingCommit,
    publishCommitted,
    options.childInvocation,
  );
  pi.events.on(compactionOwnerEvent, (query) => {
    if (slot.mode === "sdk" && getCompactionMode() === "spine") {
      (query as { owner?: string }).owner ??= "@spinejit/pi-spinejit";
    }
  });
}

function registerSpineTools(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  configToml: string,
  exposure: "direct" | "hidden" = "direct",
): void {
  for (const tool of loadCanonicalSpineTools(configToml)) {
    const name = tool.name;
    if (!isSpineToolName(name)) throw new Error(`unknown Spine tool ${name}`);
    if (name === "spine_spawn") {
      // The tool only acknowledges: the Spawn is staged at tool_call, and the
      // children start after this turn commits their births (turn_end).
      pi.registerTool({
        name: tool.name,
        exposure,
        label: tool.label,
        description: tool.description,
        parameters: tool.parameters,
        executionMode: "sequential",
        async execute(_toolCallId, params) {
          const input = params as unknown as Record<string, unknown>;
          const tasks = decodeSpawnTasks(input);
          return {
            content: [{ type: "text", text: admittedToolResult(slot, name, input) }],
            details: spawnAcceptedDetails(tasks),
          };
        },
        renderCall(args, theme) {
          const record = isRecord(args) ? args : {};
          const tasks = Array.isArray(record.tasks) ? record.tasks : [];
          return renderSpawnCall(tasks.length, theme);
        },
        renderResult(result, _options, theme) {
          return renderSpawnAccepted(result.details, theme);
        },
      });
      continue;
    }
    pi.registerTool({
      name: tool.name,
      exposure,
      label: tool.label,
      description: tool.description,
      parameters: tool.parameters,
      renderShell: "self",
      async execute(_toolCallId, params) {
        return toolResult(admittedToolResult(slot, name, params as unknown as Record<string, unknown>));
      },
      renderCall() {
        return linesComponent([]);
      },
      renderResult(result, _options, theme, context) {
        if (context.isError) {
          const text = result.content[0];
          const message = text?.type === "text" ? text.text : `${tool.name} failed`;
          return linesComponent([theme.fg("error", message)]);
        }
        return linesComponent([]);
      },
    });
  }
}

function spawnRecoveryPolicy(
  ctx: ExtensionContext,
  pi: ExtensionAPI,
): SpawnRecoveryPolicy | undefined {
  if (
    !ctx.hasUI ||
    pi.getFlag(CHILD_FLAG) ||
    typeof ctx.ui.select !== "function"
  ) {
    return undefined;
  }
  return {
    async choose(failure, signal) {
      const choices = [
        ...(failure.continueable ? ["Continue"] : []),
        ...(failure.retryable ? ["Retry"] : []),
        "Abandon",
      ];
      const unavailable = failure.continueable || failure.continueReason === undefined
        ? ""
        : `; Continue unavailable: ${failure.continueReason}`;
      const choice = await ctx.ui.select(
        `Spine Spawn child ${failure.producer.join(".")} (${failure.task.summary}) ${failure.outcome}: ${failure.diagnostic.slice(0, 240)}${unavailable}`,
        choices,
        { signal },
      );
      if (choice === undefined) return undefined;
      if (choice === "Abandon") return { action: "abandon" };
      const guidance = await ctx.ui.input(
        `${choice} guidance (optional)`,
        "Leave empty to continue without guidance",
        { signal },
      );
      if (guidance === undefined) return undefined;
      return {
        action: choice.toLowerCase() as "continue" | "retry",
        ...(guidance.trim().length === 0 ? {} : { guidance: guidance.trim().slice(0, 4096) }),
      };
    },
  };
}

function loadCanonicalSpineTools(configToml: string): Array<{
  name: string;
  label: string;
  description: string;
  parameters: ReturnType<typeof Type.Unsafe>;
}> {
  const runtime = createNodeSpineRuntime({
    thread: "pi-tool-catalog",
    features: ["jit", "spawn"],
    configToml,
  });
  try {
    return runtime.toolCatalog().map((tool) => ({
      name: `spine_${tool.id}`,
      label: `Spine ${tool.id[0]?.toUpperCase() ?? ""}${tool.id.slice(1)}`,
      description: tool.description,
      parameters: Type.Unsafe(tool.parameters),
    }));
  } finally {
    runtime.dispose();
  }
}

function registerLifecycleHandlers(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  runtimeFactory: PiExtensionRuntimeFactory,
  getCompactionMode: () => PiCompactionOwnership,
  onSessionReady?: CreatePiExtensionOptions["onSessionReady"],
  onSamplingCommitPublication?: CreatePiExtensionOptions["onSamplingCommitPublication"],
  onSamplingCommit?: CreatePiExtensionOptions["onSamplingCommit"],
  publishCommitted?: (record: PostCommitRecord) => Promise<void>,
  childInvocation?: PiChildInvocationFactory,
): void {
  let childMode = false;
  let stopParentWatch: (() => void) | null = null;
  pi.on("session_start", async (_event, ctx) => {
    if (slot.mode !== "sdk") return;
    childMode = pi.getFlag(CHILD_FLAG) === true;
    if (childMode) {
      // Only a parent that declared its PID can be outlived; a child started by
      // hand (or in-process in tests) has nothing to bind to.
      const parentPid = pi.getFlag(PARENT_PID_FLAG);
      if (typeof parentPid === "string" && parentPid.length > 0) {
        stopParentWatch ??= watchParent({
          expectedParent: Number(parentPid),
          ppid: () => process.ppid,
          onOrphaned: endOrphanedChild,
        });
      }
    }
    await guardHook(pi, slot, ctx, { hook: "session_start", stage: "initialize_session" }, async () => {
      slot.fault = null;
      slot.notified = false;
      slot.pendingSpineCompaction = null;
      slot.compactionAbortCleanup?.();
      slot.compactionAbortCleanup = null;
      slot.samplingPrefix = null;
      const compactionMode = getCompactionMode();
      await beginSessionInitialization(slot, () => initializeSession(pi, slot, ctx, runtimeFactory, compactionMode, onSessionReady));
      if (slot.mode !== "sdk") return;
      const session = await requireSession(slot);
      await recoverChildren(pi, ctx, session, compactionMode, childInvocation);
      renderSpineTree(ctx, slot, session);
    });
  });
  pi.on("session_tree", async (_event, ctx) => {
    if (slot.mode !== "sdk") return;
    await guardHook(pi, slot, ctx, { hook: "session_tree", stage: "initialize_session" }, async () => {
      slot.fault = null;
      slot.notified = false;
      slot.pendingSpineCompaction = null;
      slot.compactionAbortCleanup?.();
      slot.compactionAbortCleanup = null;
      slot.samplingPrefix = null;
      const compactionMode = getCompactionMode();
      await beginSessionInitialization(slot, () => initializeSession(pi, slot, ctx, runtimeFactory, compactionMode, onSessionReady));
      if (slot.mode !== "sdk") return;
      const session = await requireSession(slot);
      await recoverChildren(pi, ctx, session, compactionMode, childInvocation);
      renderSpineTree(ctx, slot, session);
    });
  });
  pi.on("session_shutdown", (_event, ctx) => {
    stopParentWatch?.();
    stopParentWatch = null;
    if (slot.mode !== "sdk") return;
    // Direct/RPC reload may run while a context handler is suspended. Cancel
    // while its host ctx is still active; after invalidation ctx.abort throws.
    if (!ctx.isIdle()) ctx.abort();
    slot.fault = abortError("Pi Spine session shut down");
    slot.generation += 1;
    slot.pendingSpineCompaction = null;
    slot.compactionAbortCleanup?.();
    slot.compactionAbortCleanup = null;
    slot.samplingPrefix = null;
    disposeCurrent(slot);
    slot.initialization = null;
    slot.treeDisplay.reset();
  });
  pi.on("message_end", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    await guardHook(pi, slot, ctx, { hook: "message_end", stage: "observe_message" }, async () => {
      const session = await requireSession(slot);
      // A user or custom steering/follow-up message can follow a context-only message that Pi
      // persisted without notifying extension handlers. Admit that durable tail
      // first so live source order agrees with replay. Pi persists this event later.
      if (event.message.role === "user" || event.message.role === "custom") {
        await observePersistedPiSources(session, ctx, getCompactionMode());
      }
      await session.lifecycle.observeMessage(event.message as PiAgentMessage);
    });
  });
  pi.on("context", async (event, ctx): Promise<{ messages?: ContextEvent["messages"] }> => {
    if (slot.mode !== "sdk") return {};
    try {
      const compactionMode = getCompactionMode();
      const session = await requireSession(slot);
      await observePersistedPiSources(session, ctx, compactionMode);
      await session.lifecycle.previewContext();
      assertCurrentSession(slot, session);
      const branch = ctx.sessionManager.getBranch();
      const cells = session.materializeCells(branch);
      const messages = compactionMode === "host"
        ? preserveUpstreamCheckpointTransform(cells, event.messages, branch)
        : cells.map((item) => item.message);
      // Pi calls the context hook exactly once per agent-loop model request, and every
      // such request ends in turn_end, so the hook opens the sampling. Provider
      // requests are not samplings: Pi's cache warmer replays the last one through
      // before_provider_request without a turn.
      slot.samplingPrefix = structuredClone(branch);
      await session.lifecycle.beginSampling();
      renderSpineTree(ctx, slot, session);
      return {
        messages: structuredClone(messages) as unknown as ContextEvent["messages"],
      };
    } catch (cause) {
      // Shutdown already cancelled this operation, and its ctx is now stale.
      if (slot.current === null && isAbortError(slot.fault)) return { messages: [] };
      faultAndAbort(pi, slot, ctx, { hook: "context", stage: "preview_context" }, cause);
      return { messages: [] };
    }
  });
  pi.on("agent_settled", async (event, ctx) => {
    if (slot.mode !== "sdk" || slot.current === null) return;
    const { children, latestContext } = slot.current;
    if (event.aborted) children.stop();
    const entered = enteredArrivals(ctx, getCompactionMode());
    children.settle(
      unarrivedBirths(latestContext.projection).filter((birth) => !entered.has(birth.producer.join("."))),
      event.aborted,
    );
    if (event.aborted) return;
    // Without a UI (print mode, Spawn children) Pi exits once the agent settles.
    // Hold it until a running child arrives; that arrival starts the next turn.
    if (!ctx.hasUI) await children.next();
  });
  pi.on("before_agent_start", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    const session = await requireSession(slot);
    await observePersistedPiSources(session, ctx, getCompactionMode());
    const options = event.systemPromptOptions;
    if (options === undefined) return;
    // An earlier handler that returned { systemPrompt } makes Pi send that text
    // as the whole prompt and ignore appendSystemPrompt, so extend it instead.
    if (options.forceSystemPrompt !== undefined) {
      return { systemPrompt: session.runtime.extendSystemPrompt(event.systemPrompt) };
    }
    options.appendSystemPrompt = session.runtime.extendSystemPrompt(options.appendSystemPrompt ?? "");
    return undefined;
  });
  pi.on("tool_call", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    try {
      const admission = controlToolAdmission(slot, ctx, event.toolName, event.input, getCompactionMode());
      if (admission !== undefined) return admission;
      await (await requireSession(slot)).lifecycle.registerToolCall(
        event.toolCallId,
        event.toolName,
        event.input,
      );
      return undefined;
    } catch (cause) {
      if (cause instanceof PiSpineToolLimitError) {
        return { block: true, reason: cause.message };
      }
      if (cause instanceof PiSamplingLifecycleError && cause.cause instanceof SpineToolInputError) {
        return { block: true, reason: cause.cause.message };
      }
      faultAndAbort(pi, slot, ctx, { hook: "tool_call", stage: "register_tool_call" }, cause);
      if ((PI_SPINE_TOOL_NAMES as readonly string[]).includes(event.toolName)) {
        return { block: true, reason: "Spine lifecycle fault", terminate: true };
      }
      return undefined;
    }
  });
  pi.on("tool_result", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    await guardHook(pi, slot, ctx, { hook: "tool_result", stage: "finish_tool_call" }, async () => {
      await (await requireSession(slot)).lifecycle.finishToolCall(event.toolCallId, !event.isError);
    });
  });
  pi.on("turn_end", async (event, ctx) => {
    if (slot.mode !== "sdk") return;
    const boundary = { hook: "turn_end", stage: "finish_sampling" };
    await guardHook(pi, slot, ctx, boundary, async () => {
      const commit = await (await requireSession(slot)).lifecycle.finishTurn({
        message: event.message as PiAgentMessage,
        aborted: ctx.signal?.aborted === true,
      });
      if (commit === null || commit.type !== "committed") return;
      boundary.stage = "launch_children";
      launchChildren(pi, ctx, slot, await requireSession(slot), commit.projection, getCompactionMode(), childInvocation);
      const commitInfo = {
        sessionId: ctx.sessionManager.getSessionId(),
        commit,
        entries: ctx.sessionManager.getBranch(),
      };
      boundary.stage = "sampling_commit_publication";
      const publication = await onSamplingCommitPublication?.(commitInfo);
      if (publication !== undefined) {
        if (publishCommitted === undefined) {
          throw new Error("Canonical committed publication requires an active Host owner boundary");
        }
        const rawRecord = commit.record;
        if (rawRecord.type !== "sampling_commit") {
          renderSpineTree(ctx, slot, await requireSession(slot));
          return;
        }
        const sampling = rawRecord.record;
        const operationId = [
          "spine.canonical",
          ctx.sessionManager.getSessionId(),
          sampling.commit_id.thread,
          sampling.epoch,
          sampling.commit_id.value,
        ].join(":");
        boundary.stage = "publish_committed";
        await publishCommitted({
          schema: "spine-tree-post-commit/v1",
          effectType: publication.effectType,
          receipt: {
            schema: "spine-tree-receipt/v1",
            receiptId: `receipt:${operationId}`,
            operationId,
            effectId: commit.transactionId,
            targetOwner: "spine.canonical",
            status: "committed",
            commitId: sampling.commit_id.value,
            ...(publication.binding === undefined ? {} : { binding: publication.binding }),
          },
          record: {
            schema: "spine.canonical.sampling-commit/v1",
            sessionId: ctx.sessionManager.getSessionId(),
            transactionId: commit.transactionId,
            record: sampling,
          },
          projection: commit.projection,
          ...(publication.binding === undefined ? {} : { binding: publication.binding }),
        });
      }
      boundary.stage = "sampling_commit_observer";
      await onSamplingCommit?.(commitInfo);
      boundary.stage = "render_tree";
      renderSpineTree(ctx, slot, await requireSession(slot));
    });
  });
  pi.on(
    "session_before_compact",
    async (
      event: SessionBeforeCompactEvent,
      ctx: ExtensionContext,
    ): Promise<{ cancel?: boolean; compaction?: CompactionResult } | undefined> => {
    if (slot.mode !== "sdk") return;
    let session: ActivePiSession;
    try {
      session = await requireSession(slot);
    } catch (cause) {
      faultAndAbort(pi, slot, ctx, { hook: "session_before_compact", stage: "require_session" }, cause);
      return { cancel: true };
    }
    // Compact requires every birth to have arrived; it runs again once they have.
    const pending = unarrivedBirths(session.latestContext.projection);
    if (pending.length > 0) {
      if (ctx.hasUI) ctx.ui.notify(`Spine compaction waits for spawned children ${formatBirths(pending)}`, "warning");
      return { cancel: true };
    }
    const compactionMode = getCompactionMode();
    if (compactionMode === "host") {
      try {
        const projected = await projectCompactionInputAsync(
          slot,
          session,
          { branchEntries: event.branchEntries, preparation: event.preparation },
          compactionMode,
        );
        if (event.signal?.aborted === true) {
          return { cancel: true };
        }
        assertCurrentSession(slot, session);
        assertCompactionBranch(event, ctx);
        event.preparation.messagesToSummarize.splice(
          0,
          event.preparation.messagesToSummarize.length,
          ...(projected.messagesToSummarize as unknown as typeof event.preparation.messagesToSummarize),
        );
        if (event.preparation.isSplitTurn) {
          event.preparation.turnPrefixMessages.splice(
            0,
            event.preparation.turnPrefixMessages.length,
            ...(projected.turnPrefixMessages as unknown as typeof event.preparation.turnPrefixMessages),
          );
        }
        return undefined;
      } catch (cause) {
        if (isPiCompactionHostAbort(event, cause)) return { cancel: true };
        notifyPiCompactionFailure(ctx, cause);
        return { cancel: true };
      }
    }
    let summaryResult: { summary: string; usage?: CompactionResult["usage"] };
    let retained: ReturnType<typeof retainedPiMessages>;
    try {
      summaryResult = await summarizePiCompaction(slot, session, event, ctx, compactionMode);
      if (event.signal?.aborted === true) {
        return { cancel: true };
      }
      assertCurrentSession(slot, session);
      assertCompactionBranch(event, ctx);
      retained = retainedPiMessages(event);
    } catch (cause) {
      if (isPiCompactionHostAbort(event, cause)) return { cancel: true };
      notifyPiCompactionFailure(ctx, cause);
      return { cancel: true };
    }
    try {
      const replacementMessages: PiAgentMessage[] = [
        {
          role: "compactionSummary",
          summary: summaryResult.summary,
          tokensBefore: event.preparation.tokensBefore,
          timestamp: Date.now(),
        },
        ...retained.messages,
      ];
      const source = await session.lifecycle.sourceSnapshot();
      assertCurrentSession(slot, session);
      assertCompactionBranch(event, ctx);
      const barrier = buildCompactBarrier(source, replacementMessages.length);
      await session.lifecycle.compact(barrier, replacementMessages, [null, ...retained.entryIds]);
      slot.pendingSpineCompaction = {
        summary: summaryResult.summary,
        firstKeptEntryId: retained.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
      };
      renderSpineTree(ctx, slot, session);
      const onAbort = () => {
        if (slot.pendingSpineCompaction === null) return;
        slot.pendingSpineCompaction = null;
        slot.compactionAbortCleanup = null;
        faultAndAbort(pi, slot, ctx, { hook: "session_before_compact", stage: "post_compact_abort" }, new Error("Pi compaction aborted after Spine compact completed"));
      };
      event.signal.addEventListener("abort", onAbort, { once: true });
      slot.compactionAbortCleanup = () => event.signal.removeEventListener("abort", onAbort);
      if (event.signal.aborted) {
        onAbort();
        return { cancel: true };
      }
      // Without a kept entry Pi records the compaction itself as the first kept entry: nothing before it is kept.
      const compaction = {
        summary: summaryResult.summary,
        firstKeptEntryId: retained.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
      } as CompactionResult;
      if (summaryResult.usage !== undefined) compaction.usage = summaryResult.usage;
      return {
        compaction,
      };
    } catch (cause) {
      if (slot.pendingSpineCompaction === null && isPiCompactionHostAbort(event, cause)) {
        return { cancel: true };
      }
      faultAndAbort(pi, slot, ctx, { hook: "session_before_compact", stage: "compact" }, cause);
      return { cancel: true };
    }
  });
  pi.on("session_compact", async (event: SessionCompactEvent, ctx: ExtensionContext) => {
    if (slot.mode !== "sdk") return;
    const compactionMode = getCompactionMode();
    if (compactionMode === "host") {
      await guardHook(pi, slot, ctx, { hook: "session_compact", stage: "commit_host_compaction" }, async () => {
        const session = await requireSession(slot);
        const branch = ctx.sessionManager.getBranch();
        const resolved = resolveHostCompactionBranch(branch);
        if (resolved.compactionIndex > 0) {
          await observePiBranchSources(
            session,
            ctx.sessionManager.getSessionId(),
            resolved.branch.slice(0, resolved.compactionIndex),
            compactionMode,
          );
        }
        const source = await session.lifecycle.sourceSnapshot();
        assertCurrentSession(slot, session);
        const replacements = hostCompactionReplacements(resolved.branch.slice(0, resolved.compactionIndex + 1), resolved.compactionEntry);
        const barrier = buildCompactBarrier(source, replacements.messages.length);
        await session.lifecycle.compact(barrier, replacements.messages, replacements.entryIds);
        if (resolved.compactionIndex + 1 < resolved.branch.length) {
          await observePersistedPiSources(session, ctx, compactionMode);
        }
        renderSpineTree(ctx, slot, session);
      });
      return;
    }
    if (slot.pendingSpineCompaction !== null) {
      const expected = slot.pendingSpineCompaction;
      slot.pendingSpineCompaction = null;
      slot.compactionAbortCleanup?.();
      slot.compactionAbortCleanup = null;
      const mismatch = spineCompactionMismatch(expected, event, ctx.sessionManager.getBranch());
      if (mismatch !== null) {
        faultAndAbort(pi, slot, ctx, { hook: "session_compact", stage: "validate_interception" }, new Error(mismatch));
      }
      return;
    }
    if (slot.fault !== null) return;
    faultAndAbort(pi, slot, ctx, { hook: "session_compact", stage: "validate_interception" }, new Error("Pi native compaction completed without Spine interception"));
  });
}

async function summarizePiCompaction(
  slot: MutableSessionSlot,
  session: ActivePiSession,
  event: SessionBeforeCompactEvent,
  ctx: ExtensionContext,
  compactionMode: PiCompactionOwnership,
): Promise<{ summary: string; usage?: CompactionResult["usage"] }> {
  const model = ctx.model;
  if (model === undefined) throw new Error("Pi compaction requires an active model");
  await observePiBranchSources(session, ctx.sessionManager.getSessionId(), event.branchEntries, compactionMode);
  await session.lifecycle.previewContext();
  assertCurrentSession(slot, session);
  const visible = session.materializeMessages(event.branchEntries)
    .filter((message) => !isPiHostSystemMessage(message));
  const tools = currentPiToolDeclarations(event.branchEntries);
  const previous = event.preparation.previousSummary === undefined
    ? ""
    : `\n\nPrevious summary:\n${event.preparation.previousSummary}`;
  const response = await ctx.modelRegistry.complete(
    model,
    {
      ...(tools.length > 0 ? { tools } : {}),
      messages: [
        ...convertToLlm(visible as unknown as Parameters<typeof convertToLlm>[0]),
        {
          role: "user",
          content: [{
            type: "text",
            text: `Create a concise structured continuation summary for this session.${previous}`,
          }],
          timestamp: Date.now(),
        },
      ],
    },
    {
      maxTokens: model.maxTokens,
      signal: event.signal,
      cacheRetention: "none",
      sessionId: randomUUID(),
    },
  );
  if (event.signal?.aborted === true || response.stopReason === "aborted") {
    throw abortError("Pi compaction summarization aborted");
  }
  if (response.stopReason === "error") {
    const detail = typeof response.errorMessage === "string" ? response.errorMessage.trim() : "";
    throw new Error(detail.length > 0 ? detail : "Pi compaction model returned stopReason=error");
  }
  const summary = response.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (summary.length === 0) throw new Error("Pi compaction model returned an empty summary");
  const usage = response.usage as CompactionResult["usage"];
  return usage === undefined ? { summary } : { summary, usage };
}

type PiToolDeclaration = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
};

function currentPiToolDeclarations(branchEntries: readonly SessionEntry[]): PiToolDeclaration[] {
  const tools = new Map<string, PiToolDeclaration>();
  for (const entry of branchEntries) {
    for (const message of sessionEntryToContextMessages(entry)) {
      if (!isPiHostSystemMessage(message)) continue;
      const system = message as {
        toolsRemoved?: readonly { name: string }[];
        toolsAdded?: readonly PiToolDeclaration[];
      };
      for (const removed of system.toolsRemoved ?? []) tools.delete(removed.name);
      for (const added of system.toolsAdded ?? []) tools.set(added.name, added);
    }
  }
  return [...tools.values()];
}

/**
 * The raw messages a Spine compaction keeps after its summary. The summary covers the whole
 * model context, so a finished turn keeps nothing; an unfinished turn (tool calls running, a
 * failed response Pi retries) keeps its own messages from where it began, never earlier
 * than Pi's kept range, so the turn can go on. Older raw history would bring back nodes
 * that closed and folded.
 */
function retainedPiMessages(
  event: {
    branchEntries: readonly SessionEntry[];
    preparation: { firstKeptEntryId: string };
    willRetry?: boolean;
  },
): { messages: PiAgentMessage[]; entryIds: (string | null)[]; firstKeptEntryId: string | undefined } {
  const projection = buildSessionProjection([...event.branchEntries]);
  const entries = projection.entries.map((entry) => ({
    id: entry.sourceEntry.id,
    messages: entry.messages.filter((message) => !isPiHostSystemMessage(message)) as PiAgentMessage[],
  }));
  const kept = entries.findIndex((entry) => entry.id === event.preparation.firstKeptEntryId);
  if (kept < 0) throw new Error("Pi compaction first-kept entry is missing from the active branch");
  const none = { messages: [], entryIds: [], firstKeptEntryId: undefined };
  const last = entries.flatMap((entry) => entry.messages).at(-1);
  if (last === undefined || (event.willRetry !== true && finishedTurn(last))) return none;
  let turn = 0;
  entries.forEach((entry, index) => {
    if (entry.messages.some((message) => message.role === "user")) turn = index;
  });
  const start = Math.max(kept, turn);
  const messages: PiAgentMessage[] = [];
  const entryIds: (string | null)[] = [];
  for (const entry of entries.slice(start)) {
    for (const message of entry.messages) {
      messages.push(message);
      entryIds.push(entry.id);
    }
  }
  return { messages, entryIds, firstKeptEntryId: entries[start]?.id };
}

function finishedTurn(message: PiAgentMessage): boolean {
  if (message.role !== "assistant") return false;
  const reply = message as { stopReason?: string; content?: unknown };
  if (reply.stopReason === "error" || reply.stopReason === "toolUse") return false;
  return !(Array.isArray(reply.content) && reply.content.some((part) => (part as { type?: string }).type === "toolCall"));
}

function projectedPiMessages(branch: readonly PiBranchEntry[]): Map<string, PiAgentMessage[]> {
  const projected = new Map<string, PiAgentMessage[]>();
  for (const entry of buildSessionProjection(branch as SessionEntry[]).entries) {
    projected.set(
      entry.sourceEntry.id,
      entry.messages.filter((message) => !isPiHostSystemMessage(message)) as PiAgentMessage[],
    );
  }
  return projected;
}

async function observePersistedPiSources(
  session: ActivePiSession,
  ctx: ExtensionContext,
  compactionMode: PiCompactionOwnership,
): Promise<void> {
  await observePiBranchSources(session, ctx.sessionManager.getSessionId(), ctx.sessionManager.getBranch(), compactionMode);
}

async function observePiBranchSources(
  session: ActivePiSession,
  sessionId: string,
  branch: readonly PiBranchEntry[],
  compactionMode: PiCompactionOwnership,
): Promise<void> {
  const plan = buildPiReplayPlan({
    currentSessionId: sessionId,
    branch,
    messagesForEntry: (entry) => sessionEntryToContextMessages(entry as SessionEntry) as PiAgentMessage[],
    compactionMode,
  });
  await session.lifecycle.observePersistedSources(plan.sources);
}

// Host edits can change the rendered view without changing the core plan.
// Bind entry ids and project that view from one synchronous branch snapshot.
function materializeCellsFromBranch(
  publication: PublishedContext,
  bindings: PiSourceBindings,
  branch: readonly PiBranchEntry[],
  compactionMode: PiCompactionOwnership,
): MaterializedPiContextCell[] {
  assignMissingPiSourceEntryIds(bindings, branch, compactionMode);
  return materializePiContextCells(publication, bindings, {
    projectedMessages: projectedPiMessages(branch),
  });
}

function materializeFromBranch(
  publication: PublishedContext,
  bindings: PiSourceBindings,
  branch: readonly PiBranchEntry[],
  compactionMode: PiCompactionOwnership,
): PiAgentMessage[] {
  return materializeCellsFromBranch(publication, bindings, branch, compactionMode).map((item) => item.message);
}

function assignMissingPiSourceEntryIds(
  bindings: PiSourceBindings,
  branch: readonly PiBranchEntry[],
  compactionMode: PiCompactionOwnership,
): void {
  let sources: { entryId: string | null }[];
  try {
    sources = buildPiReplayPlan({
      currentSessionId: "pi-projection",
      branch,
      messagesForEntry: (entry) =>
        sessionEntryToContextMessages(entry as SessionEntry) as PiAgentMessage[],
      compactionMode,
    }).sources;
  } catch {
    return;
  }
  bindings.assignEntryIds(sources.map((source) => source.entryId));
}

async function initializeSession(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  runtimeFactory: PiExtensionRuntimeFactory,
  compactionMode: PiCompactionOwnership,
  onSessionReady?: CreatePiExtensionOptions["onSessionReady"],
): Promise<ActivePiSession> {
  const sessionId = ctx.sessionManager.getSessionId();
  const plan = buildPiReplayPlan({
    currentSessionId: sessionId,
    branch: ctx.sessionManager.getBranch(),
    messagesForEntry: (entry) =>
      sessionEntryToContextMessages(entry as SessionEntry) as PiAgentMessage[],
    compactionMode,
  });
  let runtime: NodeSpineRuntime | null = null;
  let runtimeThread: string | null = null;
  let latestContext: HostContextEnvelope<PiAgentMessage> | null = null;

  try {
    const recovered = await recoverPiSession({
      plan,
      runtimeFactory(thread) {
        runtimeThread = thread;
        runtime = runtimeFactory.create(thread);
        return runtime.client;
      },
      async adapterFactory(client, bindings) {
        const adapter = await createPiSpineAdapter({
          enabled: true,
          runtime: client,
          host: {
            async claimOwnership(claim) {
              if (claim.context !== "exclusive-final" || claim.compaction !== "exclusive") {
                throw new Error("Pi Spine received an invalid ownership claim");
              }
            },
            async appendCustomEntry(type, entry) {
              pi.appendEntry(type, entry);
            },
            async materializeContext(context) {
              return materializeFromBranch(context, bindings, ctx.sessionManager.getBranch(), compactionMode);
            },
            async replaceContext(context) {
              const installed = structuredClone(context);
              if (latestContext === null) {
                latestContext = installed;
              } else {
                Object.assign(latestContext, installed);
              }
            },
          },
        });
        if (adapter === null) {
          throw new Error("Pi Spine adapter unexpectedly disabled");
        }
        return adapter;
      },
    });
    if (runtime === null || latestContext === null) {
      throw new Error("Pi Spine recovery did not install runtime context");
    }
    const initialContext: PublishedContext = latestContext as HostContextEnvelope<PiAgentMessage>;
    const active: ActivePiSession = {
      sessionId,
      lifecycle: new PiSamplingLifecycle(recovered.adapter, recovered.bindings, recovered.source, {
        contextReady: true,
      }),
      runtime,
      children: new SpawnChildren((arrival, wake) => deliverArrival(pi, slot, active, arrival, wake)),
      latestContext: initialContext,
      materializeMessages(branch: readonly PiBranchEntry[]) {
        return materializeFromBranch(initialContext, recovered.bindings, branch, compactionMode);
      },
      materializeCells(branch: readonly PiBranchEntry[]) {
        return materializeCellsFromBranch(initialContext, recovered.bindings, branch, compactionMode);
      },
    };
    if (onSessionReady && runtimeThread !== null) {
      await onSessionReady({
        sessionId,
        thread: runtimeThread,
        epoch: recovered.source.epoch,
        scopeCursor: [...initialContext.projection.cursor],
        runtime,
        entries: ctx.sessionManager.getBranch(),
        projectCompactionInput: (query) => projectCompactionInputAsync(slot, active, query, compactionMode),
      });
    }
    return active;
  } catch (cause) {
    (runtime as NodeSpineRuntime | null)?.dispose();
    throw cause;
  }
}

function childRuntimeFlags(ctx: ExtensionContext): string[] {
  const flags: string[] = [];
  const model = ctx.model;
  if (model !== undefined) {
    flags.push("--provider", model.provider, "--model", model.id);
  }
  if (ctx.thinkingLevel !== undefined) {
    flags.push("--thinking", ctx.thinkingLevel);
  }
  return flags;
}

/** One attempt of one child: a fresh session from the birth prefix, or the same session continued. */
async function executePiChild(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  scope: ChildSessionScope,
  birth: ChildBirthRef,
  prefix: readonly unknown[] | null,
  peers: readonly SpawnTask[],
  task: SpawnTask,
  child: SpawnChildContext,
  sessionIds: Map<number, string>,
  compactionMode: PiCompactionOwnership,
  childInvocation?: PiChildInvocationFactory,
): Promise<SpawnChildTerminal> {
  const producer = child.producer.join(".");
  const destPath = childSessionPath(scope, birth, child.attempt);
  let sessionId: string;
  let prompt: string;
  const assignment = spineChildAssignmentText(task, peers);
  if (child.mode === "initial" || child.mode === "retry") {
    if (prefix === null) throw new Error(`Pi Spawn child ${producer} has no birth context to start from`);
    sessionId = await writeChildPrefixSession({
      cwd: ctx.cwd,
      destPath,
      entries: prefix,
      birth: child.producer,
      ...(scope.parentSessionFile === undefined ? {} : { parentSession: scope.parentSessionFile }),
    });
    sessionIds.set(child.attempt, sessionId);
    prompt = assignment;
  } else {
    try {
      const inspection = await inspectChildSession({
        cwd: ctx.cwd,
        destPath,
        expectedId: sessionIds.get(child.attempt) ?? await readChildSessionIdentity(destPath),
        assignment,
        compactionMode,
      });
      sessionId = inspection.id;
      prompt = inspection.assignmentPresent
        ? buildChildContinuation(child.guidance)
        : buildChildContinuation(child.guidance, assignment);
    } catch (cause) {
      const diagnostic = cause instanceof Error ? cause.message : String(cause);
      return {
        outcome: "errored",
        diagnostic,
        executionRef: `${producer}:attempt-${child.attempt}:missing-session`,
        recovery: { continueable: false, reason: diagnostic },
      };
    }
  }
  const activeExtensionPath = resolveActiveExtensionPath(pi);
  const defaultExtensionPath = activeExtensionPath ?? EXTENSION_MODULE_PATH;
  const invocation: PiChildInvocation = childInvocation === undefined
    ? piInvocation()
    : await childInvocation({
      producer,
      attempt: child.attempt,
      mode: child.mode,
      sessionId,
      sessionPath: destPath,
      assignment,
      task,
    });
  if (typeof invocation.command !== "string" || invocation.command.length === 0) {
    throw new Error("Pi Spawn child invocation requires a command");
  }
  const invocationArgs = invocation.args ?? [];
  const rawExtensionPaths = invocation.extensionPaths ?? [defaultExtensionPath];
  if (rawExtensionPaths.some((path) => typeof path !== "string" || path.length === 0)) {
    throw new Error("Pi Spawn child invocation extension paths must be non-empty strings");
  }
  const extraExtensionPaths = filterChildExtensionPaths(rawExtensionPaths, invocationArgs);
  const canonicalDefaultModule = canonicalizeExtensionPath(EXTENSION_MODULE_PATH);
  const usesCanonicalModule = [
    ...extractCliExtensionPaths(invocationArgs),
    ...rawExtensionPaths,
  ].some((path) => canonicalizeExtensionPath(path) === canonicalDefaultModule);
  const childCompactionArgs = compactionMode === "host" && usesCanonicalModule
    ? [`--${CHILD_COMPACTION_FLAG}=host`]
    : [];
  const tools = pi.getActiveTools();
  const result = await pi.exec(
    invocation.command,
    [
      ...invocationArgs,
      "--mode",
      "json",
      "-p",
      "--session",
      destPath,
      ...extraExtensionPaths.flatMap((path) => ["--extension", path]),
      `--${CHILD_FLAG}=true`,
      `--${PARENT_PID_FLAG}=${process.pid}`,
      ...childCompactionArgs,
      // The child runs with exactly the parent's active tools.
      ...(tools.length === 0 ? ["--no-tools"] : ["--tools", tools.join(",")]),
      ...childRuntimeFlags(ctx),
      prompt,
    ],
    { cwd: ctx.cwd, signal: child.signal },
  );
  const executionRef = `${producer}:attempt-${child.attempt}:${sessionId}`;
  // The child's own session is its result record, the same one recovery reads.
  const { open, terminal: end } = readChildState(destPath);
  // pi.exec kills the child only through child.signal: a cancelled child that had not ended is aborted.
  if (child.signal.aborted && end?.outcome !== "completed") return { outcome: "aborted", executionRef };
  const terminal: SpawnChildTerminal = end ?? {
    outcome: "errored",
    diagnostic: open > 0
      ? `Pi Spawn child exited while ${open} of its own children had not arrived`
      : "Pi Spawn child exited without a final reply",
  };
  if (result.code === 0) return { ...terminal, executionRef };
  // A failed exit says why; a completed child keeps its memory.
  const stderr = result.stderr.trim();
  const exit = stderr.length > 0 ? stderr : `Pi child exited with code ${result.code}`;
  return { ...terminal, diagnostic: terminal.diagnostic === undefined ? exit : `${terminal.diagnostic}; ${exit}`, executionRef };
}

const CONTROL_TOOLS = ["spine_open", "spine_close", "spine_next", "spine_spawn"] as const;

function controlToolAdmission(
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  toolName: string,
  input: Record<string, unknown>,
  compactionMode: PiCompactionOwnership,
): { block: true; reason: string } | undefined {
  if (!CONTROL_TOOLS.includes(toolName as (typeof CONTROL_TOOLS)[number])) return undefined;
  operationFromPiToolCall(toolName as (typeof CONTROL_TOOLS)[number], input);
  const fault = slot.fault ?? slot.current?.lifecycle.fault ?? null;
  if (fault !== null) {
    const detail = fault instanceof Error ? fault.message : String(fault);
    return { block: true, reason: `Spine durability is faulted: ${detail}` };
  }
  if (slot.current === null) return undefined;
  const reason = spineToolRefusal(
    slot.current.latestContext.projection,
    toolName as (typeof CONTROL_TOOLS)[number],
    enteredArrivals(ctx, compactionMode),
    (ctx.sessionManager.getHeader() as { birth?: number[] } | null)?.birth ?? null,
    slot.current.lifecycle.responseCalls,
  );
  return reason === null ? undefined : { block: true, reason };
}

function childScope(ctx: ExtensionContext): ChildSessionScope {
  const parentSessionFile = ctx.sessionManager.getSessionFile();
  return {
    parentSessionId: ctx.sessionManager.getSessionId(),
    ...(parentSessionFile === undefined ? {} : { parentSessionFile }),
  };
}

/** Names each birth by the Pi entry at its sampling's first source boundary on the current branch. */
/** The session's branch as the Spine sources it holds, each with its Pi entry. */
function branchSources(ctx: ExtensionContext, compactionMode: PiCompactionOwnership): PiReplaySource[] {
  return buildPiReplayPlan({
    currentSessionId: ctx.sessionManager.getSessionId(),
    branch: ctx.sessionManager.getBranch(),
    messagesForEntry: (entry) =>
      sessionEntryToContextMessages(entry as SessionEntry) as PiAgentMessage[],
    compactionMode,
  }).sources;
}

/** Producers whose arrival is in the session's source, admitted or not yet committed. */
function enteredArrivals(ctx: ExtensionContext, compactionMode: PiCompactionOwnership): Set<string> {
  return new Set(branchSources(ctx, compactionMode).flatMap((source) => {
    const arrival = arrivalOf(source.message);
    return arrival === null ? [] : [arrival.producer.join(".")];
  }));
}

function birthRefs(
  ctx: ExtensionContext,
  births: readonly SpawnBirth[],
  compactionMode: PiCompactionOwnership,
): ChildBirthRef[] {
  const entries = new Map(branchSources(ctx, compactionMode).map((source) => [source.boundary, source.entryId]));
  return births.map((birth) => {
    const origin = entries.get(birth.start);
    if (origin === undefined || origin === null) {
      throw new Error(`Pi Spawn birth ${birth.producer.join(".")} has no session entry at boundary ${birth.start}`);
    }
    return { origin, producer: birth.producer };
  });
}

/** Starts the children whose births this commit made; the sampling prefix is their fixed birth context. */
function launchChildren(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  slot: MutableSessionSlot,
  session: ActivePiSession,
  projection: SpineProjection,
  compactionMode: PiCompactionOwnership,
  childInvocation?: PiChildInvocationFactory,
): void {
  const births = unarrivedBirths(projection);
  if (births.length === 0) return;
  const prefix = slot.samplingPrefix;
  const scope = childScope(ctx);
  const refs = new Map(birthRefs(ctx, births, compactionMode).map((ref) => [ref.producer.join("."), ref]));
  const recovery = spawnRecoveryPolicy(ctx, pi);
  session.children.launch(births, (birth, peers, signal) => {
    const ref = refs.get(birth.producer.join("."))!;
    const sessionIds = new Map<number, string>();
    return runSpawnChild({
      producer: birth.producer,
      task: birth.task,
      signal,
      ...(recovery === undefined ? {} : { recovery }),
      executor: {
        execute: (task, child) =>
          executePiChild(pi, ctx, scope, ref, prefix, peers, task, child, sessionIds, compactionMode, childInvocation),
      },
    });
  });
}

/**
 * After a restart no child of this session is running. Each child's newest
 * session is read as its first attempt, without running again: one that
 * ended arrives as it ended, one that did not arrives aborted. Both failures
 * await a recovery decision, and without a UI are abandoned. An arrival read
 * from a child's record does not wake the parent; one from a child that ran
 * again after a Continue or Retry does, like any running child's.
 */
async function recoverChildren(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  session: ActivePiSession,
  compactionMode: PiCompactionOwnership,
  childInvocation?: PiChildInvocationFactory,
): Promise<void> {
  const births = unarrivedBirths(session.latestContext.projection);
  if (births.length === 0) return;
  const scope = childScope(ctx);
  const refs = birthRefs(ctx, births, compactionMode);
  const recovery = spawnRecoveryPolicy(ctx, pi);
  for (const [index, birth] of births.entries()) {
    const ref = refs[index]!;
    const latest = await latestChildSession(scope, ref);
    const sessionIds = new Map<number, string>();
    let ran = false;
    session.children.start(birth, (signal) => runSpawnChild({
      producer: birth.producer,
      task: birth.task,
      signal,
      ...(recovery === undefined ? {} : { recovery }),
      executor: {
        async execute(task, child) {
          if (child.mode === "initial") {
            const terminal: SpawnChildTerminal = (latest === null ? null : readChildState(latest.path).terminal) ??
              { outcome: "aborted", diagnostic: "the parent session restarted before this child returned" };
            // The birth prefix is not kept outside the child session, so a restarted child can only be continued.
            return {
              ...terminal,
              recovery: latest === null
                ? { continueable: false, retryable: false, reason: "no child session was saved" }
                : { continueable: true, retryable: false },
            };
          }
          // Continue is offered only for a saved session.
          ran = true;
          return executePiChild(pi, ctx, scope, ref, null, [], task, {
            ...child,
            attempt: latest!.attempt + child.attempt,
          }, sessionIds, compactionMode, childInvocation);
        },
      },
    }), () => ran);
  }
}

/** Admits each producer at most once: an arrival goes only to the session that bore it, while unarrived. */
function deliverArrival(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  session: ActivePiSession,
  arrival: SpawnArrival,
  wake: boolean,
): void {
  if (slot.current !== session) return;
  const key = arrival.producer.join(".");
  if (!unarrivedBirths(session.latestContext.projection).some((birth) => birth.producer.join(".") === key)) return;
  pi.sendMessage(arrivalMessage(arrival), { deliverAs: "steer", triggerTurn: wake });
}

function assertCurrentSession(slot: MutableSessionSlot, session: ActivePiSession): void {
  if (slot.current !== session) throw new Error("Pi Spine session changed while preparing context");
  const fault = slot.fault ?? session.lifecycle.fault;
  if (fault !== null) throw new Error("Pi Spine extension is faulted", { cause: fault });
}

function assertCompactionBranch(event: SessionBeforeCompactEvent, ctx: ExtensionContext): void {
  // A manual summary can await the provider while an idle custom message is
  // persisted. Cancel before the compact barrier rather than swallowing its tail.
  const branch = ctx.sessionManager.getBranch();
  if (branch.at(-1)?.id !== event.branchEntries.at(-1)?.id) {
    throw abortError("Pi session changed during compaction; no compact was committed");
  }
}

async function requireSession(slot: MutableSessionSlot): Promise<ActivePiSession> {
  if (slot.fault !== null) throw new Error("Pi Spine extension is faulted", { cause: slot.fault });
  if (slot.current !== null) return slot.current;
  if (slot.initialization !== null) return slot.initialization;
  throw new Error("Pi Spine session is not initialized");
}

async function beginSessionInitialization(
  slot: MutableSessionSlot,
  initialize: () => Promise<ActivePiSession>,
): Promise<void> {
  const generation = slot.generation + 1;
  slot.generation = generation;
  slot.treeDisplay.reset();
  disposeCurrent(slot);
  const pending = initialize();
  slot.initialization = pending;
  try {
    const session = await pending;
    if (slot.generation !== generation) {
      session.runtime.dispose();
      return;
    }
    slot.current = session;
    slot.initialization = null;
  } catch (cause) {
    if (slot.generation !== generation) return;
    slot.initialization = null;
    throw cause;
  }
}

interface PiHookBoundary {
  hook: string;
  stage: string;
}

async function guardHook(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  boundary: PiHookBoundary,
  operation: () => Promise<void>,
): Promise<void> {
  try {
    await operation();
  } catch (cause) {
    faultAndAbort(pi, slot, ctx, boundary, cause);
  }
}

/** Diagnostic only: never archive payloads, model context, or arbitrary error properties. */
function faultErrors(cause: unknown): { name: string; code?: string; message: string }[] {
  const errors: { name: string; code?: string; message: string }[] = [];
  for (let depth = 0; depth < 4 && cause !== undefined; depth += 1) {
    const code = cause instanceof Error && "code" in cause && typeof cause.code === "string"
      ? cause.code.slice(0, 128) : undefined;
    errors.push({
      name: cause instanceof Error ? cause.name.slice(0, 128) : "NonErrorThrow",
      ...(code === undefined ? {} : { code }),
      message: (cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "Non-Error thrown value").slice(0, 2048),
    });
    cause = cause instanceof Error ? cause.cause : undefined;
  }
  return errors;
}

function faultAndAbort(
  pi: ExtensionAPI,
  slot: MutableSessionSlot,
  ctx: ExtensionContext,
  boundary: PiHookBoundary,
  cause: unknown,
): void {
  const firstFault = slot.fault === null;
  slot.fault ??= cause;
  if (firstFault) {
    const diagnostic = {
      schema: "spine.fault/v1",
      ...boundary,
      timestamp: Date.now(),
      errors: faultErrors(cause),
    };
    try {
      const projection = slot.current?.latestContext.projection;
      pi.appendEntry("spine.fault.v1", {
        ...diagnostic,
        sessionId: ctx.sessionManager.getSessionId(),
        transactionId: slot.current?.latestContext.transactionId ?? null,
        ...(projection === undefined ? {} : {
          cursor: [...projection.cursor],
          lastBoundary: projection.last_boundary,
        }),
      });
    } catch (persistenceError) {
      // Keep the original latch and cancellation even when the session store fails.
      console.error(JSON.stringify({ ...diagnostic, persistenceErrors: faultErrors(persistenceError) }));
    }
  }
  ctx.abort();
  if (!slot.notified && ctx.hasUI) {
    slot.notified = true;
    ctx.ui.notify("Spine faulted; current Pi operation aborted", "error");
  }
}

function isPiCompactionHostAbort(event: SessionBeforeCompactEvent, cause: unknown): boolean {
  return event.signal?.aborted === true || isAbortError(cause);
}

function notifyPiCompactionFailure(ctx: ExtensionContext, cause: unknown): void {
  const message = cause instanceof Error && cause.message.trim() !== ""
    ? cause.message
    : "Pi compaction failed";
  ctx.ui.notify(message, "error");
}

/**
 * The parent that would read this child's terminal memory is gone. Take Pi's own
 * SIGTERM path (stop tracked tool processes, emit session_shutdown, which aborts
 * a running turn, then exit); it also covers a child that has not started its
 * turn yet. The session file stays for recovery.
 */
function endOrphanedChild(): void {
  process.kill(process.pid, "SIGTERM");
  setTimeout(() => process.exit(1), ORPHAN_EXIT_GRACE_MS).unref();
}

function isAbortError(cause: unknown): boolean {
  return typeof cause === "object" && cause !== null && "name" in cause && cause.name === "AbortError";
}

function abortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

function disposeCurrent(slot: MutableSessionSlot): void {
  slot.current?.children.dispose();
  slot.current?.runtime.dispose();
  slot.current = null;
}

/** The tree the model saw when it made the call being admitted. */
function admittedToolResult(slot: MutableSessionSlot, name: SpineToolName, input: Record<string, unknown>): string {
  if (slot.current === null) throw new Error("a Spine tool ran before its session published a context");
  return spineToolResult(slot.current.latestContext.projection, name, input, slot.current.runtime.nodePrompt());
}

function toolResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: { staged: true } };
}

function resolveActiveExtensionPath(pi: ExtensionAPI): string | undefined {
  if (typeof pi.getAllTools !== "function") return undefined;
  let tools: ReturnType<ExtensionAPI["getAllTools"]>;
  try {
    tools = pi.getAllTools();
  } catch {
    return undefined;
  }
  if (!Array.isArray(tools)) return undefined;
  const ordered = [
    ...tools.filter((tool) => tool?.name === "spine_spawn"),
    ...tools.filter((tool) => tool?.name !== "spine_spawn" && PI_SPINE_TOOL_NAMES.includes(tool?.name as SpineToolName)),
  ];
  for (const tool of ordered) {
    const info = tool?.sourceInfo;
    const path = info?.path;
    if (typeof path !== "string") continue;
    const trimmed = path.trim();
    if (trimmed.length === 0 || trimmed.startsWith("<") || info?.source === "inline") {
      continue;
    }
    return trimmed;
  }
  return undefined;
}

function piInvocation(): { command: string; args: string[] } {
  return resolvePiInvocation({
    execPath: process.execPath,
    execArgv: process.execArgv,
    argv: process.argv,
  });
}

function renderSpineTree(ctx: ExtensionContext, slot: MutableSessionSlot, session: ActivePiSession): void {
  slot.treeDisplay.publish(ctx, slot.generation, session.latestContext.projection);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCompactionInputRequest(value: unknown): value is SpineCompactionInputRequest {
  if (!isRecord(value)) return false;
  return (
    value.version === 1 &&
    typeof value.sessionId === "string" &&
    Array.isArray(value.branchEntries) &&
    isRecord(value.preparation) &&
    typeof value.preparation.firstKeptEntryId === "string" &&
    typeof value.accept === "function"
  );
}

function assertActiveForQuery(slot: MutableSessionSlot, session: ActivePiSession): void {
  const fault = slot.fault ?? session.lifecycle.fault;
  if (fault !== null) throw new Error("Pi Spine extension is faulted", { cause: fault });
  if (slot.current !== null && slot.current !== session) {
    throw new Error("Pi Spine session is no longer active");
  }
}

async function projectCompactionInputAsync(
  slot: MutableSessionSlot,
  session: ActivePiSession,
  query: SpineCompactionInputQuery,
  compactionMode: PiCompactionOwnership,
): Promise<SpineCompactionInputProjection> {
  assertActiveForQuery(slot, session);
  await observePiBranchSources(session, session.sessionId, query.branchEntries, compactionMode);
  await session.lifecycle.previewContext();
  assertActiveForQuery(slot, session);
  return projectCompactionInputSync(session, query, compactionMode);
}

function tryProjectCompactionInputSync(
  session: ActivePiSession,
  query: SpineCompactionInputQuery,
  compactionMode: PiCompactionOwnership,
): SpineCompactionInputProjection | null {
  try {
    return projectCompactionInputSync(session, query, compactionMode);
  } catch {
    return null;
  }
}

function projectCompactionInputSync(
  session: ActivePiSession,
  query: SpineCompactionInputQuery,
  compactionMode: PiCompactionOwnership,
): SpineCompactionInputProjection {
  const branch = query.branchEntries;
  const sessionProjection = buildSessionProjection(branch as SessionEntry[]);
  const projectedEntries = sessionProjection.entries;
  const firstKeptIndex = projectedEntries.findIndex(
    (entry) => entry.sourceEntry.id === query.preparation.firstKeptEntryId,
  );
  if (firstKeptIndex < 0) {
    throw new Error("Pi compaction first-kept entry is missing from the active branch");
  }
  const prevCompactionIndex = projectedEntries.findIndex(
    (entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
  );
  const boundaryStart = prevCompactionIndex >= 0 ? prevCompactionIndex + 1 : 0;
  const turnStartIndex = query.preparation.isSplitTurn === true
    ? findProjectedTurnStartIndex(projectedEntries, firstKeptIndex, boundaryStart)
    : -1;
  const hasSplitTurn = query.preparation.isSplitTurn === true
    && turnStartIndex >= boundaryStart
    && turnStartIndex < firstKeptIndex;
  const historyEnd = hasSplitTurn ? turnStartIndex : firstKeptIndex;

  const entryIndexById = new Map<string, number>();
  for (let index = 0; index < projectedEntries.length; index += 1) {
    entryIndexById.set(projectedEntries[index]!.sourceEntry.id, index);
  }

  const replaySources = buildPiReplayPlan({
    currentSessionId: session.sessionId,
    branch,
    messagesForEntry: (entry) =>
      sessionEntryToContextMessages(entry as SessionEntry) as PiAgentMessage[],
    compactionMode,
  }).sources;

  const boundaryToEntryIndex = new Map<number, number>();
  for (const source of replaySources) {
    if (source.entryId === null) continue;
    const entryIndex = entryIndexById.get(source.entryId);
    if (entryIndex !== undefined) {
      boundaryToEntryIndex.set(source.boundary, entryIndex);
    }
  }

  const cells = session.materializeCells(branch);
  const messagesToSummarize: PiAgentMessage[] = [];
  const turnPrefixMessages: PiAgentMessage[] = [];

  let lastPos = boundaryStart;
  let maxCoveredPos = prevCompactionIndex;
  const projectionLastBoundary = session.latestContext.projection.last_boundary;
  if (projectionLastBoundary !== null) {
    const pos = boundaryToEntryIndex.get(projectionLastBoundary);
    if (pos !== undefined) maxCoveredPos = Math.max(maxCoveredPos, pos);
  }

  for (const item of cells) {
    if (isPiHostSystemMessage(item.message)) continue;

    const range = resolveCellEntryRange(
      item,
      entryIndexById,
      replaySources,
      boundaryToEntryIndex,
      session.latestContext.projection,
      lastPos,
    );
    if (range.endPos !== undefined) {
      maxCoveredPos = Math.max(maxCoveredPos, range.endPos);
    }
    if (range.pos === undefined) continue;
    lastPos = Math.max(lastPos, range.pos);
    maxCoveredPos = Math.max(maxCoveredPos, range.pos);

    if (range.pos < boundaryStart) continue;
    if (range.pos < historyEnd) {
      messagesToSummarize.push(structuredClone(item.message));
    } else if (range.pos < firstKeptIndex) {
      turnPrefixMessages.push(structuredClone(item.message));
    }
  }

  // Include any trailing projected entries appended after latestContext was last published
  // (e.g. a synchronous query before Spine's async session_before_compact runs).
  const trailingStart = Math.max(boundaryStart, maxCoveredPos + 1);
  for (let index = trailingStart; index < projectedEntries.length; index += 1) {
    const entry = projectedEntries[index]!;
    if (entry.sourceEntry.type === "compaction") continue;
    for (const raw of entry.messages) {
      const message = raw as PiAgentMessage;
      if (isPiHostSystemMessage(message)) continue;
      if (index < historyEnd) {
        messagesToSummarize.push(structuredClone(message));
      } else if (index < firstKeptIndex) {
        turnPrefixMessages.push(structuredClone(message));
      }
    }
  }

  return {
    version: 1,
    firstKeptEntryId: query.preparation.firstKeptEntryId,
    messagesToSummarize,
    turnPrefixMessages,
  };
}

function resolveCellEntryRange(
  item: MaterializedPiContextCell,
  entryIndexById: ReadonlyMap<string, number>,
  replaySources: readonly PiReplaySource[],
  boundaryToEntryIndex: ReadonlyMap<number, number>,
  projection: SpineProjection,
  fallbackPos: number,
): { pos: number | undefined; endPos: number | undefined } {
  if (item.cell.type === "source") {
    const pos = item.entryId === null ? undefined : entryIndexById.get(item.entryId);
    return { pos, endPos: pos };
  }
  const content = item.cell.item;
  if ("MemorySlot" in content) {
    const slot = content.MemorySlot;
    if ("Summary" in slot) {
      const span = findSpanEntryRange(replaySources, entryIndexById, slot.Summary.source.start, slot.Summary.source.end);
      return span.pos === undefined ? { pos: fallbackPos, endPos: undefined } : span;
    }
    if ("Birth" in slot) {
      const span = findSpanEntryRange(replaySources, entryIndexById, slot.Birth.source.start, slot.Birth.source.end);
      return span.pos === undefined ? { pos: fallbackPos, endPos: undefined } : span;
    }
  }
  if ("SyntheticNode" in content) {
    const nodeId = content.SyntheticNode.node_id;
    const node = projection.nodes.find((candidate) => sameNumberArray(candidate.id, nodeId));
    if (node !== undefined) {
      const direct = boundaryToEntryIndex.get(node.start);
      if (direct !== undefined) return { pos: direct, endPos: direct };
      const span = findSpanEntryRange(
        replaySources,
        entryIndexById,
        node.start,
        node.end ?? Number.MAX_SAFE_INTEGER,
      );
      if (span.pos !== undefined) return { pos: span.pos, endPos: span.pos };
    }
  }
  return { pos: fallbackPos, endPos: undefined };
}

function findSpanEntryRange(
  replaySources: readonly PiReplaySource[],
  entryIndexById: ReadonlyMap<string, number>,
  start: number,
  end: number,
): { pos: number | undefined; endPos: number | undefined } {
  let first: number | undefined;
  let last: number | undefined;
  for (const source of replaySources) {
    if (source.boundary < start) continue;
    if (source.boundary >= end) break;
    if (source.entryId === null) continue;
    const index = entryIndexById.get(source.entryId);
    if (index === undefined) continue;
    if (first === undefined) first = index;
    last = index;
  }
  return { pos: first, endPos: last };
}

function sameNumberArray(left: readonly number[], right: readonly number[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function isTurnStartMessage(message: PiAgentMessage): boolean {
  switch (message.role) {
    case "user":
    case "bashExecution":
    case "custom":
    case "branchSummary":
    case "compactionSummary":
      return true;
    default:
      return false;
  }
}

function findProjectedTurnStartIndex(
  entries: readonly { sourceEntry: SessionEntry; messages: readonly unknown[] }[],
  entryIndex: number,
  startIndex: number,
): number {
  for (let index = entryIndex; index >= startIndex; index -= 1) {
    const entry = entries[index]!;
    if (entry.sourceEntry.type === "compaction") continue;
    if (entry.messages.some((message) => isTurnStartMessage(message as PiAgentMessage))) {
      return index;
    }
  }
  return -1;
}

/**
 * In host-managed compaction mode, an upstream `context` handler (for example Codex v2
 * replaying an opaque encrypted checkpoint) may replace, expand, or strip the leading
 * `compactionSummary` message before Spine runs. Preserve that opaque prefix untouched
 * while keeping Spine's folded task-tree cells for everything after the checkpoint.
 */
function preserveUpstreamCheckpointTransform(
  cells: readonly MaterializedPiContextCell[],
  incomingMessages: readonly unknown[] | undefined,
  branch: readonly SessionEntry[],
): unknown[] {
  const spineMessages: unknown[] = cells.map((item) => item.message);
  if (!Array.isArray(incomingMessages)) return spineMessages;
  const projection = buildSessionProjection(branch as SessionEntry[]);
  const leading = projection.entries[0];
  if (leading === undefined || leading.sourceEntry.type !== "compaction") {
    return spineMessages;
  }
  const compactionId = leading.sourceEntry.id;
  const checkpointCellIndex = cells.findIndex(
    (item) => item.cell.type === "source" && item.entryId === compactionId,
  );
  if (checkpointCellIndex < 0) return spineMessages;

  const piVisible = projection.messages.filter(
    (message) => !isPiHostSystemMessage(message as { role: string }),
  );
  if (piVisible.length === 0) return spineMessages;
  const tail = piVisible.slice(1);
  let upstreamPrefix: readonly unknown[] | null = null;
  if (tail.length > 0) {
    if (
      incomingMessages.length >= tail.length &&
      sameContextMessageList(incomingMessages.slice(incomingMessages.length - tail.length), tail)
    ) {
      upstreamPrefix = incomingMessages.slice(0, incomingMessages.length - tail.length);
    } else if (
      incomingMessages.length === 0 ||
      !sameContextMessage(incomingMessages[0], piVisible[0])
    ) {
      const tailStart = incomingMessages.findIndex((message) => sameContextMessage(message, tail[0]));
      if (tailStart >= 0) {
        upstreamPrefix = incomingMessages.slice(0, tailStart);
      } else if (incomingMessages.length === piVisible.length) {
        upstreamPrefix = [incomingMessages[0]];
      }
    }
  } else {
    upstreamPrefix = incomingMessages;
  }
  if (upstreamPrefix === null) return spineMessages;

  return [
    ...spineMessages.slice(0, checkpointCellIndex),
    ...upstreamPrefix,
    ...spineMessages.slice(checkpointCellIndex + 1),
  ];
}

function sameContextMessageList(left: readonly unknown[], right: readonly unknown[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (!sameContextMessage(left[index], right[index])) return false;
  }
  return true;
}

function sameContextMessage(left: unknown, right: unknown): boolean {
  if (isRecord(left) && isRecord(right) && left.role === "custom" && right.role === "custom") {
    // SessionManager formats custom_message entry timestamps from ISO strings, which can
    // differ by milliseconds from the in-memory agent message timestamp.
    return (
      left.customType === right.customType &&
      left.display === right.display &&
      sameJsonValue(left.content, right.content) &&
      sameJsonValue(left.details, right.details)
    );
  }
  return sameJsonValue(left, right);
}

function sameJsonValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      if (!sameJsonValue(left[index], right[index])) return false;
    }
    return true;
  }
  if (typeof left === "object" && typeof right === "object") {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const leftKeys = Object.keys(leftRecord).filter((key) => leftRecord[key] !== undefined);
    const rightKeys = Object.keys(rightRecord).filter((key) => rightRecord[key] !== undefined);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(rightRecord, key)) return false;
      if (!sameJsonValue(leftRecord[key], rightRecord[key])) return false;
    }
    return true;
  }
  return false;
}

function resolveHostCompactionBranch(
  branch: readonly SessionEntry[],
): { branch: readonly SessionEntry[]; compactionIndex: number; compactionEntry: CompactionEntry } {
  const latestIndex = findLatestUnanchoredCompactionIndex(branch);
  if (latestIndex >= 0) {
    return {
      branch,
      compactionIndex: latestIndex,
      compactionEntry: branch[latestIndex] as CompactionEntry,
    };
  }
  throw new Error("Pi session_compact did not find an unanchored persisted compaction entry");
}

function findLatestUnanchoredCompactionIndex(branch: readonly SessionEntry[]): number {
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index]!;
    if (entry.type === "custom" && entry.customType === PI_COMPACT_ENTRY_TYPE) {
      return -1;
    }
    if (entry.type === "compaction") {
      return index;
    }
  }
  return -1;
}

function hostCompactionReplacements(
  branch: readonly SessionEntry[],
  compactionEntry: CompactionEntry,
): { messages: PiAgentMessage[]; entryIds: (string | null)[] } {
  const projection = buildSessionProjection(branch as SessionEntry[]);
  const messages: PiAgentMessage[] = [];
  const entryIds: (string | null)[] = [];
  for (const entry of projection.entries) {
    const id = typeof entry.sourceEntry.id === "string" && entry.sourceEntry.id.length > 0
      ? entry.sourceEntry.id
      : null;
    for (const message of entry.messages) {
      if (isPiHostSystemMessage(message as { role: string })) continue;
      messages.push(message as PiAgentMessage);
      entryIds.push(id);
    }
  }
  if (messages.length === 0) {
    throw new Error("Pi host compaction produced no replacement messages");
  }
  if (
    typeof compactionEntry.id === "string" &&
    compactionEntry.id.length > 0 &&
    entryIds[0] !== compactionEntry.id
  ) {
    throw new Error("Pi host compaction projection is not anchored on the persisted compaction entry");
  }
  return { messages, entryIds };
}

function spineCompactionMismatch(
  expected: PendingSpineCompaction,
  event: SessionCompactEvent | undefined,
  branch: readonly SessionEntry[],
): string | null {
  if (!isRecord(event)) {
    return "Pi compaction event is missing Spine compaction confirmation";
  }
  if (event.fromExtension !== true) {
    return 'Pi compaction completed without Spine extension result; use compaction: "host" to let the host manage compaction';
  }
  const latestInBranch = findLatestUnanchoredCompactionIndex(branch);
  const persisted: unknown = latestInBranch >= 0 ? branch[latestInBranch] : event.compactionEntry;
  if (!isRecord(persisted) || typeof persisted.summary !== "string") {
    return "Pi compaction entry is missing expected Spine compaction payload";
  }
  if (persisted.fromHook === false) {
    return 'Pi compaction entry was not produced by Spine hook; use compaction: "host" to let the host manage compaction';
  }
  if (persisted.summary !== expected.summary) {
    return 'Pi compaction summary was overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  if (typeof persisted.tokensBefore === "number" && persisted.tokensBefore !== expected.tokensBefore) {
    return 'Pi compaction tokensBefore was overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  if (persisted.details !== undefined) {
    return 'Pi compaction details were overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  if (expected.firstKeptEntryId === undefined) {
    if (persisted.firstKeptEntryId !== undefined && persisted.firstKeptEntryId !== persisted.id) {
      return 'Pi compaction firstKeptEntryId was overwritten by another handler; use compaction: "host" to delegate compaction';
    }
  } else if (persisted.firstKeptEntryId !== expected.firstKeptEntryId) {
    return 'Pi compaction firstKeptEntryId was overwritten by another handler; use compaction: "host" to delegate compaction';
  }
  return null;
}
