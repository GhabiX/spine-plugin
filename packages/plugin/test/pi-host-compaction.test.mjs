import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildSessionProjection,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { createPiExtension } from "../dist/pi/extension.js";
import { buildPiReplayPlan } from "../dist/pi/recovery.js";

function user(content, timestamp = 1) {
  return { role: "user", content, timestamp };
}

function assistant(content, stopReason = "stop", timestamp = 2) {
  return {
    role: "assistant",
    content,
    api: "openai-responses",
    provider: "openai-codex",
    model: "test-model",
    stopReason,
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    timestamp,
  };
}

function toolResult(toolCallId, toolName, text, timestamp = 3) {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp,
  };
}

/**
 * Multi-extension Pi event harness mirroring Pi 1.8.0 ExtensionRunner semantics:
 * - session_before_compact runs handlers in registration order; last non-null result wins, cancel short-circuits.
 * - context chains event.messages through handlers in registration order.
 * - session_compact awaits all handlers in registration order.
 */
function createHarness(sessionId = "host-compact-session", { ids = true } = {}) {
  const handlers = new Map();
  const eventListeners = new Map();
  const branch = [];
  const entries = [];
  const notifications = [];
  const tools = new Map();
  let seq = 0;
  let aborts = 0;

  const appendToBranch = (entry) => {
    const id = entry.id ?? `e${++seq}`;
    const full = {
      id,
      parentId: branch.at(-1)?.id ?? null,
      timestamp: entry.timestamp ?? new Date(1_700_000_000_000 + seq * 1000).toISOString(),
      ...entry,
    };
    branch.push(full);
    return full;
  };

  const api = {
    events: {
      on(channel, fn) {
        const list = eventListeners.get(channel) ?? [];
        list.push(fn);
        eventListeners.set(channel, list);
        return () => {
          const idx = list.indexOf(fn);
          if (idx >= 0) list.splice(idx, 1);
        };
      },
      emit(channel, payload) {
        for (const fn of [...(eventListeners.get(channel) ?? [])]) {
          fn(payload);
        }
      },
    },
    registerFlag() {},
    getFlag() { return false; },
    registerCommand() {},
    registerTool(tool) { tools.set(tool.name, tool); },
    getThinkingLevel() { return "low"; },
    getActiveTools() { return [...tools.keys()]; },
    setActiveTools() {},
    sendMessage() {},
    on(name, fn) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
      return () => {
        const idx = list.indexOf(fn);
        if (idx >= 0) list.splice(idx, 1);
      };
    },
    appendEntry(customType, data) {
      entries.push({ customType, data: structuredClone(data) });
      appendToBranch({ type: "custom", customType, data: structuredClone(data) });
    },
  };

  let completeCalls = 0;
  const ctx = {
    cwd: "/tmp",
    mode: "print",
    hasUI: true,
    isIdle: () => true,
    model: { provider: "openai-codex", id: "test-model", maxTokens: 4096 },
    modelRegistry: {
      async complete() {
        completeCalls += 1;
        return { content: [{ type: "text", text: "spine-owned summary" }], stopReason: "stop" };
      },
    },
    abort() { aborts += 1; },
    ui: {
      setWidget() {},
      notify(message, level) { notifications.push([message, level]); },
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getBranch: fromId => fromId === undefined ? branch : branch.slice(0, branch.findIndex(entry => entry.id === fromId) + 1),
      getLeafId: () => branch.at(-1)?.id ?? null,
      getEntry: id => branch.findLast(entry => entry.id === id),
      getHeader: () => null,
      getSessionFile: () => undefined,
    },
  };

  async function emit(name, event = {}) {
    let result;
    for (const fn of handlers.get(name) ?? []) {
      const r = await fn(event, ctx);
      if (name === "session_before_compact" && r) {
        result = r;
        if (r.cancel) return result;
      } else if (r !== undefined) {
        result = r;
      }
    }
    return result;
  }

  async function emitContext() {
    let messages = structuredClone(
      buildSessionProjection(branch).messages.filter((m) => m.role !== "system"),
    );
    for (const fn of handlers.get("context") ?? []) {
      const event = { type: "context", messages: messages.slice() };
      const r = await fn(event, ctx);
      if (r?.messages) {
        messages = structuredClone(r.messages);
      }
    }
    return messages;
  }

  async function recordMessageEnd(message) {
    // Pi saves what the last handler returned. Sessions from before Spine's ids hold the plain message.
    const replaced = await emit("message_end", { type: "message_end", message });
    if (ids) message = replaced?.message ?? message;
    if (message.role === "custom") {
      return appendToBranch({
        type: "custom_message",
        customType: message.customType,
        content: message.content,
        display: message.display,
        details: message.details,
      });
    }
    return appendToBranch({ type: "message", message: structuredClone(message) });
  }

  async function runTurn(calls, text) {
    const sent = await emitContext();
    const parts = [
      ...(text === undefined ? [] : [{ type: "text", text }]),
      ...calls.map((c) => ({ type: "toolCall", id: c.id, name: c.name, arguments: c.input })),
    ];
    const msg = assistant(parts, calls.length === 0 ? "stop" : "toolUse", Date.now());
    await recordMessageEnd(msg);
    const toolResults = [];
    for (const c of calls) {
      const admission = await emit("tool_call", {
        type: "tool_call",
        toolCallId: c.id,
        toolName: c.name,
        input: c.input,
      });
      if (c.refused) {
        assert.equal(admission?.block, true);
        await recordMessageEnd({ ...toolResult(c.id, c.name, admission.reason, Date.now()), isError: true });
        continue;
      }
      assert.equal(admission?.block, undefined, `unexpected block: ${JSON.stringify(admission)}`);
      const resText = c.result ?? (tools.has(c.name)
        ? (await tools.get(c.name).execute(c.id, c.input)).content[0].text
        : "ok");
      const tr = toolResult(c.id, c.name, resText, Date.now());
      await emit("tool_result", {
        type: "tool_result",
        toolCallId: c.id,
        toolName: c.name,
        input: c.input,
        content: tr.content,
        details: {},
        isError: false,
      });
      await recordMessageEnd(tr);
      toolResults.push(tr);
    }
    await emit("turn_end", { type: "turn_end", turnIndex: 0, message: msg, toolResults });
    return sent;
  }

  function appendCompaction({ summary, firstKeptEntryId, tokensBefore, details, fromHook }) {
    const id = `cmp-${++seq}`;
    return appendToBranch({
      type: "compaction",
      id,
      summary,
      firstKeptEntryId: firstKeptEntryId ?? id,
      tokensBefore,
      details,
      fromHook,
    });
  }

  return {
    api,
    ctx,
    branch,
    entries,
    notifications,
    tools,
    emit,
    emitContext,
    recordMessageEnd,
    runTurn,
    appendCompaction,
    edit(target, replacement) {
      appendToBranch({ type: "context_edit", targetId: target.id, replacement });
    },
    get aborts() { return aborts; },
    get completeCalls() { return completeCalls; },
  };
}

/** Runs Task 1 (opened, noisy tool output, closed with memory, replied) + Task 2 (kept). */
async function populateFoldedConversation(h) {
  await h.recordMessageEnd(user("Task 1: inspect secret widget"));
  await h.runTurn([{ id: "c-open", name: "spine_open", input: { summary: "Inspect secret widget" } }]);
  await h.runTurn([{
    id: "c-read",
    name: "read",
    input: { path: "widget.ts" },
    result: "RAW_CLOSED_SUBTREE_NOISE_9999 " + "x".repeat(400),
  }]);
  await h.runTurn([{
    id: "c-close",
    name: "spine_close",
    input: { memory: "DISTILLED_FACT: widget constant is ALPHA_42." },
  }]);
  await h.runTurn([], "Task 1 complete: ALPHA_42.");

  const keptUserEntry = await h.recordMessageEnd(user("Task 2: use ALPHA_42 to build beta"));
  await h.runTurn([], "Ready to build beta with ALPHA_42.");
  return { keptUserEntry };
}

function unaccessedDetailsProxy(label = "opaque-details") {
  return new Proxy({ encrypted: "enc_blob_secret" }, {
    get(_target, prop) {
      throw new assert.AssertionError({
        message: `Spine must never read opaque compaction details (${label}.${String(prop)})`,
      });
    },
    has(_target, prop) {
      throw new assert.AssertionError({
        message: `Spine must never inspect opaque compaction details (in ${label}.${String(prop)})`,
      });
    },
    ownKeys() {
      throw new assert.AssertionError({
        message: `Spine must never enumerate opaque compaction details (${label})`,
      });
    },
    set() {
      throw new assert.AssertionError({
        message: `Spine must never mutate opaque compaction details (${label})`,
      });
    },
  });
}

test('compaction: "host" does not claim pi:compaction-owner:v1 and coexists with another owner', async () => {
  const h = createHarness("coexist-session");
  // Simulate Codex compaction extension claiming ownership before Spine loads.
  h.api.events.on("pi:compaction-owner:v1", (q) => {
    q.owner ??= "codex-v2-compaction";
  });
  createPiExtension({ compaction: "host" })(h.api);
  await h.emit("session_start", { type: "session_start", reason: "new" });
  assert.equal(h.aborts, 0);

  // Verify Spine itself does NOT claim ownership when queried alone.
  const solo = createHarness("solo-host");
  createPiExtension({ compaction: "host" })(solo.api);
  await solo.emit("session_start", { type: "session_start", reason: "new" });
  const claim = {};
  solo.api.events.emit("pi:compaction-owner:v1", claim);
  assert.equal(claim.owner, undefined);

  // Default "spine" mode still throws on conflict.
  const conflict = createHarness("conflict-spine");
  conflict.api.events.on("pi:compaction-owner:v1", (q) => { q.owner ??= "other-compactor"; });
  createPiExtension()(conflict.api);
  await assert.rejects(
    () => conflict.emit("session_start", { type: "session_start", reason: "new" }),
    /Pi compaction plugin conflict/,
  );
  await h.emit("session_shutdown");
  await solo.emit("session_shutdown");
});

test('Pi built-in compaction in "host" mode receives folded <spine_memory> input and commits barrier on session_compact', async () => {
  const h = createHarness("builtin-host");
  createPiExtension({ compaction: "host" })(h.api);
  await h.emit("session_start", { type: "session_start", reason: "new" });
  const { keptUserEntry } = await populateFoldedConversation(h);

  const preparation = {
    firstKeptEntryId: keptUserEntry.id,
    messagesToSummarize: [{ role: "user", content: "RAW_PRE_MUTATION_PLACEHOLDER", timestamp: 0 }],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 1234,
    fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
  };
  const beforeResult = await h.emit("session_before_compact", {
    type: "session_before_compact",
    preparation,
    branchEntries: h.branch.slice(),
    reason: "manual",
    willRetry: false,
    signal: new AbortController().signal,
  });

  // Spine returns undefined, makes 0 LLM calls, and writes 0 spine.compact.v1 before Pi commits.
  assert.equal(beforeResult, undefined);
  assert.equal(h.completeCalls, 0);
  assert.equal(h.entries.filter((e) => e.customType === "spine.compact.v1").length, 0);

  // preparation.messagesToSummarize was updated in place with Spine's folded projection.
  const serialized = JSON.stringify(preparation.messagesToSummarize);
  assert.match(serialized, /DISTILLED_FACT: widget constant is ALPHA_42/);
  assert.match(serialized, /spine_memory/);
  assert.equal(serialized.includes("RAW_CLOSED_SUBTREE_NOISE_9999"), false);
  assert.equal(serialized.includes("spine_open"), false);
  assert.equal(serialized.includes("Task 2: use ALPHA_42"), false);

  // Pi built-in compactor saves compactionEntry (fromHook: false) and emits session_compact.
  const cmpEntry = h.appendCompaction({
    summary: "## Summary\nTask 1 found ALPHA_42.",
    firstKeptEntryId: keptUserEntry.id,
    tokensBefore: 1234,
    details: { readFiles: [], modifiedFiles: [] },
    fromHook: false,
  });
  await h.emit("session_compact", {
    type: "session_compact",
    compactionEntry: cmpEntry,
    fromExtension: false,
    reason: "manual",
    willRetry: false,
  });

  assert.equal(h.aborts, 0);
  const compactEntries = h.entries.filter((e) => e.customType === "spine.compact.v1");
  assert.equal(compactEntries.length, 1);
  assert.equal(compactEntries[0].data.barrier.previous_epoch, 0);
  assert.equal(compactEntries[0].data.barrier.next_epoch, 1);
  assert.equal(compactEntries[0].data.replacementEntryIds[0], cmpEntry.id);
  assert.equal(compactEntries[0].data.replacementEntryIds[1], keptUserEntry.id);

  // Subsequent turn works cleanly on epoch 1.
  await h.recordMessageEnd(user("Continue from summary"));
  const nextCtx = await h.runTurn([], "Continuing with ALPHA_42.");
  assert.equal(h.aborts, 0);
  assert.equal(nextCtx[0].role, "compactionSummary");
  assert.match(nextCtx[0].summary, /ALPHA_42/);
  assert.equal(nextCtx.at(-1).content, "[U3]\nContinue from summary");
  await h.emit("session_shutdown");
});

test('split-turn compaction in "host" mode folds both messagesToSummarize and turnPrefixMessages cleanly', async () => {
  const h = createHarness("split-turn-host");
  createPiExtension({ compaction: "host" })(h.api);
  await h.emit("session_start", { type: "session_start", reason: "new" });
  await populateFoldedConversation(h);

  // Start a multi-step split turn (user + tool call + tool result + second assistant step).
  await h.recordMessageEnd(user("Task 3: multi-step split turn"));
  await h.runTurn([{ id: "c-split-1", name: "read", input: { path: "step1.ts" }, result: "STEP1_PREFIX_DATA" }]);
  const step2AssistantEntry = h.branch.at(-2); // assistant call; let's create a clean second assistant turn inside same user turn
  await h.runTurn([{ id: "c-split-2", name: "read", input: { path: "step2.ts" }, result: "STEP2_KEPT_DATA" }]);
  const firstKept = h.branch.find((e) => e.type === "message" && e.message.role === "assistant" && JSON.stringify(e.message).includes("c-split-2"));
  assert.ok(firstKept);
  assert.ok(step2AssistantEntry);

  const preparation = {
    firstKeptEntryId: firstKept.id,
    messagesToSummarize: [],
    turnPrefixMessages: [],
    isSplitTurn: true,
    tokensBefore: 2000,
    fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 100 },
  };
  const beforeResult = await h.emit("session_before_compact", {
    type: "session_before_compact",
    preparation,
    branchEntries: h.branch.slice(),
    reason: "threshold",
    willRetry: false,
    signal: new AbortController().signal,
  });
  assert.equal(beforeResult, undefined);
  const histJson = JSON.stringify(preparation.messagesToSummarize);
  const prefixJson = JSON.stringify(preparation.turnPrefixMessages);
  assert.match(histJson, /DISTILLED_FACT: widget constant is ALPHA_42/);
  assert.equal(histJson.includes("RAW_CLOSED_SUBTREE_NOISE_9999"), false);
  assert.equal(histJson.includes("STEP1_PREFIX_DATA"), false);
  assert.match(prefixJson, /Task 3: multi-step split turn/);
  assert.match(prefixJson, /STEP1_PREFIX_DATA/);
  assert.equal(prefixJson.includes("STEP2_KEPT_DATA"), false);
  await h.emit("session_shutdown");
});

test('simulated Codex v2 opaque checkpoint works in Spine-first load order with zero details access', async () => {
  const h = createHarness("codex-spine-first");
  let capturedInput = null;
  const opaqueCheckpointMsg = {
    role: "custom",
    customType: "codex.opaque.checkpoint",
    content: "[opaque-v2-handle]",
    display: false,
    timestamp: 999,
    details: { schema: "codex/v2", encrypted: "CIPHERTEXT_XYZ_123" },
  };

  createPiExtension({ compaction: "host" })(h.api);
  h.api.events.on("pi:compaction-owner:v1", (q) => { q.owner ??= "codex-v2"; });
  h.api.on("session_before_compact", async (event) => {
    capturedInput = structuredClone(event.preparation.messagesToSummarize);
    return {
      compaction: {
        summary: "",
        firstKeptEntryId: event.preparation.firstKeptEntryId,
        tokensBefore: event.preparation.tokensBefore,
        details: unaccessedDetailsProxy("spine-first"),
      },
    };
  });
  h.api.on("context", (event, ctx) => {
    const latestCmp = [...ctx.sessionManager.getBranch()].reverse().find((e) => e.type === "compaction");
    if (!latestCmp) return undefined;
    // Replace Pi's placeholder compactionSummary with Codex's opaque checkpoint message.
    if (event.messages[0]?.role === "compactionSummary") {
      return { messages: [opaqueCheckpointMsg, ...event.messages.slice(1)] };
    }
    return undefined;
  });

  await h.emit("session_start", { type: "session_start", reason: "new" });
  const { keptUserEntry } = await populateFoldedConversation(h);

  const preparation = {
    firstKeptEntryId: keptUserEntry.id,
    messagesToSummarize: [{ role: "user", content: "UNFOLDED_RAW", timestamp: 0 }],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 4321,
    fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
  };
  const beforeResult = await h.emit("session_before_compact", {
    type: "session_before_compact",
    preparation,
    branchEntries: h.branch.slice(),
    reason: "manual",
    willRetry: false,
    signal: new AbortController().signal,
  });
  assert.ok(beforeResult?.compaction, "spine-first: Codex compaction result must survive");
  assert.equal(beforeResult.compaction.summary, "");

  const inputJson = JSON.stringify(capturedInput);
  assert.match(inputJson, /DISTILLED_FACT: widget constant is ALPHA_42/);
  assert.equal(inputJson.includes("RAW_CLOSED_SUBTREE_NOISE_9999"), false);

  // Persist Codex compaction with proxy-guarded opaque details (never read by Spine).
  const cmpEntry = h.appendCompaction({
    summary: "",
    firstKeptEntryId: beforeResult.compaction.firstKeptEntryId,
    tokensBefore: beforeResult.compaction.tokensBefore,
    details: beforeResult.compaction.details,
    fromHook: true,
  });
  await h.emit("session_compact", {
    type: "session_compact",
    compactionEntry: cmpEntry,
    fromExtension: true,
    reason: "manual",
    willRetry: false,
  });
  assert.equal(h.aborts, 0);
  // Proxy verified 0 accesses during session_before_compact & session_compact; swap to
  // deeply frozen JSON-serializable opaque details for structuredClone branch snapshots.
  cmpEntry.details = Object.freeze({ encrypted: "enc_blob_secret", nested: Object.freeze({ v: 2 }) });

  // Next turn after opaque compaction: open, run noisy work, close, and verify folding!
  await h.recordMessageEnd(user("Post-compaction task"));
  await h.runTurn([{ id: "c-post-open", name: "spine_open", input: { summary: "Post task" } }]);
  await h.runTurn([{ id: "c-post-read", name: "read", input: { path: "post.ts" }, result: "POST_SUBTREE_NOISE_777" }]);
  await h.runTurn([{ id: "c-post-close", name: "spine_close", input: { memory: "POST_FACT_BETA" } }]);
  await h.runTurn([], "Done post task.");
  await h.recordMessageEnd(user("Follow-up after post fold"));
  const finalSent = await h.runTurn([], "Confirmed.");
  assert.equal(h.aborts, 0);
  assert.deepEqual(finalSent[0], opaqueCheckpointMsg);
  const finalJson = JSON.stringify(finalSent);
  assert.match(finalJson, /POST_FACT_BETA/);
  assert.equal(finalJson.includes("POST_SUBTREE_NOISE_777"), false);
  assert.equal(finalJson.includes("c-post-open"), false);

  await h.emit("session_shutdown");
});

// What an earlier `context` handler can do to the request Spine folds.
const SECRET = "FAKEKEY-1";
const LATER = 9_000_000_000_000;
const text = value => JSON.stringify(value);

/** One closed node (RAW_FOLDED), then live work (RAW_LIVE), with `edit` loaded before Spine or after it. */
async function foldBehind(t, edit, options, { memory = "MEM", order = "before", ids = true } = {}) {
  const h = createHarness(undefined, { ids });
  const loadEdit = () => h.api.on("context", event => ({ messages: edit(event.messages) }));
  if (order === "before") loadEdit();
  createPiExtension(options)(h.api);
  if (order === "after") loadEdit();
  t.after(() => h.emit("session_shutdown"));
  await h.emit("session_start", { reason: "new" });
  await h.recordMessageEnd(user(`key ${SECRET}`, 20));
  await h.runTurn([{ id: "open", name: "spine_open", input: { summary: "Look" } }]);
  await h.runTurn([{ id: "in-node", name: "read", input: {}, result: "RAW_FOLDED" }]);
  await h.runTurn([{ id: "close", name: "spine_close", input: { memory } }]);
  await h.runTurn([{ id: "live", name: "read", input: {}, result: "RAW_LIVE" }], "working");
  await h.recordMessageEnd(user("next", 21));
  return { h, sent: await h.emitContext() };
}

/** Results whose call is missing. Providers reject them, and Pi only repairs the reverse. */
function orphanResults(messages) {
  const calls = new Set(messages.flatMap(m => m.role === "assistant" ? m.content.filter(p => p.type === "toolCall").map(p => p.id) : []));
  return messages.filter(m => m.role === "toolResult" && !calls.has(m.toolCallId)).map(m => m.toolCallId);
}

const rewriteResults = messages => messages.map((m, i) => m.role === "toolResult"
  ? { role: m.role, toolCallId: m.toolCallId, toolName: m.toolName, isError: false, timestamp: LATER + i, content: [{ type: "text", text: m.content[0].text.replace("RAW", "CUT") }] }
  : m);
const rewriteMemory = ms => ms.map(m => callsSpine(m) ? { ...m, content: m.content.map(p => p.name === "spine_close" ? { ...p, arguments: { memory: "[gone]" } } : p) } : m);
/** End the request `emitContext` began, as Pi does for a reply or a stopped request. */
async function endRequest(h, stopReason = "stop") {
  const message = assistant(stopReason === "stop" ? [{ type: "text", text: "ANSWER" }] : [], stopReason, Date.now());
  await h.recordMessageEnd(message);
  await h.emit("turn_end", { type: "turn_end", turnIndex: 0, message, toolResults: [] });
}
/** The request went out without new folds and said so; nothing was stopped and the session is not faulted. */
function assertUnfolded(h, sent, reason, times = 1) {
  const notices = h.notifications.map(([message]) => message).filter(message => message.includes("without folding"));
  assert.equal(notices.length, times);
  assert.match(notices.at(-1), reason);
  assert.equal(h.aborts, 0);
  assert.equal(h.entries.some(e => e.customType === "spine.fault.v1"), false);
  assert.deepEqual(orphanResults(sent), []);
}
const count = (value, word) => text(value).split(word).length - 1;
/** The arguments of the call `id`, replaced. */
const reword = (id, args) => ms => ms.map(m => m.role === "assistant" && m.content.some(p => p.id === id)
  ? { ...m, content: m.content.map(p => ({ ...p, arguments: { ...p.arguments, ...args } })) } : m);
/** Like `reword`, for one of several calls in a message. */
const rewordCall = (id, args) => ms => ms.map(m => m.role !== "assistant" ? m
  : { ...m, content: m.content.map(p => p.id === id ? { ...p, arguments: { ...p.arguments, ...args } } : p) });
/** The call `id` and its result as a handler rebuilds them: a new call id, a new time, no Spine id. */
const rebuildCall = (id, args) => ms => reword(id, args)(ms).map((m, i) => !text(m).includes(`"${id}"`) ? m
  : { ...JSON.parse(text(m).replaceAll(`"${id}"`, `"rebuilt-${id}"`)), spineMessageId: undefined, timestamp: LATER + i });
const callsSpine = m => m.role === "assistant" && m.content.some(p => p.type === "toolCall" && p.name.startsWith("spine_"));

for (const options of [undefined, { compaction: "host" }]) {
  const mode = options?.compaction ?? "spine";

  test(`${mode}: an earlier context handler's edits survive the fold`, async (t) => {
    const cases = {
      redact: [ms => ms.map(m => m.role === "user" ? { ...m, content: m.content.replace(SECRET, "[gone]") } : m), s => assert.match(s, /key \[gone\]/)],
      "drop a message": [ms => ms.filter(m => !text(m).includes(SECRET)), s => assert.doesNotMatch(s, /key/)],
      "rewrite results with new timestamps": [rewriteResults, s => assert.match(s, /CUT_LIVE/)],
      "rebuild every message with a new timestamp": [ms => ms.map((m, i) => ({ ...m, timestamp: LATER + i })), s => assert.match(s, /key[^]*RAW_LIVE[^]*next/)],
      "append in place": [ms => { ms.push({ role: "user", content: "INJECTED" }); return ms; }, s => assert.match(s, /next[^]*INJECTED/)],
      "keep additions in order around a fold": [
        ([first, ...rest]) => [
          user("FIRST", LATER), user("SECOND", LATER + 1), first, user("MIDDLE", LATER + 2),
          ...rest, user("LAST", LATER + 3),
        ],
        s => assert.deepEqual(s.match(/FIRST|SECOND|key |MIDDLE|MEM|next|LAST/g),
          ["FIRST", "SECOND", "key ", "MIDDLE", "MEM", "next", "LAST"]),
      ],
      "reverse the list": [ms => [...ms].reverse(), s => assert.match(s, /key[^]*MEM[^]*RAW_LIVE[^]*next/)],
    };
    for (const [name, [edit, check]] of Object.entries(cases)) {
      await t.test(name, async (t) => {
        const { h, sent } = await foldBehind(t, edit, options);
        assert.equal(h.aborts, 0);
        const s = text(sent);
        if (name === "redact" || name === "drop a message") assert.doesNotMatch(s, new RegExp(SECRET));
        assert.doesNotMatch(s, /(RAW|CUT)_FOLDED/);
        assert.match(s, /MEM/);
        assert.deepEqual(orphanResults(sent), []);
        check(s);
      });
    }
  });

  test(`${mode}: one of two messages with the same role and timestamp can be dropped`, async (t) => {
    const h = createHarness();
    h.api.on("context", event => ({ messages: event.messages.filter(m => !text(m).includes("DROPPED")) }));
    createPiExtension(options)(h.api);
    t.after(() => h.emit("session_shutdown"));
    await h.emit("session_start", { reason: "new" });
    for (const content of ["DROPPED", "KEPT"]) await h.recordMessageEnd(user(content, 7));
    const s = text(await h.emitContext());
    assert.equal(h.aborts, 0);
    assert.match(s, /U2[^]*KEPT/);
    assert.doesNotMatch(s, /DROPPED/);
  });

  test(`${mode}: an earlier handler may drop Spine calls or change what they say`, async (t) => {
    const drops = {
      "call and result": ms => { const ids = new Set(ms.filter(callsSpine).flatMap(m => m.content.map(p => p.id))); return ms.filter(m => !callsSpine(m) && !ids.has(m.toolCallId)); },
      "the call only": ms => ms.filter(m => !callsSpine(m)),
      "the result only": ms => ms.filter(m => !(m.role === "toolResult" && m.toolName.startsWith("spine_"))),
      "the call out of its message": ms => ms.map(m => callsSpine(m) ? { ...m, content: [{ type: "text", text: "cut" }] } : m),
    };
    for (const [name, drop] of Object.entries(drops)) {
      await t.test(`drops ${name}`, async (t) => {
        const { h, sent } = await foldBehind(t, drop, options, { memory: `MEM ${SECRET}` });
        assert.equal(h.aborts, 0);
        // The memory comes from Spine's own record, so it stays as the model wrote it.
        assert.match(text(sent), new RegExp(`MEM ${SECRET}`));
        assert.doesNotMatch(text(sent), /RAW_FOLDED/);
        // Spine never adds an orphan the earlier handler did not leave.
        const left = orphanResults(drop(buildSessionProjection(h.branch).messages.filter(m => m.role !== "system")));
        assert.deepEqual(orphanResults(sent).filter(id => !left.includes(id)), []);
      });
    }
    await t.test("changes the memory", async (t) => {
      const { h, sent } = await foldBehind(t, rewriteMemory, options, { memory: SECRET });
      assert.equal(h.aborts, 0);
      assert.match(text(sent), /<spine_memory node_id=[^>]*>\\n\[gone\]/);
      assert.doesNotMatch(text(sent), /FAKEKEY-1.*FAKEKEY-1|RAW_FOLDED/);
    });
  });

  test(`${mode}: a changed goal reaches the text Spine repeats`, async (t) => {
    // The result of the call repeats the goal too. It is a message like any other, so a filter sees it.
    const mask = ms => ms.map(m => JSON.parse(text(m).replaceAll(SECRET, "[gone]")));
    for (const [name, turns] of [
      ["open", [["spine_open", { goal: SECRET }], ["read", {}], ["spine_close", { memory: "MEM" }]]],
      ["still open", [["spine_open", { goal: SECRET }], ["read", {}]]],
      ["next", [["spine_open", { goal: "Look" }], ["read", {}], ["spine_next", { goal: SECRET, memory: "MEM" }]]],
    ]) {
      await t.test(name, async (t) => {
        const h = createHarness();
        h.api.on("context", event => ({ messages: mask(event.messages) }));
        createPiExtension(options)(h.api);
        t.after(() => h.emit("session_shutdown"));
        await h.emit("session_start", { reason: "new" });
        await h.recordMessageEnd(user("go"));
        for (const [i, [tool, input]] of turns.entries()) await h.runTurn([{ id: `c${i}`, name: tool, input, result: tool === "read" ? "RAW_FOLDED" : undefined }]);
        await h.runTurn([], "REPLY");
        const sent = await h.emitContext();
        assert.equal(h.aborts, 0);
        assert.deepEqual(h.notifications, []);
        assert.equal(count(sent, SECRET), 0);
        assert.match(text(sent), /<spine_node [^>]*\[gone\]/);
        assert.equal(count(sent, "RAW_FOLDED"), name === "still open" ? 1 : 0);
      });
    }
  });

  test(`${mode}: a Spine call rewritten beyond recognition is sent once, and nothing repeats what it said`, async (t) => {
    const withoutRead = ms => ms.filter(m => !text(m).includes('"in-node"'));
    const rebuilt = rebuildCall("close", { memory: "[gone]" });
    for (const [name, edit] of Object.entries({
      "one for one": rebuilt,
      "with another pair dropped": ms => rebuilt(withoutRead(ms)),
    })) {
      await t.test(name, async (t) => {
        let on = false;
        const { h, sent: whole } = await foldBehind(t, ms => on ? edit(ms) : ms, options, { memory: "DOC" });
        await endRequest(h);
        assert.match(text(whole), /DOC/);
        on = true;
        const sent = await h.emitContext();
        assertUnfolded(h, sent, /rewrote a Spine call.*Load Spine before/);
        assert.equal(count(sent, "DOC"), 0);
        assert.equal(count(sent, "[gone]"), 1);
        assert.equal(count(sent, '"rebuilt-close"'), 2);
        assert.equal(count(sent, "RAW_FOLDED"), name === "one for one" ? 1 : 0);
        assert.doesNotMatch(text(sent), /spine_memory|spineMessageId/);
        // It is said once while it lasts, and the next request folds again.
        await endRequest(h);
        await h.emitContext();
        assertUnfolded(h, sent, /rewrote a Spine call/);
        await endRequest(h);
        on = false;
        const next = await h.emitContext();
        assert.deepEqual(next.slice(0, whole.length), whole);
        await endRequest(h);
        on = true;
        assertUnfolded(h, await h.emitContext(), /rewrote a Spine call/, 2);
      });
    }
    await t.test("a call added beside Pi's own is the handler's", async (t) => {
      const added = [assistant([{ type: "toolCall", id: "example", name: "spine_close", arguments: { memory: "EXAMPLE" } }], "toolUse", LATER), toolResult("example", "spine_close", "ok", LATER)];
      const { h, sent } = await foldBehind(t, ms => [...added, ...ms], options);
      assert.equal(h.aborts, 0);
      assert.match(text(sent), /EXAMPLE[^]*key[^]*MEM/);
      assert.deepEqual(h.notifications, []);
    });
  });

  test(`${mode}: a memory and a goal come from the call that changed the tree, not from one refused beside it`, async (t) => {
    const masked = ["[gone]", "[goal gone]"], args = { memory: masked[0], goal: masked[1] };
    const drop = id => ms => ms.flatMap(m => m.toolCallId === id ? [] : m.role !== "assistant" ? [m] : [{ ...m, content: m.content.filter(p => p.id !== id) }]);
    const renamed = id => ms => ms.map(m => JSON.parse(text(m).replaceAll(`"${id}"`, `"new-${id}"`)));
    for (const [name, edit, [memory, goal]] of [
      ["unedited", ms => ms, ["CORRECT", "NEXT_GOAL"]],
      ["the refused call masked", rewordCall("bad", { memory: "[gone]" }), ["CORRECT", "NEXT_GOAL"]],
      ["the other call masked", rewordCall("switch", args), masked],
      ["the refused call dropped", drop("bad"), ["CORRECT", "NEXT_GOAL"]],
      ["the refused call dropped, the other masked", ms => drop("bad")(rewordCall("switch", args)(ms)), masked],
      ["both renamed, one masked", ms => renamed("bad")(renamed("switch")(rewordCall("switch", args)(ms))), masked],
      ["the refused call dropped, the other renamed and masked", ms => renamed("switch")(drop("bad")(rewordCall("switch", args)(ms))), masked],
    ]) for (const how of ["by a handler", "saved"]) {
      await t.test(`${name}, ${how}`, async (t) => {
        const h = createHarness();
        let live = ms => ms;
        h.api.on("context", event => ({ messages: live(event.messages) }));
        createPiExtension(options)(h.api);
        t.after(() => h.emit("session_shutdown"));
        await h.emit("session_start", { reason: "new" });
        await h.recordMessageEnd(user("go", 20));
        await h.runTurn([{ id: "open", name: "spine_open", input: { goal: "Look" } }]);
        await h.runTurn([
          { id: "bad", name: "spine_close", input: { memory: "WRONG" }, refused: true },
          { id: "switch", name: "spine_next", input: { memory: "CORRECT", goal: "NEXT_GOAL" } },
        ]);
        await h.runTurn([{ id: "end", name: "spine_close", input: { memory: "END" } }]);
        await h.runTurn([], "done");
        if (how === "saved") {
          for (const entry of h.branch.filter(e => e.type === "message")) {
            const content = edit([entry.message])[0]?.content;
            if (text(content ?? null) !== text(entry.message.content)) h.edit(entry, content ? { content } : null);
          }
        } else {
          live = edit;
        }
        for (const again of [false, true]) {
          if (again) await h.emit("session_start", { reason: "reload" });
          const sent = await h.emitContext();
          assert.equal(h.aborts, 0);
          const repeated = text(sent.filter(m => m.customType?.startsWith("spine.")));
          assert.ok(repeated.includes(`\\n${memory}\\n`) && repeated.includes(goal), repeated);
          assert.doesNotMatch(repeated, /WRONG/);
          if (memory === "[gone]") assert.doesNotMatch(text(sent), /CORRECT/);
          // A saved edit cannot rename the call in the result.
          if (how !== "saved" || !name.includes("renamed")) assert.deepEqual(orphanResults(sent), []);
          await endRequest(h);
        }
      });
    }
  });

  test(`${mode}: call ids that a provider uses again keep every call in its own message`, async (t) => {
    // Each response numbers its calls from call_0, and an earlier handler shortens one result into a new object.
    const shorten = word => ms => ms.map((m, i) => m.role === "toolResult" && text(m).includes(word)
      ? { role: m.role, toolCallId: m.toolCallId, toolName: m.toolName, content: [{ type: "text", text: "SHORT" }], isError: false, timestamp: LATER + i } : m);
    const maskMemory = ms => ms.map(m => m.role !== "assistant" ? m : { ...m, content: m.content.map(p => p.arguments?.memory ? { ...p, arguments: { ...p.arguments, memory: "[gone]" } } : p) });
    for (const [name, edit, memory, shown] of [
      ["unedited", ms => ms, "CORRECT", ["RAW_LIVE", "RAW_LAST"]],
      ["a result rebuilt outside the node", shorten("RAW_LIVE"), "CORRECT", ["RAW_LAST"]],
      ["a result rebuilt inside the node", shorten("RAW_TWO"), "CORRECT", ["RAW_ONE", "RAW_LIVE", "RAW_LAST"]],
      ["the memory masked too", ms => maskMemory(shorten("RAW_LIVE")(ms)), "[gone]", ["RAW_LAST"]],
    ]) {
      await t.test(name, async (t) => {
        const h = createHarness();
        let live = ms => ms;
        h.api.on("context", event => ({ messages: live(event.messages) }));
        createPiExtension(options)(h.api);
        t.after(() => h.emit("session_shutdown"));
        await h.emit("session_start", { reason: "new" });
        await h.recordMessageEnd(user("go", 20));
        const read = (id, result) => ({ id, name: "read", input: {}, result });
        await h.runTurn([{ id: "call_0", name: "spine_open", input: { goal: "Look" } }], "one");
        await h.runTurn([read("call_0", "RAW_ONE"), read("call_1", "RAW_TWO")], "two");
        await h.runTurn([{ id: "call_0", name: "spine_close", input: { memory: "WRONG" }, refused: true }, { id: "call_1", name: "spine_next", input: { memory: "CORRECT", goal: "NEXT_GOAL" } }], "three");
        await h.runTurn([{ id: "call_0", name: "spine_close", input: { memory: "END" } }], "four");
        await h.runTurn([read("call_0", "RAW_LIVE")], "five");
        await h.runTurn([read("call_0", "RAW_LAST")], "six");
        live = edit;
        for (const again of [false, true]) {
          if (again) await h.emit("session_start", { reason: "reload" });
          const sent = await h.emitContext();
          assert.equal(h.aborts, 0);
          assert.equal(h.notifications.length, 0);
          const repeated = text(sent.filter(m => m.customType?.startsWith("spine.")));
          assert.ok(repeated.includes(`\\n${memory}\\n`) && repeated.includes("NEXT_GOAL") && !repeated.includes("WRONG"), repeated);
          assert.deepEqual(["RAW_ONE", "RAW_TWO", "RAW_LIVE", "RAW_LAST"].filter(word => count(sent, word) > 0), shown);
          assert.equal(count(sent, "SHORT"), name === "unedited" ? 0 : 1);
          assert.deepEqual(orphanResults(sent), []);
          await endRequest(h);
        }
      });
    }
  });

  test(`${mode}: two Spine calls of one response that share an id are told apart by their tool`, async (t) => {
    const close = { id: "same", name: "spine_close", input: { memory: "WRONG" }, refused: true };
    const next = { id: "same", name: "spine_next", input: { memory: "CORRECT", goal: "NEXT_GOAL" } };
    const twin = { ...next, input: { memory: "WRONG", goal: "WRONG_GOAL" }, refused: true };
    const maskNext = change => ms => ms.map(m => m.role !== "assistant" ? m : { ...m, content: m.content.map(p => p.name === "spine_next" ? { ...p, ...change, arguments: { memory: "[gone]", goal: "[goal gone]" } } : p) });
    for (const [name, calls, edit, memory] of [
      ["the refused call first", [close, next], ms => ms, "CORRECT"],
      ["the refused call last", [next, close], ms => ms, "CORRECT"],
      ["the other call masked", [close, next], maskNext({}), "[gone]"],
      // Its result still has the old id, so nothing says which call this is.
      ["the other call masked and renamed", [close, next], maskNext({ id: "new" }), null],
      ["the same tool", [next, twin], ms => ms, "CORRECT"],
      ["the same tool, masked", [next, twin], maskNext({}), null],
    ]) {
      await t.test(name, async (t) => {
        const h = createHarness();
        let live = ms => ms;
        h.api.on("context", event => ({ messages: live(event.messages) }));
        createPiExtension(options)(h.api);
        t.after(() => h.emit("session_shutdown"));
        await h.emit("session_start", { reason: "new" });
        await h.recordMessageEnd(user("go", 20));
        await h.runTurn([{ id: "open", name: "spine_open", input: { goal: "Look" } }]);
        await h.runTurn(calls);
        await h.runTurn([{ id: "end", name: "spine_close", input: { memory: "END" } }]);
        await h.runTurn([], "done");
        live = edit;
        const repeated = text((await h.emitContext()).filter(m => m.customType?.startsWith("spine.")));
        assert.equal(h.aborts, 0);
        if (memory === null) return assert.equal(repeated, "[]");
        assert.ok(repeated.includes(`\\n${memory}\\n`) && !repeated.includes("WRONG"), repeated);
        assert.ok(repeated.includes(memory === "CORRECT" ? "NEXT_GOAL" : "[goal gone]"), repeated);
      });
    }
  });

  test(`${mode}: calls grouped across a fold are sent with their results`, async (t) => {
    const drop = ids => ms => ms.flatMap(m => m.role === "toolResult" ? ids.includes(m.toolCallId) ? [] : [m]
      : m.role !== "assistant" ? [m] : [{ ...m, content: m.content.filter(p => !ids.includes(p.id)) }].filter(m => m.content.length > 0));
    // `b` stays in the message that made it, and `c` joins it. Both results follow.
    const group = ms => {
      const c = ms.find(m => m.role === "assistant" && m.content.some(p => p.id === "c")), result = ms.find(m => m.toolCallId === "c");
      return ms.flatMap(m => m === c || m === result ? [] : m.role === "assistant" && m.content.some(p => p.id === "b") ? [{ ...m, content: [...m.content, ...c.content] }]
        : m.toolCallId === "b" ? [m, ...(result ? [result] : [])] : [m]);
    };
    const rename = ms => JSON.parse(text(ms).replaceAll(/"([abc])"/g, '"new-$1"'));
    const lessA = drop(["a", "close"]);
    for (const [name, edit, calls, raw] of [
      ["the ids kept", ms => group(lessA(ms)), ["b", "c"], ["RAW_B", "RAW_C"]],
      ["the call ids renamed", ms => rename(group(lessA(ms))), ["new-b", "new-c"], ["RAW_B", "RAW_C"]],
      ["the results dropped", ms => group(lessA(ms)).filter(m => m.role !== "toolResult" || !["b", "c"].includes(m.toolCallId)), ["b", "c"], []],
      ["all three", group, ["a", "b", "c"], ["RAW_A", "RAW_B", "RAW_C"]],
      ["not grouped, the ids shifted", ms => JSON.parse(text(drop(["a"])(ms)).replaceAll('"b"', '"a"').replaceAll('"c"', '"b"')), ["b"], ["RAW_C"]],
    ]) {
      await t.test(name, async (t) => {
        const h = createHarness();
        let live = ms => ms;
        h.api.on("context", event => ({ messages: live(event.messages) }));
        createPiExtension(options)(h.api);
        t.after(() => h.emit("session_shutdown"));
        await h.emit("session_start", { reason: "new" });
        await h.recordMessageEnd(user("go", 20));
        await h.runTurn([{ id: "open", name: "spine_open", input: { goal: "Look" } }]);
        await h.runTurn(["a", "b"].map(id => ({ id, name: "read", input: {}, result: `RAW_${id.toUpperCase()}` })));
        await h.runTurn([{ id: "close", name: "spine_close", input: { memory: "MEM" } }]);
        await h.runTurn([{ id: "c", name: "read", input: {}, result: "RAW_C" }]);
        live = edit;
        const sent = await h.emitContext();
        assert.equal(h.aborts, 0);
        assert.deepEqual(orphanResults(sent), []);
        assert.deepEqual(sent.flatMap(m => m.role === "assistant" ? m.content.filter(p => p.name === "read").map(p => p.id) : []), calls);
        assert.deepEqual(["RAW_A", "RAW_B", "RAW_C"].filter(word => count(sent, word) > 0), raw);
        for (const word of raw) assert.equal(count(sent, word), 1);
        assert.equal(count(sent.filter(m => m.customType === "spine.memory"), "MEM"), 1);
        assert.doesNotMatch(text(sent), /spineMessageId/);
      });
    }
  });

  test(`${mode}: a memory and a goal are never taken from another call of the message`, async (t) => {
    const calls = m => m.role === "assistant" ? m.content.filter(p => p.type === "toolCall") : [];
    // The message with both calls, reversed, under new ids that its results get too. The call that counts says something new.
    const rewrite = (ms, { results = r => [r], rename = id => `new-${id}` } = {}) => {
      const both = ms.find(m => calls(m).length === 2);
      return ms.flatMap(m => m === both ? [{ ...m, content: m.content.map(p => p.id !== "good" ? { ...p, id: rename(p.id) }
        : { ...p, id: rename(p.id), arguments: { memory: "EDITED", goal: "NEW_GOAL" } }).reverse() }]
        : both && calls(both).some(p => p.id === m.toolCallId) ? results({ ...m, toolCallId: rename(m.toolCallId) }) : [m]);
    };
    const close = { id: "bad", name: "spine_close", input: { memory: "WRONG" }, refused: true };
    const twin = { id: "bad", name: "spine_next", input: { memory: "WRONG", goal: "WRONG_GOAL" }, refused: true };
    for (const [name, refused, edit, folds] of [
      ["the results kept", close, ms => rewrite(ms), true],
      ["the results dropped", close, ms => rewrite(ms, { results: () => [] }), false],
      ["the same tool, the results kept", twin, ms => rewrite(ms), true],
      ["the same tool, the results dropped", twin, ms => rewrite(ms, { results: () => [] }), false],
      ["one new id for both", twin, ms => rewrite(ms, { rename: () => "new" }), false],
    ]) {
      await t.test(name, async (t) => {
        const h = createHarness();
        let live = ms => ms;
        h.api.on("context", event => ({ messages: live(event.messages) }));
        createPiExtension(options)(h.api);
        t.after(() => h.emit("session_shutdown"));
        await h.emit("session_start", { reason: "new" });
        await h.recordMessageEnd(user("go", 20));
        await h.runTurn([{ id: "open", name: "spine_open", input: { goal: "Look" } }]);
        await h.runTurn([{ id: "a", name: "read", input: {}, result: "RAW_A" }]);
        const next = { id: "good", name: "spine_next", input: { memory: "CORRECT", goal: "OLD_GOAL" } };
        await h.runTurn(refused === close ? [refused, next] : [next, refused]);
        await h.runTurn([{ id: "end", name: "spine_close", input: { memory: "END" } }]);
        await h.runTurn([], "done");
        live = edit;
        for (const again of [false, true]) {
          if (again) await h.emit("session_start", { reason: "reload" });
          const sent = await h.emitContext();
          const repeated = text(sent.filter(m => m.customType?.startsWith("spine.")));
          assert.equal(h.aborts, 0);
          assert.doesNotMatch(repeated, /WRONG|CORRECT|OLD_GOAL|summary=\\"\\"/);
          assert.equal(repeated.includes("EDITED") && repeated.includes("NEW_GOAL"), folds, repeated);
          assert.equal(count(sent, "RAW_A"), folds ? 0 : 1);
          assert.deepEqual(orphanResults(sent), []);
          await endRequest(h);
        }
      });
    }
  });

  test(`${mode}: a group folds only if every call is known to be from the message it stands for`, async (t) => {
    // Pi's list: a and b inside the node, c and d in two replies outside it. The handler puts c into the message of b.
    const read = (id, mark) => ({ id, name: "read", input: { path: mark }, result: `RAW_${mark}` });
    const has = (m, mark) => m.role === "assistant" && m.content.some(p => p.arguments?.path === mark);
    const group = ({ without = [] } = {}) => ms => {
      const from = ms.find(m => has(m, "C"));
      return ms.flatMap(m => m === from || m.content?.some?.(p => p.name === "spine_close") || without.some(word => text(m).includes(word)) || m.toolName === "spine_close" ? []
        : has(m, "B") ? [{ ...m, content: [...m.content.filter(p => p.arguments?.path !== "A"), ...from.content] }] : [m]);
    };
    for (const [name, ids, edit, raw] of [
      ["d has the id of c", ["a", "b", "c", "c"], group({ without: ["RAW_A", "RAW_C"] }), ["RAW_B", "RAW_D"]],
      ["c has the id of a", ["a", "b", "a", "d"], group({ without: ["RAW_A", "RAW_C"] }), ["RAW_B", "RAW_D"]],
      ["c has the id of b", ["a", "b", "b", "d"], group({ without: ["RAW_A", "RAW_C"] }), ["RAW_B", "RAW_D"]],
      ["each reply starts again", ["0", "1", "0", "0"], group({ without: ["RAW_A", "RAW_C"] }), ["RAW_B", "RAW_D"]],
      ["no result is left", ["a", "b", "c", "c"], group({ without: ["RAW_A", "RAW_B", "RAW_C"] }), ["RAW_D"]],
    ]) {
      await t.test(name, async (t) => {
        const h = createHarness();
        let live = ms => ms;
        h.api.on("context", event => ({ messages: live(event.messages) }));
        createPiExtension(options)(h.api);
        t.after(() => h.emit("session_shutdown"));
        await h.emit("session_start", { reason: "new" });
        await h.recordMessageEnd(user("go", 20));
        await h.runTurn([{ id: "open", name: "spine_open", input: { goal: "Look" } }]);
        await h.runTurn([read(ids[0], "A"), read(ids[1], "B")]);
        await h.runTurn([{ id: "close", name: "spine_close", input: { memory: "MEM" } }]);
        await h.runTurn([read(ids[2], "C")]);
        await h.runTurn([read(ids[3], "D")]);
        live = edit;
        const sent = await h.emitContext();
        assert.equal(h.aborts, 0);
        assert.deepEqual(orphanResults(sent), []);
        assert.deepEqual(["B", "C", "D"].map(mark => sent.filter(m => has(m, mark)).length), [1, 1, 1]);
        assert.deepEqual(["RAW_A", "RAW_B", "RAW_C", "RAW_D"].filter(word => count(sent, word) > 0), raw);
        assert.equal(count(sent.filter(m => m.customType === "spine.memory"), "MEM"), 1);
      });
    }
  });

  test(`${mode}: an edit copies no message that a fold hides`, async (t) => {
    const h = createHarness();
    h.api.on("context", event => ({ messages: event.messages.map(m => text(m).includes("mask me") ? { ...m, content: "masked" } : m) }));
    createPiExtension(options)(h.api);
    t.after(() => h.emit("session_shutdown"));
    await h.emit("session_start", { reason: "new" });
    await h.recordMessageEnd(user("mask me", 20));
    await h.runTurn([{ id: "open", name: "spine_open", input: { goal: "Look" } }]);
    for (let i = 0; i < 8; i++) await h.runTurn([{ id: `r${i}`, name: "read", input: {}, result: "RAW_FOLDED" }]);
    await h.runTurn([{ id: "close", name: "spine_close", input: { memory: "MEM" } }]);
    await h.runTurn([], "done");
    const real = globalThis.structuredClone;
    let copied = 0;
    t.after(() => { globalThis.structuredClone = real; });
    globalThis.structuredClone = (value, ...rest) => { if (value?.role === "assistant" && text(value).includes('"read"')) copied++; return real(value, ...rest); };
    const sent = await h.emitContext();
    globalThis.structuredClone = real;
    assert.equal(count(sent, "RAW_FOLDED"), 0);
    assert.equal(copied, 0);
  });

  test(`${mode}: a message split or merged before Spine keeps what was removed out`, async (t) => {
    const part = (m, type) => m.content.filter(p => p.type === type);
    const bare = ({ spineMessageId, ...m }) => m;
    const split = (first, second) => ms => ms.flatMap(m => !text(m).includes("DOC") ? [m] : [
      first({ ...m, content: part(m, "text") }), second(reword("close", { memory: "[gone]" })([{ ...m, content: part(m, "toolCall") }])[0]),
    ]);
    const renew = m => bare(JSON.parse(text(m).replaceAll('"close"', '"renewed"')));
    const same = m => m;
    // A text that keeps the id folds with its node, as it does without an edit. Any other part is sent as it came.
    for (const [name, edit, finished] of [
      ["only the call keeps the id", split(bare, same), 1],
      ["both parts keep the id", split(same, same), 1],
      ["only the text keeps the id", split(same, bare), 0],
      ["only the text keeps the id, and the call gets a new one", ms => split(same, renew)(ms).map(m => m.toolCallId === "close" ? renew(m) : m), 0],
      ["the call moves into another message", (ms) => {
        const [close, result] = reword("close", { memory: "[gone]" })(ms.filter(m => text(m).includes('"close"')));
        return ms.flatMap(m => text(m).includes('"close"') ? [] : text(m).includes('"live"') && m.role === "assistant" ? [{ ...m, content: [...close.content, ...m.content] }, result] : [m]);
      }, 1],
    ]) {
      await t.test(name, async (t) => {
        const h = createHarness();
        h.api.on("context", event => ({ messages: edit(event.messages) }));
        createPiExtension(options)(h.api);
        t.after(() => h.emit("session_shutdown"));
        await h.emit("session_start", { reason: "new" });
        await h.recordMessageEnd(user("go", 20));
        await h.runTurn([{ id: "open", name: "spine_open", input: { goal: "Look" } }]);
        await h.runTurn([{ id: "in-node", name: "read", input: {}, result: "RAW_FOLDED" }]);
        await h.runTurn([{ id: "close", name: "spine_close", input: { memory: "DOC" } }], "Finished");
        await h.runTurn([{ id: "live", name: "read", input: {}, result: "RAW_LIVE" }]);
        for (const again of [false, true]) {
          if (again) await h.emit("session_start", { reason: "reload" });
          const sent = await h.emitContext();
          assert.equal(h.aborts, 0);
          assert.equal(count(sent, "DOC"), 0);
          assert.match(text(sent), /\[gone\]/);
          assert.equal(count(sent, "Finished"), finished);
          assert.equal(count(sent, "RAW_LIVE"), 1);
          assert.equal(count(sent, "RAW_FOLDED"), 0);
          assert.deepEqual(orphanResults(sent), []);
          for (const [at, m] of sent.entries()) {
            if (m.role === "toolResult") assert.ok(sent.findIndex(x => x.role === "assistant" && x.content.some(p => p.id === m.toolCallId)) < at);
          }
          assert.doesNotMatch(text(sent), /spineMessageId/);
          await endRequest(h);
        }
      });
    }
  });

  test(`${mode}: a weak match does not take the entry of a better one`, async (t) => {
    let on = false;
    const h = createHarness();
    // Same type and time as Pi's own note, which is unchanged. Only the time matches.
    h.api.on("context", event => on ? { messages: event.messages.flatMap(m => m.content === "OLD_NOTE" ? [{ ...m, content: "NEW_NOTE" }, m] : [m]) } : undefined);
    createPiExtension(options)(h.api);
    t.after(() => h.emit("session_shutdown"));
    await h.emit("session_start", { reason: "new" });
    await h.recordMessageEnd(user("go", 20));
    await h.runTurn([{ id: "open", name: "spine_open", input: { goal: "Look" } }]);
    await h.recordMessageEnd({ role: "custom", customType: "note", content: "OLD_NOTE", display: false, timestamp: 30 });
    await closedNode(h, "INNER");
    await h.runTurn([{ id: "close", name: "spine_close", input: { memory: "MEM" } }]);
    await h.runTurn([], "REPLY");
    const whole = await h.emitContext();
    await endRequest(h);
    on = true;
    const sent = await h.emitContext();
    assert.equal(count(sent, "OLD_NOTE"), count(whole, "OLD_NOTE"));
    assert.equal(count(sent, "NEW_NOTE"), 1);
  });

  test(`${mode}: Spine's ids stay in the session and out of the request`, async (t) => {
    let seen;
    const { h, sent } = await foldBehind(t, ms => (seen = ms), options);
    const saved = h.branch.filter(e => e.type === "message").map(e => e.message.spineMessageId);
    assert.equal(new Set(saved).size, saved.length);
    assert.ok(saved.every(id => typeof id === "string"));
    assert.deepEqual(seen.map(m => m.spineMessageId), saved);
    assert.doesNotMatch(text(sent), /spineMessageId/);
    await endRequest(h);
    assert.doesNotMatch(text(await h.emitContext()), /spineMessageId/);
  });

  test(`${mode}: an unmatched message is sent once as it came, and the rest folds`, async (t) => {
    const isKey = m => m.role === "user" && text(m).includes(SECRET);
    const inNode = m => text(m).includes('"in-node"');
    const bare = (content, i) => ({ role: "user", content, timestamp: LATER + i });
    const cases = {
      "a user message rebuilt without its id": [ms => ms.map((m, i) => isKey(m) ? bare("NEW", i) : m), "NEW", 1],
      "a user message dropped and another added": [ms => [...ms.filter(m => !isKey(m)), bare("NEW", 0)], "NEW", 1],
      "a folded pair rebuilt under a new call id": [rebuildCall("in-node", { path: "NEW" }), "NEW", 1],
      "a result rebuilt under a new call id": [ms => rebuildCall("in-node", {})(ms).map((m, i) => m.role === "assistant" ? ms[i] : m), "rebuilt-in-node", 1],
      "a folded pair dropped and a reminder added": [ms => [...ms.filter(m => !inNode(m)), bare("NEW", 0)], "NEW", 0],
      "a copy of a message added": [ms => [...ms, { ...ms[0], content: "NEW" }], "NEW", 0],
      "the ids lost and nothing else": [ms => ms.map(({ spineMessageId, ...m }) => m), "NEW", 0],
    };
    for (const [name, [edit, mark, lost]] of Object.entries(cases)) {
      await t.test(name, async (t) => {
        let on = false;
        const { h, sent: whole } = await foldBehind(t, ms => on ? edit(ms) : ms, options);
        await endRequest(h);
        on = true;
        const sent = await h.emitContext();
        assert.equal(h.aborts, 0);
        assert.deepEqual(h.notifications, []);
        assert.equal(count(sent, mark), name.startsWith("the ids") ? 0 : 1);
        assert.match(text(sent), /<spine_memory[^]*MEM[^]*RAW_LIVE[^]*\[U2\][^]*next/);
        assert.doesNotMatch(text(sent), /spineMessageId/);
        // Only the message that could not be placed has lost its label.
        assert.equal(count(sent, "[U1]"), name.includes("user message") ? 0 : 1);
        if (name.includes("user message")) assert.equal(count(sent, SECRET), 0);
        assert.equal(count(sent, "RAW_FOLDED"), name.endsWith("new call id") ? 1 : 0);
        if (!name.startsWith("a result")) assert.deepEqual(orphanResults(sent), []);
        if (!lost) assert.deepEqual(sent.slice(0, whole.length), whole);
      });
    }
  });

  test(`${mode}: a session without ids folds what is unchanged and sends the rest as it came`, async (t) => {
    const read = m => text(m).includes('"in-node"') || text(m).includes('"live"');
    for (const [name, edit] of Object.entries({
      "trim results": rewriteResults,
      "drop a user message": ms => ms.filter(m => !text(m).includes(SECRET)),
      "drop calls": ms => ms.filter(m => !read(m)),
      "redact a user message": ms => ms.map(m => m.role === "user" ? { ...m, content: m.content.replace(SECRET, "[gone]") } : m),
    })) {
      await t.test(name, async (t) => {
        let on = false;
        const { h } = await foldBehind(t, ms => on ? edit(ms) : ms, options, { ids: false });
        await endRequest(h);
        on = true;
        const sent = text(await h.emitContext());
        assert.equal(h.aborts, 0);
        assert.match(sent, /MEM/);
        assert.doesNotMatch(sent, /(RAW|CUT)_FOLDED/);
        if (name === "redact a user message") {
          assert.equal(sent.split("key [gone]").length, 2);
          assert.doesNotMatch(sent, new RegExp(`${SECRET}|\\[U1\\]`));
        }
      });
    }
  });

  test(`${mode}: a call id outweighs another message's timestamp`, async (t) => {
    const edit = ms => {
      const old = ms.find(m => m.role === "assistant" && text(m).includes('"in-node"'));
      return ms.filter(m => !text(m).includes('"in-node"'))
        .map(m => m.role === "assistant" && text(m).includes('"live"') ? { ...m, timestamp: old.timestamp } : m);
    };
    const { h, sent } = await foldBehind(t, edit, options);
    assert.equal(h.aborts, 0);
    assert.deepEqual(orphanResults(sent), []);
    assert.match(text(sent), /MEM[^]*"id":"live"[^]*RAW_LIVE/);
  });

  test(`${mode}: a handler's own message can hold any details and keeps its place`, async (t) => {
    const cycle = {};
    cycle.self = cycle;
    for (const details of [{ n: 1n }, cycle]) {
      const note = { role: "custom", customType: "note", content: "NOTE", display: false, timestamp: LATER, details };
      const before = part => ms => ms.flatMap(m => m.role === "assistant" && text(m).includes(part) ? [note, m] : [m]);
      for (const [part, place] of [
        ['"open"', ["user", "NOTE", "spine.node", "spine.memory"]],
        ['"live"', ["user", "spine.node", "spine.memory", "NOTE"]],
      ]) {
        const { h, sent } = await foldBehind(t, before(part), options);
        assert.equal(h.aborts, 0);
        assert.deepEqual(h.entries.filter(e => e.customType === "spine.fault.v1"), []);
        const names = sent.map(m => m.content === "NOTE" ? "NOTE" : m.customType ?? m.role);
        assert.deepEqual(names.filter(name => place.includes(name)).slice(0, 4), place);
      }
    }
  });

  test(`${mode}: what a handler removes stays out in either load order`, async (t) => {
    for (const order of ["before", "after"]) {
      for (const edit of [
        ms => ms.filter(m => !text(m).includes(SECRET)),
        ms => ms.map(m => m.role === "user" ? { ...m, content: m.content.replace(SECRET, "[gone]") } : m),
      ]) {
        const { h, sent } = await foldBehind(t, edit, options, { order });
        await endRequest(h);
        const again = await h.emitContext();
        assert.equal(h.aborts, 0);
        for (const s of [text(sent), text(again)]) {
          assert.doesNotMatch(s, new RegExp(`${SECRET}|RAW_FOLDED`));
          assert.match(s, /MEM[^]*RAW_LIVE[^]*next/);
        }
      }
    }
  });

  test(`${mode}: reasoning is only replayed behind the prefix it was sampled behind`, async (t) => {
    let edit = ms => ms;
    const { h } = await foldBehind(t, ms => edit(ms), options, { memory: "DOC" });
    await endRequest(h);
    const prefixes = new Map(), replayed = [];
    const request = async (nextEdit) => {
      edit = nextEdit;
      const sent = await h.emitContext(), id = `rs_${prefixes.size}`;
      const before = [], seen = [];
      for (const m of sent) {
        for (const p of m.role === "assistant" ? m.content : []) {
          if (p.type !== "thinking") continue;
          seen.push(p.thinkingSignature);
          assert.equal(text(before), prefixes.get(p.thinkingSignature), `${p.thinkingSignature} in request ${id}`);
        }
        before.push([m.role, m.content]);
      }
      prefixes.set(id, text(before));
      replayed.push(seen.join());
      const message = assistant([{ type: "thinking", thinking: "why", thinkingSignature: id }, { type: "text", text: `ANSWER ${id}` }], "stop", LATER + prefixes.size);
      await h.recordMessageEnd(message);
      await h.emit("turn_end", { type: "turn_end", turnIndex: 0, message, toolResults: [] });
      await h.recordMessageEnd(user(`again ${id}`, LATER + 100 + prefixes.size));
    };
    const fold = ms => ms, unfold = rebuildCall("close", { memory: "[gone]" });
    for (const next of [fold, fold, unfold, fold, unfold, unfold, fold]) await request(next);
    assert.equal(h.aborts, 0);
    // Folded requests replay what folded ones sampled; an unfolded one, and what it sampled, replays nothing.
    assert.deepEqual(replayed, ["", "rs_0", "", "rs_0,rs_1", "", "", "rs_0,rs_1,rs_3"]);
    await h.emit("session_start", { reason: "reload" });
    await request(fold);
    assert.equal(replayed.at(-1), "rs_0,rs_1,rs_3,rs_6");
  });

  test(`${mode}: a reply rebuilt without its id does not bring back reasoning from another prefix`, async (t) => {
    const isReply = m => m.role === "assistant" && m.content.some(p => p.type === "thinking");
    const anew = keep => ms => ms.map((m, i) => !isReply(m) ? m
      : { role: m.role, content: m.content, api: m.api, provider: m.provider, model: m.model, stopReason: m.stopReason, usage: m.usage, timestamp: LATER + 500 + i, ...(keep ? { spineWithoutReasoning: m.spineWithoutReasoning } : {}) });
    const unfold = rebuildCall("close", { memory: "[gone]" });
    for (const [name, first, then] of [
      ["sampled without folds, marked", unfold, anew(true)],
      ["sampled without folds, the mark lost too", unfold, anew(false)],
      ["sampled before the fold", ms => ms, anew(false)],
    ]) {
      await t.test(name, async (t) => {
        let edit = first;
        const h = createHarness();
        h.api.on("context", event => ({ messages: edit(event.messages) }));
        createPiExtension(options)(h.api);
        t.after(() => h.emit("session_shutdown"));
        await h.emit("session_start", { reason: "new" });
        await h.recordMessageEnd(user("go", 20));
        await h.runTurn([{ id: "open", name: "spine_open", input: { goal: "Look" } }]);
        await h.runTurn([{ id: "in-node", name: "read", input: {}, result: "RAW_FOLDED" }]);
        await h.runTurn([{ id: "close", name: "spine_close", input: { memory: "DOC" } }]);
        const seen = ms => text(ms.map(m => [m.role, m.content]));
        const prefix = seen(await h.emitContext());
        const reply = assistant([{ type: "thinking", thinking: "why", thinkingSignature: "rs_1" }, { type: "text", text: "BECAUSE" }], "stop", 40);
        await h.recordMessageEnd(reply);
        await h.emit("turn_end", { type: "turn_end", turnIndex: 0, message: reply, toolResults: [] });
        await h.recordMessageEnd(user("next", 41));
        edit = then;
        for (const again of [false, true]) {
          if (again) await h.emit("session_start", { reason: "reload" });
          const sent = await h.emitContext();
          assert.equal(count(sent, "BECAUSE"), 1);
          assert.doesNotMatch(text(sent), /spineWithoutReasoning|RAW_FOLDED/);
          const at = sent.findIndex(isReply);
          if (at >= 0) assert.equal(seen(sent.slice(0, at)), prefix);
          await endRequest(h);
        }
      });
    }
  });

  test(`${mode}: equal messages are told apart by id, call or neighbours, never by guessing`, async (t) => {
    const same = m => text(m).includes("same");
    const drop = nth => ms => { let seen = 0; return ms.filter(m => !same(m) || seen++ !== nth); };
    const session = async (steps, harness) => {
      const h = createHarness(undefined, harness);
      let edit = ms => ms;
      h.api.on("context", event => ({ messages: edit(event.messages) }));
      createPiExtension(options)(h.api);
      t.after(() => h.emit("session_shutdown"));
      await h.emit("session_start", { reason: "new" });
      for (const step of steps) {
        if (step === "same") await h.recordMessageEnd(user("same", 7));
        else if (step === "say same") await h.recordMessageEnd(assistant([{ type: "text", text: "same" }], "stop", 7));
        else if (step === "open") await h.runTurn([{ id: `o${h.branch.length}`, name: "spine_open", input: { summary: "Look" } }]);
        else if (step === "close") await h.runTurn([{ id: `c${h.branch.length}`, name: "spine_close", input: { memory: "MEM" } }]);
        else await h.runTurn([], step);
      }
      return { h, async send(next) {
        edit = next;
        const sent = await h.emitContext();
        await endRequest(h);
        return sent;
      } };
    };

    await t.test("[U1] or [U2] is told by the id", async () => {
      const { h, send } = await session(["same", "same"]);
      const left = async nth => text(await send(drop(nth))).match(/U[12]/g);
      assert.deepEqual([await left(0), await left(1)], [["U2"], ["U1"]]);
      assert.equal(h.aborts, 0);
    });
    await t.test("[U1] or [U2] is sent without a label in a session without ids", async () => {
      const { h, send } = await session(["same", "same"], { ids: false });
      for (const nth of [0, 1]) {
        const sent = text(await send(drop(nth)));
        assert.equal(sent.split("same").length, 2);
        assert.doesNotMatch(sent, /\[U[12]\]/);
      }
      assert.equal(h.aborts, 0);
      assert.deepEqual(h.notifications, []);
    });
    await t.test("a neighbour tells them apart", async () => {
      const { h, send } = await session(["same", "REPLY", "same"]);
      const [first, second] = [text(await send(drop(0))), text(await send(drop(1)))];
      assert.equal(h.aborts, 0);
      assert.match(first, /REPLY[^]*U2/);
      assert.doesNotMatch(first, /U1/);
      assert.match(second, /U1[^]*REPLY/);
      assert.doesNotMatch(second, /U2/);
    });
    await t.test("both are folded away", async () => {
      const { h, send } = await session(["open", "say same", "say same", "close", "REPLY"]);
      const whole = await send(ms => ms);
      for (const nth of [0, 1]) assert.deepEqual((await send(drop(nth))).slice(0, whole.length), whole);
      assert.equal(h.aborts, 0);
    });
    await t.test("the first and the last are folded away, the middle one is not", async () => {
      const steps = ["open", "say same", "close", "say same", "open", "say same", "close", "REPLY"];
      for (const nth of [0, 1, 2]) {
        const { h, send } = await session(steps);
        const only = ms => ms.filter(same).filter((_, i) => i === nth);
        assert.equal(text(await send(only)).includes("same"), nth === 1);
        assert.equal(h.aborts, 0);
        const old = await session(steps, { ids: false });
        assert.equal(count(await old.send(only), "same"), 1);
        assert.equal(old.h.aborts, 0);
      }
    });
    await t.test("a handler's own copy is not folded", async () => {
      const { h, send } = await session(["same", "REPLY"]);
      const sent = await send(ms => [...ms, ms[0]]);
      assert.equal(h.aborts, 0);
      assert.match(text(sent), /U1[^]*REPLY/);
      assert.equal(sent.at(-1).content, "same");
    });
  });
}

test("an edited request goes out as it came when a retained message has no entry id", async (t) => {
  for (const [name, change] of Object.entries({
    untouched: messages => messages,
    added: messages => [...messages, user("INJECTED", LATER)],
    edited: messages => messages.map(m => m.role === "user" ? { ...m, content: m.content.replace(SECRET, "[gone]") } : m),
  })) {
    let edit = messages => messages;
    const h = createHarness(`no-entry-id-${name}`);
    h.api.on("context", event => ({ messages: edit(event.messages) }));
    createPiExtension({ compaction: "host" })(h.api);
    t.after(() => h.emit("session_shutdown"));
    await h.emit("session_start", { reason: "new" });
    await h.recordMessageEnd(user("first", 30));
    await h.runTurn([], "reply");
    const kept = await h.recordMessageEnd(user(`kept ${SECRET}`, 31));
    await h.runTurn([], "reply 2");
    const checkpoint = h.appendCompaction({ summary: "sum", firstKeptEntryId: kept.id, tokensBefore: 10, fromHook: false });
    await h.emit("session_compact", { type: "session_compact", compactionEntry: checkpoint, fromExtension: false, reason: "manual", willRetry: false });
    // Barriers written before Spine stored entry ids.
    delete h.branch.findLast(e => e.customType === "spine.compact.v1").data.replacementEntryIds;
    await h.emit("session_start", { reason: "resume" });
    edit = change;
    const sent = text(await h.emitContext());
    if (name === "edited") {
      assertUnfolded(h, JSON.parse(sent), /does not record which entries they are/);
      assert.match(sent, /kept \[gone\]/);
      assert.doesNotMatch(sent, new RegExp(SECRET));
    } else {
      assert.equal(h.aborts, 0);
      assert.match(sent, new RegExp(`kept ${SECRET}`));
      assert.equal(sent.includes("INJECTED"), name === "added");
    }
  }
});

test("a headless run prints why Spine did not fold a request", async (t) => {
  const printed = t.mock.method(console, "error", () => {});
  const h = createHarness("headless-reason");
  h.ctx.hasUI = false;
  h.api.on("context", event => ({ messages: rebuildCall("open", { goal: "changed" })(event.messages) }));
  createPiExtension()(h.api);
  t.after(() => h.emit("session_shutdown"));
  await h.emit("session_start", { reason: "new" });
  await h.recordMessageEnd(user("go"));
  await h.runTurn([{ id: "open", name: "spine_open", input: { goal: "Look" } }]);
  for (let at = 0; at < 2; at += 1) {
    assert.equal(count(await h.emitContext(), "changed"), 1);
    await endRequest(h);
  }
  assert.equal(printed.mock.callCount(), 1);
  assert.match(printed.mock.calls[0].arguments[0], /Spine sent a request without folding it: .*rewrote a Spine call/);
});

test("the work for equal messages grows with their number, not with their combinations", async (t) => {
  const reads = {};
  for (const size of [48, 96]) {
    const h = createHarness(`equal-${size}`, { ids: false });
    let on = false, seen = 0;
    h.api.on("context", event => on ? { messages: event.messages.slice(1).map(({ content, ...m }) =>
      Object.defineProperty(m, "content", { enumerable: true, get() { seen += 1; return content; } })) } : undefined);
    createPiExtension()(h.api);
    t.after(() => h.emit("session_shutdown"));
    await h.emit("session_start", { reason: "new" });
    for (let at = 0; at < size; at += 1) await h.recordMessageEnd(user("same", 7));
    on = true;
    assert.equal(count(await h.emitContext(), "same"), size - 1);
    assert.equal(h.aborts, 0);
    reads[size] = seen;
  }
  assert.ok(reads[96] <= 2.2 * reads[48] && reads[96] <= 96 * 20, text(reads));
});

/** A host checkpoint that keeps node B from `cut` on, with an optional earlier handler. */
async function keptNode(t, cut, name, beforeCut = () => {}) {
  const state = { edit: null }, h = createHarness(`kept-${cut}-${name.replaceAll(" ", "-")}`);
  h.api.on("context", event => state.edit ? { messages: state.edit(event.messages) } : undefined);
  h.api.on("session_before_compact", () => ({ compaction: { summary: "Checkpoint", firstKeptEntryId: state.keep, tokensBefore: 10 } }));
  createPiExtension({ compaction: "host" })(h.api);
  t.after(() => h.emit("session_shutdown"));
  await h.emit("session_start", { type: "session_start", reason: "new" });
  await h.recordMessageEnd(user("Task 1"));
  await closedNode(h, "A");
  const task2 = await h.recordMessageEnd(user("Task 2"));
  await closedNode(h, "B", { next: cut === "next" });
  const task3 = await h.recordMessageEnd(user("Task 3"));
  const call = id => h.branch.find(e => e.message?.content?.[0]?.id === id);
  const first = { inside: "B-r", "at-open": "B-o", next: "B-c" }[cut];
  state.keep = first ? call(first).id : task2.id;
  beforeCut({ h, call });
  await compactAt(h, task3.id);
  return { h, state, call };
}

for (const saved of ["now", "before Spine kept the entry"]) {
  test(`a kept node keeps to the call that changed the tree (checkpoint saved ${saved})`, async (t) => {
    const state = { edit: ms => ms }, h = createHarness();
    h.api.on("context", event => ({ messages: state.edit(event.messages) }));
    h.api.on("session_before_compact", () => ({ compaction: { summary: "Checkpoint", firstKeptEntryId: state.keep, tokensBefore: 10 } }));
    createPiExtension({ compaction: "host" })(h.api);
    t.after(() => h.emit("session_shutdown"));
    await h.emit("session_start", { reason: "new" });
    await h.recordMessageEnd(user("Task 1"));
    await closedNode(h, "A");
    state.keep = (await h.recordMessageEnd(user("Task 2"))).id;
    await h.runTurn([{ id: "open", name: "spine_open", input: { goal: "Look" } }]);
    await h.runTurn([
      { id: "bad", name: "spine_close", input: { memory: "WRONG" }, refused: true },
      { id: "switch", name: "spine_next", input: { memory: "CORRECT", goal: "NEXT_GOAL" } },
    ]);
    await h.runTurn([{ id: "end", name: "spine_close", input: { memory: "END" } }]);
    await h.runTurn([], "done");
    const task3 = await h.recordMessageEnd(user("Task 3"));
    await compactAt(h, task3.id);
    const written = h.branch.flatMap(e => e.customType === "spine.compact.v1" ? e.data.replacementMessages.map(m => m.details?.retained?.writtenBy).filter(Boolean) : []);
    assert.ok(written.length > 0);
    // The commit in the session names the call, so a checkpoint needs no more than the entry.
    for (const { entryId, ...rest } of written) assert.deepEqual([typeof entryId, Object.keys(rest)], ["string", ["task"]]);
    if (saved !== "now") for (const e of h.branch) if (e.customType === "spine.compact.v1") for (const m of e.data.replacementMessages) delete m.details?.retained?.writtenBy;
    await h.emit("session_start", { reason: "reload" });
    const repeated = async edit => {
      state.edit = edit;
      const sent = await h.emitContext();
      await endRequest(h);
      assert.equal(h.aborts, 0);
      return text(sent.filter(m => m.customType?.startsWith("spine.")));
    };
    for (const edit of [ms => ms, rewordCall("bad", { memory: "[gone]" })]) {
      const plain = await repeated(edit);
      assert.match(plain, /CORRECT/);
      assert.match(plain, /NEXT_GOAL/);
      assert.doesNotMatch(plain, /WRONG|\[gone\]/);
    }
    // Without the entry nothing says who wrote the text, and it stays as the checkpoint has it.
    const masked = await repeated(rewordCall("switch", { memory: "[gone]", goal: "[goal gone]" }));
    assert.equal(/CORRECT|NEXT_GOAL/.test(masked), saved !== "now");
    assert.equal(/\[gone\]/.test(masked), saved === "now");
  });
}

for (const cut of ["whole", "inside", "at-open", "next"]) {
  test(`what a host checkpoint folded stays folded when a handler returns or edits the messages (${cut})`, async (t) => {
    const base = await keptNode(t, cut, "base");
    const plain = await base.h.emitContext();
    assert.equal(count(plain, "RAW_B"), 0);
    const maskUser = ms => ms.map(m => m.role === "user" && text(m).includes("Task 3") ? { ...m, content: "Task three" } : m);
    for (const [name, edit, same] of [
      ["the same list", ms => ms, true],
      ["copies", ms => ms.map(m => ({ ...m })), true],
      ["a user message masked", maskUser, false],
      ["a user message rebuilt", ms => ms.map(m => m.role === "user" && text(m).includes("Task 3") ? user("Task three", LATER) : m), false],
      ["the closing call rebuilt", rebuildCall("B-c", { memory: "[gone]" }), false],
    ]) {
      await t.test(name, async (t) => {
        const { h, state } = await keptNode(t, cut, name);
        let given;
        state.edit = ms => (given = structuredClone(ms), edit(ms));
        const sent = await h.emitContext();
        assert.equal(count(sent, "RAW_B"), 0);
        assert.equal(h.aborts, 0);
        assert.deepEqual(orphanResults(sent), []);
        const bare = ms => ms.map(m => [m.role, m.content]);
        if (same) assert.deepEqual(bare(sent), bare(plain));
        if (name.startsWith("a user")) assert.equal(count(sent, "Task three"), 1);
        // Pi's list can lack the call: then nothing was rebuilt.
        if (name.startsWith("the closing") && count(given, '"B-c"')) assert.equal(count(sent, "MEM_B"), 0);
      });
    }
  });

  test(`a kept node shows its memory as the closing call has it now (${cut})`, async (t) => {
    for (const saved of [false, true]) {
      await t.test(saved ? "saved by Pi" : "masked by a handler", async (t) => {
        const { h, state, call } = await keptNode(t, cut, `mask-${saved}`);
        const visible = count(buildSessionProjection(h.branch).messages, "MEM_B") > 0;
        const plain = await h.emitContext();
        await endRequest(h);
        const mask = reword("B-c", { memory: "[gone]" });
        if (saved) h.edit(call("B-c"), { content: mask([call("B-c").message])[0].content });
        else state.edit = mask;
        for (const again of [false, true]) {
          if (again) await h.emit("session_start", { reason: "reload" });
          const sent = await h.emitContext();
          assert.equal(h.aborts, 0);
          assert.deepEqual(h.notifications, []);
          assert.equal(count(sent, "RAW_B"), 0);
          assert.equal(count(plain, "MEM_B") > 0, true);
          // A handler can only mask a call that Pi's list still holds.
          if (saved || visible) assert.equal(count(sent, "MEM_B"), 0);
          if (visible) assert.match(text(sent), /\[gone\]/);
          await endRequest(h);
        }
      });
    }
  });
}

for (const cut of ["whole", "inside", "at-open", "next"]) {
  test(`a kept node follows an edit saved after the checkpoint (${cut})`, async (t) => {
    const save = ({ h, call }, memory) => h.edit(call("B-c"), memory === null ? null : { content: reword("B-c", { memory })([call("B-c").message])[0].content });
    for (const [name, memory, want] of [["back to the original", "MEM_B", "MEM_B"], ["to other words", "SECOND", "SECOND"], ["the call removed", null, "BEFORE_CUT"]]) {
      await t.test(name, async (t) => {
        const kept = await keptNode(t, cut, `undo ${name}`, before => save(before, "BEFORE_CUT"));
        const { h, call } = kept;
        assert.match(text(await h.emitContext()), /<spine_memory[^>]*>\\nBEFORE_CUT/);
        await endRequest(h);
        save(kept, memory);
        if (memory === null) h.edit(h.branch.find(e => e.message?.toolCallId === "B-c"), null);
        for (const again of [false, true]) {
          if (again) await h.emit("session_start", { reason: "reload" });
          const sent = await h.emitContext();
          for (const word of ["MEM_B", "BEFORE_CUT", "SECOND"]) assert.equal(count(sent, word) > 0, word === want, word);
          await endRequest(h);
        }
        assert.equal(h.aborts, 0);
      });
    }
  });
}

test("a pair from inside a kept node that a handler rebuilds as a new one is sent as it came", async (t) => {
  const { h, state } = await keptNode(t, "inside", "rebuilt pair");
  state.edit = rebuildCall("B-r", {});
  const sent = await h.emitContext();
  // Without either id it could be a new read, so it is not dropped.
  assert.equal(count(sent, "RAW_B"), 1);
  assert.equal(count(sent, "MEM_B") > 0, true);
  assert.deepEqual(orphanResults(sent), []);
  await endRequest(h);
  state.edit = ms => rebuildCall("B-r", {})(ms).map((m, i) => ({ ...m, spineMessageId: ms[i].spineMessageId }));
  assert.equal(count(await h.emitContext(), "RAW_B"), 0);
});

test("a later context handler can edit folded messages after a value-preserving handler", async (t) => {
  const h = createHarness();
  h.api.on("context", event => ({ messages: structuredClone(event.messages) }));
  createPiExtension({ compaction: "host" })(h.api);
  t.after(() => h.emit("session_shutdown"));
  h.api.on("context", event => ({
    messages: event.messages.map(m => m.role === "user" ? { ...m, content: "redacted" } : m),
  }));
  await h.emit("session_start");
  await h.recordMessageEnd({ role: "custom", customType: "metadata", content: "note", display: false, details: Buffer.from("ok"), timestamp: 1 });
  await populateFoldedConversation(h);
  const sent = JSON.stringify(await h.emitContext());
  assert.match(sent, /redacted/);
  assert.match(sent, /DISTILLED_FACT/);
  assert.doesNotMatch(sent, /RAW_CLOSED_SUBTREE_NOISE|inspect secret widget/);
  assert.equal(h.aborts, 0);
});

test('host-mode context keeps what an upstream handler made of the leading checkpoint', async () => {
  for (const mode of ["replace", "expand", "strip", "strip-empty", "mutate-summary"]) {
    const h = createHarness(`ctx-upstream-fault-${mode}`);
    const replacement = { role: "custom", customType: "codex.opaque", content: "OPAQUE", display: false, timestamp: 1 };
    const expanded = [
      { role: "custom", customType: "codex.part1", content: "PART_1", display: false, timestamp: 1 },
      { role: "custom", customType: "codex.part2", content: "PART_2", display: false, timestamp: 2 },
    ];
    // Register external compactor BEFORE Spine.
    h.api.on("context", (event, ctx) => {
      const hasCmp = ctx.sessionManager.getBranch().some((e) => e.type === "compaction");
      if (!hasCmp || event.messages[0]?.role !== "compactionSummary") return undefined;
      if (mode === "replace") return { messages: [replacement, ...event.messages.slice(1)] };
      if (mode === "expand") return { messages: [...expanded, ...event.messages.slice(1)] };
      if (mode === "strip" || mode === "strip-empty") return { messages: event.messages.slice(1) };
      return { messages: [{ ...event.messages[0], summary: "rewritten-upstream" }, ...event.messages.slice(1)] };
    });
    createPiExtension({ compaction: "host" })(h.api);
    await h.emit("session_start", { type: "session_start", reason: "new" });
    const u1 = await h.recordMessageEnd(user("first"));
    await h.runTurn([], "reply");
    const cmp = h.appendCompaction({
      summary: "",
      firstKeptEntryId: mode === "strip-empty" ? undefined : u1.id,
      tokensBefore: 100,
      details: { encrypted: "enc_blob_secret" },
      fromHook: true,
    });
    await h.emit("session_compact", {
      type: "session_compact",
      compactionEntry: cmp,
      fromExtension: true,
      reason: "manual",
      willRetry: false,
    });
    if (mode !== "strip-empty") {
      await h.recordMessageEnd(user("next"));
    }
    const sent = await h.emitContext();
    assert.equal(h.aborts, 0, mode);
    const lead = { replace: ["OPAQUE"], expand: ["PART_1", "PART_2"], strip: [], "strip-empty": [], "mutate-summary": ["rewritten-upstream"] }[mode];
    const rest = mode === "strip-empty" ? [] : ["first", "reply", "[U2]\nnext"];
    assert.deepEqual(sent.map(m => m.summary ?? m.content[0]?.text ?? m.content), [...lead, ...rest], mode);
    await h.emit("session_shutdown");
  }
});

test('repeated empty-summary compactions anchor epoch 2 on the latest branch entry despite stale event.compactionEntry', async () => {
  const h = createHarness("repeat-empty-summary");
  createPiExtension({ compaction: "host" })(h.api);
  await h.emit("session_start", { type: "session_start", reason: "new" });
  const u1 = await h.recordMessageEnd(user("turn 1"));
  await h.runTurn([], "reply 1");

  const cmp1 = h.appendCompaction({
    summary: "",
    firstKeptEntryId: u1.id,
    tokensBefore: 100,
    details: unaccessedDetailsProxy("cmp1"),
    fromHook: true,
  });
  await h.emit("session_compact", {
    type: "session_compact",
    compactionEntry: cmp1,
    fromExtension: true,
    reason: "manual",
    willRetry: false,
  });
  cmp1.details = Object.freeze({ encrypted: "enc_1" });

  const u2 = await h.recordMessageEnd(user("turn 2"));
  await h.runTurn([], "reply 2");

  const cmp2 = h.appendCompaction({
    summary: "",
    firstKeptEntryId: u2.id,
    tokensBefore: 200,
    details: unaccessedDetailsProxy("cmp2"),
    fromHook: true,
  });
  // Simulate Pi 1.8.0's newEntries.find(e => e.type === "compaction" && e.summary === summary)
  // returning cmp1 instead of cmp2 when both summaries are "".
  await h.emit("session_compact", {
    type: "session_compact",
    compactionEntry: cmp1,
    fromExtension: true,
    reason: "manual",
    willRetry: false,
  });

  assert.equal(h.aborts, 0);
  const compacts = h.entries.filter((e) => e.customType === "spine.compact.v1");
  assert.equal(compacts.length, 2);
  assert.equal(compacts[0].data.barrier.next_epoch, 1);
  assert.equal(compacts[0].data.replacementEntryIds[0], cmp1.id);
  assert.equal(compacts[1].data.barrier.previous_epoch, 1);
  assert.equal(compacts[1].data.barrier.next_epoch, 2);
  assert.equal(compacts[1].data.replacementEntryIds[0], cmp2.id);
  await h.emit("session_shutdown");
});

test('host compaction preserves unarrived spawn cancel gate (both orders) and stays healthy on aborted compaction', async () => {
  // 1. Aborted compaction leaves Spine un-mutated and ready.
  const h = createHarness("abort-safe-host");
  createPiExtension({ compaction: "host" })(h.api);
  await h.emit("session_start", { type: "session_start", reason: "new" });
  const { keptUserEntry } = await populateFoldedConversation(h);
  const controller = new AbortController();
  controller.abort();
  const cancelled = await h.emit("session_before_compact", {
    type: "session_before_compact",
    preparation: {
      firstKeptEntryId: keptUserEntry.id,
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 100,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
    },
    branchEntries: h.branch.slice(),
    reason: "manual",
    willRetry: false,
    signal: controller.signal,
  });
  assert.deepEqual(cancelled, { cancel: true });
  assert.equal(h.aborts, 0);
  assert.equal(h.entries.filter((e) => e.customType === "spine.compact.v1").length, 0);
  await h.recordMessageEnd(user("still alive after cancelled compaction"));
  const ctxAfter = await h.runTurn([], "yes, still alive");
  assert.equal(h.aborts, 0);
  assert.match(JSON.stringify(ctxAfter), /DISTILLED_FACT: widget constant is ALPHA_42/);
  await h.emit("session_shutdown");

  // 2. Unarrived spawn birth cancels compaction even when Codex loads first.
  const sp = createHarness("spawn-gate-host");
  sp.api.exec = () => new Promise(() => {}); // child stays in flight
  sp.api.on("session_before_compact", () => ({
    compaction: { summary: "", firstKeptEntryId: "e1", tokensBefore: 10, details: {} },
  }));
  createPiExtension({ compaction: "host" })(sp.api);
  await sp.emit("session_start", { type: "session_start", reason: "new" });
  const u1 = await sp.recordMessageEnd(user("spawn a worker"));
  await sp.runTurn([{
    id: "c-spawn",
    name: "spine_spawn",
    input: { tasks: [{ summary: "bg-a", prompt: "work a" }, { summary: "bg-b", prompt: "work b" }] },
  }]);
  const res = await sp.emit("session_before_compact", {
    type: "session_before_compact",
    preparation: {
      firstKeptEntryId: u1.id,
      messagesToSummarize: [],
      turnPrefixMessages: [],
      isSplitTurn: false,
      tokensBefore: 10,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
    },
    branchEntries: sp.branch.slice(),
    reason: "manual",
    willRetry: false,
    signal: new AbortController().signal,
  });
  assert.deepEqual(res, { cancel: true });
  assert.match(sp.notifications.at(-1)[0], /compaction waits for spawned children/);
  await sp.emit("session_shutdown");
});

test('default "spine" mode faults loudly in session_compact if another handler overwrote Spine compaction', async () => {
  for (const [label, override] of [
    ["different summary", { summary: "overwritten by second handler" }],
    ["opaque details added", { details: { encrypted: "codex-blob" } }],
    ["different firstKeptEntryId", { firstKeptEntryId: "e1" }],
    ["fromExtension false", { fromExtension: false, fromHook: false }],
  ]) {
    const h = createHarness(`overwrite-${label.replace(/\s+/g, "-")}`);
    createPiExtension()(h.api);
    await h.emit("session_start", { type: "session_start", reason: "new" });
    const u1 = await h.recordMessageEnd(user("work"));
    await h.runTurn([], "finished answer");

    const res = await h.emit("session_before_compact", {
      type: "session_before_compact",
      preparation: {
        firstKeptEntryId: u1.id,
        messagesToSummarize: [],
        turnPrefixMessages: [],
        isSplitTurn: false,
        tokensBefore: 50,
        fileOps: { read: new Set(), written: new Set(), edited: new Set() },
        settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
      },
      branchEntries: h.branch.slice(),
      reason: "manual",
      willRetry: false,
      signal: new AbortController().signal,
    });
    assert.equal(res?.compaction?.summary, "spine-owned summary", JSON.stringify({ res, notifications: h.notifications, faults: h.entries.filter(e => e.customType === "spine.fault.v1") }));

    const cmpEntry = h.appendCompaction({
      summary: override.summary ?? res.compaction.summary,
      firstKeptEntryId: override.firstKeptEntryId ?? res.compaction.firstKeptEntryId,
      tokensBefore: res.compaction.tokensBefore,
      details: override.details,
      fromHook: override.fromHook ?? true,
    });
    await h.emit("session_compact", {
      type: "session_compact",
      compactionEntry: cmpEntry,
      fromExtension: override.fromExtension ?? true,
      reason: "manual",
      willRetry: false,
    });

    assert.equal(h.aborts, 1, `${label}: expected fault abort`);
    const faults = h.entries.filter((e) => e.customType === "spine.fault.v1");
    assert.equal(faults.length, 1, `${label}: expected spine.fault.v1`);
    assert.equal(faults[0].data.hook, "session_compact");
    assert.match(faults[0].data.errors[0].message, /compaction: "host"/);
    await h.emit("session_shutdown");
  }
});

test('host-mode live session_compact tolerates a sibling custom_message written before Spine and reopens identically', async () => {
  const h = createHarness("host-live-sibling-msg");
  // Earlier extension appends a custom_message during session_compact before Spine runs.
  h.api.on("session_compact", async () => {
    h.branch.push({
      type: "custom_message",
      id: "sibling-notice-1",
      parentId: h.branch.at(-1)?.id ?? null,
      timestamp: new Date().toISOString(),
      customType: "upstream.notice",
      content: "Compaction finished notice",
      display: true,
    });
  });
  const opaqueMsg = { role: "custom", customType: "codex-opaque", content: "OPAQUE_CKPT", display: false, timestamp: 10 };
  const attachCodexContext = (api) => {
    api.on("context", (event) => (
      event.messages[0]?.role === "compactionSummary"
        ? { messages: [opaqueMsg, ...event.messages.slice(1)] }
        : undefined
    ));
  };
  createPiExtension({ compaction: "host" })(h.api);
  attachCodexContext(h.api);
  await h.emit("session_start", { type: "session_start", reason: "new" });
  const { keptUserEntry } = await populateFoldedConversation(h);

  const cmpEntry = h.appendCompaction({
    summary: "",
    firstKeptEntryId: keptUserEntry.id,
    tokensBefore: 1600,
    details: { opaque: "sibling-blob" },
    fromHook: true,
  });
  await h.emit("session_compact", {
    type: "session_compact",
    compactionEntry: cmpEntry,
    fromExtension: true,
    reason: "manual",
    willRetry: false,
  });
  assert.equal(h.aborts, 0);

  // Continue live session with a post-compaction user turn.
  const followUp = user("FOLLOWUP_AFTER_SIBLING_NOTICE");
  await h.recordMessageEnd(followUp);
  const ctxMessages = await h.emitContext();
  assert.equal(h.aborts, 0);
  const ctxText = JSON.stringify(ctxMessages);
  assert.match(ctxText, /OPAQUE_CKPT/);
  assert.match(ctxText, /Compaction finished notice/);
  assert.match(ctxText, /FOLLOWUP_AFTER_SIBLING_NOTICE/);

  // Reopen the exact persisted branch in a brand-new host-mode extension instance.
  const reopened = createHarness("host-live-sibling-msg");
  reopened.branch.push(...structuredClone(h.branch));
  createPiExtension({ compaction: "host" })(reopened.api);
  attachCodexContext(reopened.api);
  await reopened.emit("session_start", { type: "session_start", reason: "startup" });
  assert.equal(reopened.aborts, 0);
  const reopenedMessages = await reopened.emitContext();
  assert.equal(reopened.aborts, 0);
  const reopenedText = JSON.stringify(reopenedMessages);
  assert.match(reopenedText, /OPAQUE_CKPT/);
  assert.match(reopenedText, /Compaction finished notice/);
  assert.match(reopenedText, /FOLLOWUP_AFTER_SIBLING_NOTICE/);
  await h.emit("session_shutdown");
  await reopened.emit("session_shutdown");
});

test('host-mode crash-window replacement projection matches Pi buildSessionProjection', () => {
  const branch = [
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-12-09T00:00:01.000Z",
      message: user("dropped before cut"),
    },
    {
      type: "message",
      id: "u2",
      parentId: "u1",
      timestamp: "2026-12-09T00:00:02.000Z",
      message: user("kept original"),
    },
    {
      type: "message",
      id: "a2",
      parentId: "u2",
      timestamp: "2026-12-09T00:00:03.000Z",
      message: assistant([{ type: "text", text: "kept assistant to delete" }]),
    },
    {
      type: "context_edit",
      id: "ce1",
      parentId: "a2",
      timestamp: "2026-12-09T00:00:04.000Z",
      targetId: "u2",
      replacement: { content: "kept edited" },
    },
    {
      type: "context_edit",
      id: "ce2",
      parentId: "ce1",
      timestamp: "2026-12-09T00:00:05.000Z",
      targetId: "a2",
      replacement: null,
    },
    {
      type: "compaction",
      id: "cmp-parity",
      parentId: "ce2",
      timestamp: "2026-12-09T00:00:06.000Z",
      summary: "",
      firstKeptEntryId: "u2",
      tokensBefore: 1200,
      fromHook: true,
    },
  ];

  const liveProjection = buildSessionProjection(branch);
  const liveVisible = liveProjection.entries.flatMap((entry) =>
    entry.messages
      .filter((msg) => msg.role !== "host_system")
      .map((msg) => ({ entryId: entry.sourceEntry.id, role: msg.role, content: msg.content, summary: msg.summary })),
  );
  const crashPlan = buildPiReplayPlan({
    currentSessionId: "parity-session",
    compactionMode: "host",
    branch,
    messagesForEntry: (entry) => sessionEntryToContextMessages(entry),
    projectSession: (entries) => buildSessionProjection(entries),
  });
  const crashVisible = crashPlan.sources.map((src) => ({
    entryId: src.entryId,
    role: src.message.role,
    content: src.message.content,
    summary: src.message.summary,
  }));

  assert.deepEqual(crashVisible, liveVisible);
});

test("a native checkpoint supersedes an oversized Pi history without renumbering later turns", async (t) => {
  const h = createHarness();
  await h.recordMessageEnd(user("first"));
  for (let i = 0; i < 2100; i++) {
    const id = "read-" + i;
    await h.recordMessageEnd(assistant([{ type: "toolCall", id, name: "read", arguments: {} }], "toolUse"));
    await h.recordMessageEnd(toolResult(id, "read", "old result"));
  }
  const kept = await h.recordMessageEnd(user("kept"));
  h.appendCompaction({ summary: "checkpoint", firstKeptEntryId: kept.id, tokensBefore: 90000 });

  createPiExtension({ compaction: "host" })(h.api);
  t.after(() => h.emit("session_shutdown"));
  await h.emit("session_start");
  assert.equal(h.aborts, 0);
  await h.recordMessageEnd(user("next"));
  const sent = await h.runTurn([], "done");
  assert.deepEqual(sent.map(m => m.summary ?? m.content), ["checkpoint", "kept", "[U3]\nnext"]);
  assert.equal(h.aborts, 0);

  const resumed = createHarness();
  resumed.branch.push(...h.branch);
  createPiExtension({ compaction: "host" })(resumed.api);
  t.after(() => resumed.emit("session_shutdown"));
  await resumed.emit("session_start");
  assert.equal(resumed.aborts, 0);
  const restored = await resumed.emitContext();
  assert.deepEqual(restored.slice(0, sent.length), sent);
  assert.equal(restored.at(-1).content[0].text, "done");
  assert.equal(resumed.aborts, 0);
});

test('adopted native-compaction branch replays via Pi buildSessionProjection in host mode and faults with hint in default spine mode', async () => {
  const nativeBranch = [
    {
      type: "message",
      id: "u1",
      parentId: null,
      timestamp: "2026-12-09T00:00:01.000Z",
      message: user("pre-compaction turn"),
    },
    {
      type: "message",
      id: "u2",
      parentId: "u1",
      timestamp: "2026-12-09T00:00:02.000Z",
      message: user("kept original"),
    },
    {
      type: "context_edit",
      id: "ce1",
      parentId: "u2",
      timestamp: "2026-12-09T00:00:03.000Z",
      targetId: "u2",
      replacement: { content: "kept edited via context_edit" },
    },
    {
      type: "compaction",
      id: "cmp-native",
      parentId: "ce1",
      timestamp: "2026-12-09T00:00:04.000Z",
      summary: "Native Pi summary",
      firstKeptEntryId: "u2",
      tokensBefore: 1500,
      fromHook: false,
    },
  ];

  // Reopening in host mode adopts the native compaction via Pi buildSessionProjection.
  const hostHarness = createHarness("adopt-native-host");
  hostHarness.branch.push(...structuredClone(nativeBranch));
  createPiExtension({ compaction: "host" })(hostHarness.api);
  await hostHarness.emit("session_start", { type: "session_start", reason: "startup" });
  assert.equal(hostHarness.aborts, 0);
  await hostHarness.recordMessageEnd(user("follow-up after adopted compaction"));
  const sent = await hostHarness.runTurn([], "ok");
  assert.equal(hostHarness.aborts, 0);
  assert.equal(sent[0].role, "compactionSummary");
  assert.equal(sent[0].summary, "Native Pi summary");
  assert.match(JSON.stringify(sent), /kept edited via context_edit/);
  assert.equal(JSON.stringify(sent).includes("pre-compaction turn"), false);
  await hostHarness.emit("session_shutdown");

  // Reopening the same host-compacted branch in default "spine" mode faults loudly with hint.
  const spineHarness = createHarness("reject-native-in-spine");
  spineHarness.branch.push(...structuredClone(nativeBranch));
  createPiExtension()(spineHarness.api);
  await spineHarness.emit("session_start", { type: "session_start", reason: "startup" });
  assert.equal(spineHarness.aborts, 1);
  const faults = spineHarness.entries.filter((e) => e.customType === "spine.fault.v1");
  assert.equal(faults.length, 1);
  assert.match(faults[0].data.errors[0].message, /violates Spine compaction ownership.*compaction: "host"/);
  await spineHarness.emit("session_shutdown");
});

test('host-mode duplicate session_compact without a new compaction entry faults and does not write a second barrier', async () => {
  const h = createHarness("host-duplicate-session-compact");
  createPiExtension({ compaction: "host" })(h.api);
  await h.emit("session_start", { type: "session_start", reason: "new" });
  const { keptUserEntry } = await populateFoldedConversation(h);

  const cmpEntry = h.appendCompaction({
    summary: "",
    firstKeptEntryId: keptUserEntry.id,
    tokensBefore: 1200,
    details: { opaque: "first" },
    fromHook: true,
  });
  await h.emit("session_compact", {
    type: "session_compact",
    compactionEntry: cmpEntry,
    fromExtension: true,
    reason: "manual",
    willRetry: false,
  });
  assert.equal(h.aborts, 0);
  assert.equal(h.entries.filter((e) => e.customType === "spine.compact.v1").length, 1);

  // Duplicate session_compact with the same already-anchored entry and no new compaction appended.
  await h.emit("session_compact", {
    type: "session_compact",
    compactionEntry: cmpEntry,
    fromExtension: true,
    reason: "manual",
    willRetry: false,
  });
  assert.equal(h.aborts, 1);
  assert.equal(h.entries.filter((e) => e.customType === "spine.compact.v1").length, 1);
  const faults = h.entries.filter((e) => e.customType === "spine.fault.v1");
  assert.equal(faults.length, 1);
  assert.equal(faults[0].data.hook, "session_compact");
  assert.equal(faults[0].data.stage, "commit_host_compaction");
  assert.match(faults[0].data.errors[0].message, /unanchored persisted compaction entry/);
  await h.emit("session_shutdown");
});


const CANONICAL_EXTENSION_PATH = join(dirname(fileURLToPath(import.meta.url)), "../dist/pi/extension.js");

async function runSpawnAndCaptureExec({
  sessionId,
  extensionOptions,
  toolSourceInfo,
  flags = {},
  processArgvOverride,
}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-spine-wrapper-spawn-"));
  const h = createHarness(sessionId);
  h.ctx.sessionManager.getSessionFile = () => join(dir, "parent.jsonl");
  h.api.getFlag = (name) => flags[name] ?? false;
  h.api.getAllTools = () => [...h.tools.keys()].map((name) => ({
    name,
    description: "",
    parameters: {},
    exposure: "direct",
    sourceInfo: toolSourceInfo,
  }));
  const sent = [];
  h.api.sendMessage = (message, options) => sent.push([message, options]);
  const execCalls = [];
  h.api.exec = async (command, args) => {
    execCalls.push({ command, args });
    return { stdout: "", stderr: "", code: 0, killed: false };
  };

  const savedArgv = process.argv;
  if (processArgvOverride !== undefined) {
    process.argv = processArgvOverride;
  }
  try {
    createPiExtension(extensionOptions)(h.api);
    await h.emit("session_start", { type: "session_start", reason: "new" });
    await h.recordMessageEnd(user("start work", 1));
    await h.emitContext();
    const openCall = assistant([{ type: "toolCall", id: "o1", name: "spine_open", arguments: { goal: "branch" } }], "toolUse", 2);
    await h.recordMessageEnd(openCall);
    await h.emit("tool_call", { type: "tool_call", toolCallId: "o1", toolName: "spine_open", input: { goal: "branch" } });
    const openRes = await h.tools.get("spine_open").execute("o1", { goal: "branch" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { type: "tool_result", toolCallId: "o1", toolName: "spine_open", input: { goal: "branch" }, ...openRes, isError: false });
    await h.recordMessageEnd(toolResult("o1", "spine_open", openRes.content[0].text, 3));
    await h.emit("turn_end", { type: "turn_end", turnIndex: 0, message: openCall, toolResults: [] });

    const spawnInput = {
      tasks: [
        { summary: "alpha", prompt: "Shared blackboard: /tmp/bb\ndo alpha" },
        { summary: "beta", prompt: "Shared blackboard: /tmp/bb\ndo beta" },
      ],
    };
    const spawnCall = assistant([{ type: "toolCall", id: "s1", name: "spine_spawn", arguments: spawnInput }], "toolUse", 4);
    await h.emitContext();
    await h.recordMessageEnd(spawnCall);
    await h.emit("tool_call", { type: "tool_call", toolCallId: "s1", toolName: "spine_spawn", input: spawnInput });
    const spawnRes = await h.tools.get("spine_spawn").execute("s1", spawnInput, undefined, undefined, h.ctx);
    await h.emit("tool_result", { type: "tool_result", toolCallId: "s1", toolName: "spine_spawn", input: spawnInput, ...spawnRes, isError: false });
    await h.recordMessageEnd(toolResult("s1", "spine_spawn", spawnRes.content[0].text, 5));
    await h.emit("turn_end", { type: "turn_end", turnIndex: 1, message: spawnCall, toolResults: [] });

    const deadline = Date.now() + 3000;
    while (sent.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await h.emit("session_shutdown");
    return { execCalls, sent };
  } finally {
    process.argv = savedArgv;
  }
}

function extensionFlagValues(args) {
  const vals = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--extension" || args[i] === "-e") vals.push(args[++i]);
  }
  return vals;
}

test('wrapper loaded via CLI -e does not duplicate extension or inject canonical dist/pi/extension.js on spine_spawn', async () => {
  const wrapperPath = "/opt/custom/ext-host.mjs";
  const { execCalls } = await runSpawnAndCaptureExec({
    sessionId: "wrapper-cli-host",
    extensionOptions: { compaction: "host" },
    toolSourceInfo: { path: wrapperPath, source: "cli", scope: "temporary", origin: "top-level" },
    processArgvOverride: [process.execPath, "/opt/pi/cli.js", "--no-extensions", "-e", wrapperPath, "--mode", "json"],
  });
  assert.equal(execCalls.length, 2);
  for (const { args } of execCalls) {
    assert.deepEqual(extensionFlagValues(args), [wrapperPath]);
    assert.equal(args.includes(CANONICAL_EXTENSION_PATH), false);
    assert.equal(args.includes("--spine-child-compaction=host"), false);
  }
});

test('auto-discovered wrapper (no -e in parent argv) propagates wrapper path instead of canonical extension.js', async () => {
  const wrapperPath = "/Users/test/.pi/agent/extensions/my-host-wrapper.mjs";
  const { execCalls } = await runSpawnAndCaptureExec({
    sessionId: "wrapper-autodiscover-host",
    extensionOptions: { compaction: "host" },
    toolSourceInfo: { path: wrapperPath, source: "local", scope: "user", origin: "top-level" },
    processArgvOverride: [process.execPath, "/opt/pi/cli.js", "--mode", "json"],
  });
  assert.equal(execCalls.length, 2);
  for (const { args } of execCalls) {
    assert.deepEqual(extensionFlagValues(args), [wrapperPath]);
    assert.equal(args.includes(CANONICAL_EXTENSION_PATH), false);
    assert.equal(args.includes("--spine-child-compaction=host"), false);
  }
});

test('inline SDK factory with compaction: "host" falls back to canonical extension.js and passes --spine-child-compaction=host', async () => {
  const { execCalls } = await runSpawnAndCaptureExec({
    sessionId: "inline-sdk-host",
    extensionOptions: { compaction: "host" },
    toolSourceInfo: { path: "<inline:1>", source: "inline", scope: "temporary", origin: "top-level" },
    processArgvOverride: [process.execPath, "/opt/pi/cli.js"],
  });
  assert.equal(execCalls.length, 2);
  for (const { args } of execCalls) {
    assert.deepEqual(extensionFlagValues(args), [CANONICAL_EXTENSION_PATH]);
    assert.ok(args.includes("--spine-child-compaction=host"));
  }
});

test('canonical child inherits host compaction via --spine-child-compaction=host and propagates it to grandchildren', async () => {
  // 1. Canonical extension without explicit options.compaction activates host mode when child flag is set.
  const h = createHarness("inherited-host-child");
  h.api.getFlag = (name) => {
    if (name === "spine-child") return true;
    if (name === "spine-child-compaction") return "host";
    return false;
  };
  const claims = [];
  h.api.events.on("pi:compaction-owner:v1", (q) => {
    q.owner ??= "other-compaction-plugin";
    claims.push(q.owner);
  });
  createPiExtension()(h.api);
  await h.emit("session_start", { type: "session_start", reason: "new" });
  assert.equal(claims.length, 0, "inherited host child must not claim or conflict on pi:compaction-owner:v1");
  const { keptUserEntry } = await populateFoldedConversation(h);
  const preparation = {
    firstKeptEntryId: keptUserEntry.id,
    messagesToSummarize: [{ role: "user", content: "RAW_UNFOLDED", timestamp: 0 }],
    turnPrefixMessages: [],
    isSplitTurn: false,
    tokensBefore: 1200,
    fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
  };
  const beforeResult = await h.emit("session_before_compact", {
    type: "session_before_compact",
    preparation,
    branchEntries: h.branch.slice(),
    reason: "manual",
    willRetry: false,
    signal: new AbortController().signal,
  });
  assert.equal(beforeResult, undefined, "inherited host child delegates compaction to host");
  const projectedJson = JSON.stringify(preparation.messagesToSummarize);
  assert.match(projectedJson, /DISTILLED_FACT: widget constant is ALPHA_42/);
  assert.equal(projectedJson.includes("RAW_CLOSED_SUBTREE_NOISE_9999"), false);
  await h.emit("session_shutdown");

  // 2. Top-level session (--spine-child=false) ignores --spine-child-compaction=host.
  const hTop = createHarness("toplevel-ignores-child-compaction");
  hTop.api.getFlag = (name) => (name === "spine-child-compaction" ? "host" : false);
  createPiExtension()(hTop.api);
  await hTop.emit("session_start", { type: "session_start", reason: "new" });
  const topOwner = {};
  hTop.api.events.emit("pi:compaction-owner:v1", topOwner);
  assert.equal(topOwner.owner, "@spinejit/pi-spinejit", "top-level session must ignore --spine-child-compaction");
  await hTop.emit("session_shutdown");

  // 3. Explicit options.compaction="spine" is not overridden by --spine-child-compaction=host.
  const hExplicit = createHarness("explicit-spine-wins");
  hExplicit.api.getFlag = (name) => {
    if (name === "spine-child") return true;
    if (name === "spine-child-compaction") return "host";
    return false;
  };
  createPiExtension({ compaction: "spine" })(hExplicit.api);
  await hExplicit.emit("session_start", { type: "session_start", reason: "new" });
  const explicitOwner = {};
  hExplicit.api.events.emit("pi:compaction-owner:v1", explicitOwner);
  assert.equal(explicitOwner.owner, "@spinejit/pi-spinejit", "explicit compaction: spine must win over child flag");
  await hExplicit.emit("session_shutdown");

  // 4. Inherited host child spawning a grandchild keeps --spine-child-compaction=host without duplicating --extension.
  const { execCalls } = await runSpawnAndCaptureExec({
    sessionId: "grandchild-propagates-host",
    extensionOptions: {},
    flags: { "spine-child": true, "spine-child-compaction": "host" },
    toolSourceInfo: { path: CANONICAL_EXTENSION_PATH, source: "cli", scope: "temporary", origin: "top-level" },
    processArgvOverride: [process.execPath, "/opt/pi/cli.js", "--no-extensions", "--extension", CANONICAL_EXTENSION_PATH],
  });
  assert.equal(execCalls.length, 2);
  for (const { args } of execCalls) {
    assert.deepEqual(extensionFlagValues(args), [CANONICAL_EXTENSION_PATH]);
    assert.ok(args.includes("--spine-child-compaction=host"));
  }

  // 5. --spine-child-compaction only accepts "host"; dead "spine" value is rejected.
  const hDeadFlag = createHarness("reject-dead-child-compaction-spine");
  hDeadFlag.api.getFlag = (name) => {
    if (name === "spine-child") return true;
    if (name === "spine-child-compaction") return "spine";
    return false;
  };
  createPiExtension()(hDeadFlag.api);
  await assert.rejects(
    () => hDeadFlag.emit("session_start", { type: "session_start", reason: "new" }),
    /Unsupported Pi Spine compaction mode: spine/,
  );
});

test('custom childInvocation allows extensionPaths: [] and rejects empty-string elements', async () => {
  const { execCalls } = await runSpawnAndCaptureExec({
    sessionId: "custom-empty-ext-paths",
    extensionOptions: {
      compaction: "host",
      childInvocation: () => ({
        command: "pi",
        args: ["--no-extensions", "--extension", "/custom/bridge.mjs"],
        extensionPaths: [],
      }),
    },
    toolSourceInfo: { path: "<inline:1>", source: "inline", scope: "temporary", origin: "top-level" },
  });
  assert.equal(execCalls.length, 2);
  for (const { args } of execCalls) {
    assert.deepEqual(extensionFlagValues(args), ["/custom/bridge.mjs"]);
    assert.equal(args.includes(CANONICAL_EXTENSION_PATH), false);
    assert.equal(args.includes("--spine-child-compaction=host"), false);
  }

  const { sent } = await runSpawnAndCaptureExec({
    sessionId: "custom-invalid-ext-path",
    extensionOptions: {
      childInvocation: () => ({
        command: "pi",
        args: [],
        extensionPaths: [""],
      }),
    },
    toolSourceInfo: { path: "<inline:1>", source: "inline", scope: "temporary", origin: "top-level" },
  });
  assert.equal(sent.length, 2);
  assert.equal(sent[0][0].details.arrival.outcome, "errored");
  assert.match(sent[0][0].details.arrival.diagnostic, /non-empty strings/);
});

/** Opens a node, reads, closes it and replies; `next` closes with spine_next, so its call stays in the new node. */
async function closedNode(h, name, { next = false } = {}) {
  await h.runTurn([{ id: `${name}-o`, name: "spine_open", input: { goal: name } }]);
  await h.runTurn([{ id: `${name}-r`, name: "read", input: { path: name }, result: `RAW_${name}` }]);
  await h.runTurn([next
    ? { id: `${name}-c`, name: "spine_next", input: { goal: `after ${name}`, memory: `MEM_${name}` } }
    : { id: `${name}-c`, name: "spine_close", input: { memory: `MEM_${name}` } }]);
  await h.runTurn([], `REPLY_${name}`);
}

/** Runs the compaction hooks as Pi does. */
async function compactAt(h, firstKeptEntryId, { isSplitTurn = false, signal = new AbortController().signal } = {}) {
  const event = {
    type: "session_before_compact",
    preparation: {
      firstKeptEntryId, messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn, tokensBefore: 7,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
      settings: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 },
    },
    branchEntries: h.branch.slice(), reason: "manual", willRetry: false, signal,
  };
  const result = await h.emit("session_before_compact", event);
  if (result?.compaction !== undefined) {
    const compactionEntry = h.appendCompaction({ ...result.compaction, fromHook: true });
    await h.emit("session_compact", { type: "session_compact", compactionEntry, fromExtension: true });
  }
  return { event, result };
}

const startWith = async (sessionId, compaction) => {
  const h = createHarness(sessionId);
  createPiExtension({ compaction })(h.api);
  await h.emit("session_start", { type: "session_start", reason: "new" });
  return h;
};
const messageIds = (h) => h.branch.filter((e) => e.type === "message").map((e) => e.id);
const origin = (item) => [item.part, item.entryId ?? [item.message.details.kind, item.message.details.nodeId, item.coveredEntryIds]];

test("a delayed failure notification cannot cancel a newer Spine compaction", async (t) => {
  const h = await startWith("late-failure", "spine");
  t.after(() => h.emit("session_shutdown"));
  const kept = await h.recordMessageEnd(user("keep this"));
  h.api.on("session_before_compact", async () => {
    // Pi can start another manual compaction while an earlier failure handler awaits.
    await h.emit("session_compact_failed", {
      type: "session_compact_failed", reason: "manual", aborted: true, willRetry: false, fromExtension: false,
    });
  });
  await compactAt(h, kept.id);
  assert.equal(h.aborts, 0);
  await h.emit("session_start", { reason: "reload" });
  const messages = await h.emitContext();
  assert.deepEqual(messages.map(m => m.summary ?? m.content), ["spine-owned summary", "keep this"]);
  assert.equal(h.aborts, 0);
});

test("without a Pi acknowledgement the next request cannot use the compacted context", async (t) => {
  const h = await startWith("no-ack", "spine");
  t.after(() => h.emit("session_shutdown"));
  const kept = await h.recordMessageEnd(user("keep this"));
  h.api.on("session_before_compact", () => ({ cancel: true }));
  const { result } = await compactAt(h, kept.id);
  assert.equal(result.cancel, true);
  assert.ok(h.entries.some(e => e.customType === "spine.compact.v1"));
  await h.emit("session_compact_failed", {
    type: "session_compact_failed", reason: "manual", aborted: true, willRetry: false, fromExtension: false,
  });
  assert.deepEqual(await h.emitContext(), []);
  assert.equal(h.aborts, 1);
  assert.ok(h.entries.some(e => e.customType === "spine.fault.v1"));
});

test("a compactor sees where every message comes from, and Pi stores what it returns", async () => {
  const views = [];
  const h = await startWith("compactor", (view) => {
    views.push(view);
    const { firstKeptEntryId, tokensBefore } = view.event.preparation;
    return { compaction: { summary: `CHECKPOINT_${views.length}`, firstKeptEntryId, tokensBefore, details: { opaque: views.length } } };
  });
  await h.recordMessageEnd(user("Task 1"));
  await closedNode(h, "A");
  const kept = await h.recordMessageEnd(user("Task 2"));
  const [task, open, opened, read, readResult, close, closed, reply] = messageIds(h);
  await compactAt(h, kept.id);
  assert.deepEqual(views[0].messages.map(origin), [
    ["history", task],
    ["history", ["node", "1.1", [open, opened, read, readResult, close, closed]]],
    ["history", ["memory", "1.1", [close, closed]]],
    ["history", reply],
    ["kept", kept.id],
  ]);

  await closedNode(h, "B");
  const last = await h.recordMessageEnd(user("Task 3"));
  await compactAt(h, last.id);
  const checkpoint = h.branch.find((e) => e.type === "compaction");
  assert.deepEqual(views[1].messages.slice(0, 2).map(origin), [["checkpoint", checkpoint.id], ["history", kept.id]]);
  assert.equal(views[1].messages[0].message.summary, "CHECKPOINT_1");
  assert.equal(JSON.stringify(views[1].messages).includes("RAW_"), false);

  const sent = await h.runTurn([], "done");
  assert.deepEqual(sent.map((m) => m.summary ?? m.content), ["CHECKPOINT_2", "Task 3"]);
  assert.deepEqual(h.branch.findLast((e) => e.type === "compaction").details, { opaque: 2 });
  assert.equal(h.aborts, 0);
  await h.emit("session_shutdown");
});

test("the folded branch gives a compactor that reads entries what Pi's lists hold", async () => {
  for (const next of [false, true]) {
    for (const isSplitTurn of [false, true]) {
      const h = await startWith(`branch-${next}-${isSplitTurn}`, ({ event, branchEntries }) => { event.branchEntries = branchEntries; });
      let seen;
      h.api.on("session_before_compact", (event) => { seen = event.branchEntries; });
      const first = await h.recordMessageEnd(user("Task 1"));
      await closedNode(h, "A", { next });
      const note = await h.recordMessageEnd({ role: "custom", customType: "note", content: "old note", display: true, timestamp: 1 });
      const deleted = await h.recordMessageEnd(user("discarded"));
      h.edit(first, { content: "revised task" });
      h.edit(note, { content: "revised note" });
      h.edit(deleted, null);
      if (next) {
        const call = h.branch.find(e => e.message?.content?.[0]?.id === "A-c");
        h.edit(call, { content: [{ type: "thinking", thinking: "old reasoning" }, ...call.message.content] });
      }
      const user2 = await h.recordMessageEnd(user("Task 2"));
      await h.runTurn([{ id: "z", name: "read", input: { path: "z" }, result: "LATER" }]);
      const cut = isSplitTurn ? h.branch.find((e) => JSON.stringify(e).includes('"id":"z"')).id : user2.id;
      const raw = h.branch.slice();
      const { event } = await compactAt(h, cut, { isSplitTurn });

      const entries = buildSessionProjection(seen).entries;
      const before = entries.slice(0, entries.findIndex((e) => e.sourceEntry.id === cut)).flatMap((e) => e.messages);
      const text = (messages) => messages.filter((m) => m.role !== "system").map((m) => [m.role, m.content]);
      assert.deepEqual(text(before), text([...event.preparation.messagesToSummarize, ...event.preparation.turnPrefixMessages]));
      assert.match(JSON.stringify(before), /<spine_memory node_id=[^]*MEM_A/);
      assert.equal(JSON.stringify(before).includes("RAW_A"), false);
      const direct = JSON.stringify(seen.flatMap(sessionEntryToContextMessages));
      assert.match(direct, /\[U1\][^]*revised task[^]*revised note/);
      assert.doesNotMatch(direct, /discarded|old note|old reasoning/);
      assert.deepEqual(seen.map((e) => e.parentId), [null, ...seen.slice(0, -1).map((e) => e.id)]);
      const kept = (list) => list.slice(list.findIndex((e) => e.id === cut)).map((e) => e.id);
      assert.deepEqual(kept(seen), kept(raw));
      assert.deepEqual(h.branch, raw, "the session itself is unchanged");
      await h.emit("session_shutdown");
    }
  }
});

test("an edit Pi saved for a closing call reaches the node's memory, live, after reload and in compaction", async (t) => {
  for (const mode of ["spine", "host"]) {
    for (const next of [false, true]) {
      for (const dropped of [false, true]) {
        let edit = null;
        let view;
        const h = createHarness(`saved-edit-${mode}-${next}-${dropped}`);
        // The call can also be gone from the request: the memory that stays is still the edited one.
        h.api.on("context", event => dropped && edit
          ? { messages: event.messages.filter(m => m.toolCallId !== "A-c" && m.content?.[0]?.id !== "A-c") } : undefined);
        createPiExtension({ compaction: mode === "host" ? (seen) => { view = seen; } : "spine" })(h.api);
        t.after(() => h.emit("session_shutdown"));
        await h.emit("session_start", { reason: "new" });
        await h.recordMessageEnd(user("Task 1"));
        await closedNode(h, "A", { next });
        await closedNode(h, "B");
        const cut = await h.recordMessageEnd(user("Task 2"));
        const call = h.branch.find(e => e.message?.content?.[0]?.id === "A-c");
        edit = { content: call.message.content.map(p => ({ ...p, arguments: { ...p.arguments, memory: "MASKED" } })) };
        h.edit(call, edit);
        const check = (messages) => {
          assert.doesNotMatch(text(messages), /MEM_A|RAW_/);
          assert.match(text(messages), /<spine_memory node_id=[^>]*>\\nMASKED[^]*MEM_B/);
        };
        check(await h.runTurn([], "live"));
        await h.emit("session_start", { reason: "reload" });
        check(await h.runTurn([], "reloaded"));
        if (mode === "host") {
          await compactAt(h, cut.id);
          check(view.messages);
        }
        assert.equal(h.aborts, 0);
      }
    }
  }
});

test("a node closed in the part Pi keeps, or around the cut, is folded in the branch too", async () => {
  for (const at of ["before", "inside", "next"]) {
    let view;
    const h = await startWith(`kept-${at}`, (seen) => { view = seen; });
    await h.recordMessageEnd(user("Task 1"));
    await closedNode(h, "A");
    const user2 = await h.recordMessageEnd(user("Task 2"));
    await closedNode(h, "B", { next: at === "next" });
    await h.recordMessageEnd(user("Task 3"));
    const raw = h.branch.slice();
    const call = at === "next" ? "B-c" : "B-r";
    const cut = at === "before" ? user2.id : raw.find(e => e.message?.content?.[0]?.id === call).id;
    await compactAt(h, cut, { isSplitTurn: at !== "before" });
    const text = (messages) => messages.filter((m) => m.role !== "system").map((m) => [m.role, m.content]);
    const projected = buildSessionProjection(view.branchEntries).entries;
    const start = projected.findIndex(e => e.sourceEntry.id === cut);
    assert.ok(start >= 0);
    assert.equal(new Set(view.branchEntries.map(e => e.id)).size, view.branchEntries.length);
    assert.deepEqual(text(projected.slice(start).flatMap(e => e.messages)),
      text(view.messages.filter(m => m.part === "kept").map(m => m.message)));
    assert.deepEqual(text(projected.flatMap(e => e.messages)), text(view.messages.map((m) => m.message)));
    assert.equal(JSON.stringify(view.branchEntries).includes("RAW_"), false);
    assert.match(JSON.stringify(view.branchEntries), /MEM_A[^]*Task 2[^]*MEM_B[^]*Task 3/);
    assert.deepEqual(h.branch, raw, "the session itself is unchanged");
    await h.emit("session_shutdown");
  }
});

test("an empty retained window keeps both cuts addressable without exposing deleted messages", async (t) => {
  const views = [];
  const h = await startWith("empty-kept", view => {
    views.push(view);
    return { compaction: { summary: "checkpoint", firstKeptEntryId: view.event.preparation.firstKeptEntryId, tokensBefore: 50 } };
  });
  t.after(() => h.emit("session_shutdown"));
  await h.recordMessageEnd(user("old"));
  const deleted = await h.recordMessageEnd(user("discarded"));
  h.edit(deleted, null);
  await compactAt(h, deleted.id);
  const next = await h.recordMessageEnd(user("recent"));
  await compactAt(h, next.id);
  const entries = views[1].branchEntries;
  const checkpoint = entries.findIndex(e => e.type === "compaction");
  const first = entries.findIndex(e => e.id === entries[checkpoint].firstKeptEntryId);
  assert.ok(first >= 0 && first < checkpoint);
  assert.deepEqual(entries.slice(first, checkpoint).flatMap(sessionEntryToContextMessages), []);
  assert.doesNotMatch(JSON.stringify(entries), /discarded/);
  assert.equal(h.aborts, 0);
});

test("host checkpoints keep folded memory at the committed cut across edits, reload and another compaction", async (t) => {
  for (const cut of ["whole", "inside", "at-open", "next"]) {
    const views = [];
    let keep;
    const h = await startWith("persist-fold-" + cut, view => {
      views.push(view);
      return { compaction: { summary: "Checkpoint " + views.length, firstKeptEntryId: keep, tokensBefore: 10 } };
    });
    t.after(() => h.emit("session_shutdown"));
    await h.recordMessageEnd(user("Task 1"));
    await closedNode(h, "A");
    const user2 = await h.recordMessageEnd(user("Task 2"));
    await closedNode(h, "B", { next: cut === "next" });
    const user3 = await h.recordMessageEnd(user("Task 3"));
    const request = name => h.branch.find(e => e.message?.content?.[0]?.type === "toolCall"
      && e.message.content[0].id === name).id;
    const callAtCut = { inside: "B-r", "at-open": "B-o", next: "B-c" }[cut];
    keep = callAtCut ? request(callAtCut) : user2.id;
    const reply = h.branch.find(e => e.message?.content?.[0]?.text === "REPLY_B");
    h.edit(reply, { content: [{ type: "thinking", thinking: "old reasoning" }, ...reply.message.content] });
    // The custom host keeps more than the preparation proposed.
    await compactAt(h, user3.id);
    const check = messages => {
      const body = messages.map(m => m.content ?? m.summary);
      const text = JSON.stringify(body);
      assert.doesNotMatch(text, /RAW_|MEM_A|Task 1|old reasoning|old signature/);
      assert.match(text, /MEM_B[^]*REPLY_B[^]*Task 3/);
      assert.equal(body.filter(s => typeof s === "string" && s.includes("MEM_B")).length, 1);
    };
    const live = await h.runTurn([], "ok");
    check(live);
    assert.equal(live[0].summary, "Checkpoint 1");
    assert.equal(JSON.stringify(buildSessionProjection(h.branch).messages).includes("RAW_B"), cut !== "next");
    h.edit(user3, { content: "Task 3 edited" });
    h.edit(reply, { content: [{ type: "text", text: "REPLY_B revised", textSignature: "old signature" }] });
    await h.emit("session_start", { reason: "reload" });
    const reopened = await h.runTurn([], "reloaded");
    check(reopened);
    assert.ok(reopened.some(m => m.content === "Task 3 edited"));
    assert.match(JSON.stringify(reopened), /REPLY_B revised/);
    await compactAt(h, keep);
    assert.equal(views.length, 2);
    check(views[1].messages.map(m => m.message));
    check(buildSessionProjection(views[1].branchEntries).messages);
    const again = await h.runTurn([], "done");
    check(again);
    assert.equal(again[0].summary, "Checkpoint 2");
    assert.equal(h.aborts, 0);
  }
});

test("a later Pi edit can restore a retained source but not the inside of a fold", async (t) => {
  let keep;
  const h = await startWith("restore-removed", () => ({
    compaction: { summary: "checkpoint", firstKeptEntryId: keep, tokensBefore: 100 },
  }));
  t.after(() => h.emit("session_shutdown"));
  await h.recordMessageEnd(user("older"));
  const task = await h.recordMessageEnd(user("old task"));
  keep = task.id;
  await closedNode(h, "B", { next: true });
  const call = h.branch.find(e => e.message?.content?.[0]?.id === "B-c");
  const result = h.branch.find(e => e.message?.toolCallId === "B-c");
  const hidden = h.branch.find(e => e.message?.toolName === "read");
  const note = await h.recordMessageEnd({
    role: "custom", customType: "note", display: true, timestamp: 5,
    content: "old note", details: { body: "large hidden attachment" },
  });
  result.message.details = { diff: "deleted patch" };
  const later = await h.recordMessageEnd(user("later"));
  for (const entry of [task, call, result, hidden, note]) h.edit(entry, null);
  await compactAt(h, later.id);
  const saved = h.branch.findLast(e => e.customType === "spine.compact.v1").data.replacementMessages;
  assert.doesNotMatch(JSON.stringify(saved), /large hidden attachment|deleted patch|old note|old task/);
  await h.emit("session_start", { reason: "reload" });
  const omitted = await h.runTurn([], "answer");
  assert.doesNotMatch(JSON.stringify(omitted), /old task|B-c|RAW_B/);

  h.edit(task, { content: "restored task" });
  h.edit(call, { content: [{ type: "thinking", thinking: "old reasoning" }, ...call.message.content] });
  h.edit(result, { content: "restored result" });
  h.edit(hidden, { content: "still hidden" });
  h.edit(note, { content: "revised note" });
  const check = messages => {
    const text = JSON.stringify(messages);
    assert.match(text, /restored task[^]*MEM_B[^]*B-c[^]*restored result[^]*later/);
    assert.doesNotMatch(text, /still hidden|old reasoning|old task/);
    assert.match(text, /revised note/);
    assert.deepEqual(messages.find(m => m.customType === "note").details, note.details);
  };
  check(await h.runTurn([], "restored"));
  await h.emit("session_start", { reason: "reload" });
  check(await h.runTurn([], "after reload"));
  await compactAt(h, later.id);
  check(await h.runTurn([], "after second compaction"));
  assert.equal(h.aborts, 0);
});

test("a compactor that cancels, fails or is aborted leaves the context as it was", async () => {
  const abort = new AbortController();
  for (const [name, compaction, warnings, signal] of [
    ["cancel", () => ({ cancel: true }), []],
    ["fail", async () => { throw new Error("server said no"); }, [["server said no", "error"]]],
    ["abort", async () => { abort.abort(); return { compaction: { summary: "too late", firstKeptEntryId: "x", tokensBefore: 1 } }; }, [], abort.signal],
  ]) {
    const h = await startWith(`leaves-${name}`, compaction);
    await h.recordMessageEnd(user("Task 1"));
    await closedNode(h, "A");
    const kept = await h.recordMessageEnd(user("Task 2"));
    const { result } = await compactAt(h, kept.id, { signal });
    assert.deepEqual(result, { cancel: true }, name);
    assert.deepEqual(h.notifications, warnings);
    const sent = JSON.stringify(await h.runTurn([], "go on"));
    assert.match(sent, /MEM_A/);
    assert.equal(sent.includes("RAW_A"), false);
    assert.equal(h.aborts, 0);
    await h.emit("session_shutdown");
  }
});

test("a child running the canonical module inherits host compaction from a compactor", async () => {
  const { execCalls } = await runSpawnAndCaptureExec({
    sessionId: "inline-sdk-compactor",
    extensionOptions: { compaction: () => {} },
    toolSourceInfo: { path: "<inline:1>", source: "inline", scope: "temporary", origin: "top-level" },
    processArgvOverride: [process.execPath, "/opt/pi/cli.js"],
  });
  assert.equal(execCalls.length, 2);
  for (const { args } of execCalls) assert.ok(args.includes("--spine-child-compaction=host"));
});
