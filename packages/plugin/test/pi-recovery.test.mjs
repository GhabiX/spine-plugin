import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  buildSessionProjection,
  SessionManager,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import { createNodeSpineRuntime } from "@spinejit/spine-sdk/node";

import { archiveRecordId } from "@spinejit/spine-sdk/host";
import { LivePiBranch } from "../dist/pi/branch.js";
import {
  buildPiReplayPlan,
  buildCompactBarrier,
  createPiSpineAdapter,
  installSourceBindings,
  PI_ADAPTER_ID,
  PI_ARCHIVE_ENTRY_TYPE,
  PI_COMPACT_ENTRY_TYPE,
  PiSessionRecoveryError,
  PiSourceBindings,
  recoverPiSession,
  materializePiContext,
} from "../dist/pi/index.js";

const PI_COMPACTION_FIXTURE = JSON.parse(
  await readFile(new URL("../../../fixtures/pi-session-compaction-entry.json", import.meta.url)),
);

const STARTED = {
  type: "sampling_started",
  record: {
    schema: "spine.sampling.started",
    attempt_id: { thread: "origin-session", value: "attempt-0" },
    epoch: 0,
    pre_boundary: { thread: "origin-session", epoch: 0, ordinal: 1 },
    previous_commit_id: null,
  },
};

const COMMIT = {
  type: "sampling_commit",
  record: {
    schema: "spine.sampling.commit",
    attempt_id: { thread: "origin-session", value: "attempt-0" },
    commit_id: { thread: "origin-session", value: "commit-0" },
    epoch: 0,
    previous_pre_boundary: null,
    pre_boundary: { thread: "origin-session", epoch: 0, ordinal: 1 },
    post_boundary: { thread: "origin-session", epoch: 0, ordinal: 2 },
    previous_commit_id: null,
    executions: [],
  },
};

function archive(record, durabilityId = archiveRecordId(record)) {
  return {
    type: "custom",
    customType: PI_ARCHIVE_ENTRY_TYPE,
    data: {
      schema: PI_ADAPTER_ID,
      durabilityId,
      record,
    },
  };
}

function source(thread, messages) {
  return {
    schema: "spine.source.snapshot.v1",
    thread,
    epoch: 0,
    cells: messages.map((message, ordinal) => ({
      source_id: { thread: "origin-session", epoch: 0, ordinal },
      boundary: ordinal,
      item: message.role === "toolResult"
        ? { Native: { source: { Rollout: { ordinal } } } }
        : { Message: { message: { boundary: ordinal, role: "User", content: "" }, user_anchor: null } },
    })),
  };
}

test("Pi replay preserves exact branch order for source and archive records", () => {
  const user = { role: "user", content: "request", timestamp: 1 };
  const assistant = { role: "assistant", content: [], timestamp: 2 };
  const branch = [
    { type: "message", messages: [user] },
    archive(STARTED),
    { type: "model_change", messages: [] },
    { type: "message", messages: [assistant] },
    archive(COMMIT),
  ];

  const plan = buildPiReplayPlan({
    currentSessionId: "fork-session",
    branch,
    messagesForEntry: (entry) => entry.messages ?? [],
  });

  assert.equal(plan.runtimeThread, "origin-session");
  assert.deepEqual(plan.inputs.map(({ type }) => type), [
    "source",
    "archive",
    "source",
    "archive",
  ]);
  assert.deepEqual(plan.sources.map(({ boundary }) => boundary), [0, 1]);
});

test("Pi replay rejects native compaction and malformed archive identity", () => {
  const build = (branch) => buildPiReplayPlan({
    currentSessionId: "session",
    branch,
    messagesForEntry: () => [],
  });

  assert.throws(
    () => build([{ type: "compaction" }]),
    (err) => err instanceof PiSessionRecoveryError && /violates Spine compaction ownership.*compaction: "host"/.test(err.message),
  );
  const invalid = archive(STARTED);
  invalid.data.durabilityId = "different";
  assert.throws(() => build([invalid]), PiSessionRecoveryError);
});

test("Pi replay accepts live archive identity from attempt and commit ids without record_digest", () => {
  const plan = buildPiReplayPlan({
    currentSessionId: "origin-session",
    branch: [archive(STARTED), archive(COMMIT)],
    messagesForEntry: () => [],
  });
  assert.deepEqual(
    plan.inputs.map((item) => [item.type, item.record.type, item.record.record.attempt_id.value]),
    [
      ["archive", "sampling_started", "attempt-0"],
      ["archive", "sampling_commit", "attempt-0"],
    ],
  );
  assert.equal(plan.inputs[1].record.record.commit_id.value, "commit-0");
  assert.equal("record_digest" in STARTED.record, false);
  assert.equal("record_digest" in COMMIT.record, false);
});

test("Pi replay accepts a trailing sampling_started record without a later commit", () => {
  const plan = buildPiReplayPlan({
    currentSessionId: "origin-session",
    branch: [
      { type: "message", messages: [{ role: "user", content: "request", timestamp: 1 }] },
      archive(STARTED),
    ],
    messagesForEntry: (entry) => entry.messages ?? [],
  });
  assert.deepEqual(plan.inputs.map(({ type }) => type), ["source", "archive"]);
  assert.equal(plan.inputs[1].record.type, "sampling_started");
});

test("Pi replay rejects a commit whose durabilityId is the attempt id", () => {
  assert.throws(
    () => buildPiReplayPlan({
      currentSessionId: "session",
      branch: [archive(COMMIT, COMMIT.record.attempt_id.value)],
      messagesForEntry: () => [],
    }),
    PiSessionRecoveryError,
  );
});

test("Pi replay rejects digest-keyed durabilityId", () => {
  const started = {
    type: "sampling_started",
    record: { ...STARTED.record, record_digest: "started-digest" },
  };
  const commit = {
    type: "sampling_commit",
    record: { ...COMMIT.record, record_digest: "commit-digest" },
  };
  assert.throws(
    () => buildPiReplayPlan({
      currentSessionId: "origin-session",
      branch: [
        archive(started, started.record.record_digest),
        archive(commit, commit.record.record_digest),
      ],
      messagesForEntry: () => [],
    }),
    PiSessionRecoveryError,
  );
});

test("Pi replay restores compact replacement bindings and resumes boundaries", () => {
  const oldMessage = { role: "user", content: "old", timestamp: 1 };
  const summary = { role: "compactionSummary", summary: "checkpoint", tokensBefore: 4, timestamp: 2 };
  const kept = { role: "user", content: "kept", timestamp: 3 };
  const next = { role: "user", content: "next", timestamp: 4 };
  const compact = {
    type: "custom",
    customType: PI_COMPACT_ENTRY_TYPE,
    data: {
      schema: PI_ADAPTER_ID,
      barrier: {
        schema: "spine.compact.barrier.v1",
        thread: "origin-session",
        previous_epoch: 0,
        next_epoch: 1,
        boundary: 2,
        replacement_boundaries: [3, 4],
        replacement_digest: "0".repeat(64),
      },
      replacementMessages: [summary, kept],
    },
  };
  const plan = buildPiReplayPlan({
    currentSessionId: "origin-session",
    branch: [
      { type: "message", messages: [oldMessage] },
      compact,
      PI_COMPACTION_FIXTURE,
      { type: "message", messages: [next] },
    ],
    messagesForEntry: (entry) => entry.messages ?? [],
  });
  assert.deepEqual(plan.inputs.map(({ type }) => type), ["source", "compact", "source"]);
  assert.deepEqual(plan.sources.map(({ boundary, message }) => [boundary, message]), [
    [3, summary],
    [4, kept],
    [5, next],
  ]);
});

test("Pi replay keeps compact replacement entry ids and the compaction entry id", () => {
  const summary = { role: "compactionSummary", summary: "checkpoint", tokensBefore: 4, timestamp: 2 };
  const kept = { role: "user", content: "kept", timestamp: 3 };
  const plan = buildPiReplayPlan({
    currentSessionId: "origin-session",
    branch: [
      { type: "message", id: "old", messages: [{ role: "user", content: "old", timestamp: 1 }] },
      {
        type: "custom",
        customType: PI_COMPACT_ENTRY_TYPE,
        data: {
          schema: PI_ADAPTER_ID,
          barrier: {
            schema: "spine.compact.barrier.v1",
            thread: "origin-session",
            previous_epoch: 0,
            next_epoch: 1,
            boundary: 1,
            replacement_boundaries: [2, 3],
            replacement_digest: "0".repeat(64),
          },
          replacementMessages: [summary, kept],
          replacementEntryIds: [null, "keep"],
        },
      },
      { type: "compaction", id: "compact-1", fromHook: true },
    ],
    messagesForEntry: (entry) => entry.messages ?? [],
  });
  assert.deepEqual(plan.sources.map((source) => source.entryId), ["compact-1", "keep"]);
});

test("Pi replay rejects compact entry ids that do not match the replacement", () => {
  assert.throws(
    () => buildPiReplayPlan({
      currentSessionId: "origin-session",
      branch: [{
        type: "custom",
        customType: PI_COMPACT_ENTRY_TYPE,
        data: {
          schema: PI_ADAPTER_ID,
          barrier: {
            schema: "spine.compact.barrier.v1",
            thread: "origin-session",
            previous_epoch: 0,
            next_epoch: 1,
            boundary: 1,
            replacement_boundaries: [2],
            replacement_digest: "0".repeat(64),
          },
          replacementMessages: [{ role: "user", content: "kept", timestamp: 1 }],
          replacementEntryIds: [null, "extra"],
        },
      }],
      messagesForEntry: () => [],
    }),
    /do not match replacement messages/,
  );
});

test("Pi recovery replays a durable compact barrier before publishing replacement messages", async () => {
  const origin = createNodeSpineRuntime({ thread: "origin-session", features: ["jit", "spawn"] });
  await origin.client.execute({
    type: "observe_sources",
    characters: [{ type: "message", boundary: 0, role: "user", content: "old" }],
  });
  const barrier = buildCompactBarrier(
    (await origin.client.execute({ type: "source_snapshot" })).source,
    2,
  );
  origin.dispose();
  const summary = { role: "compactionSummary", summary: "checkpoint", tokensBefore: 4, timestamp: 2 };
  const kept = { role: "user", content: "kept", timestamp: 3 };
  const branch = [
    { type: "message", messages: [{ role: "user", content: "old", timestamp: 1 }] },
    {
      type: "custom",
      customType: PI_COMPACT_ENTRY_TYPE,
      data: { schema: PI_ADAPTER_ID, barrier, replacementMessages: [summary, kept] },
    },
    { type: "compaction", fromHook: true },
  ];
  const plan = buildPiReplayPlan({
    currentSessionId: "origin-session",
    branch,
    messagesForEntry: (entry) => entry.messages ?? [],
  });
  const installed = [];
  const runtimes = [];
  const recovered = await recoverPiSession({
    plan,
    runtimeFactory(thread) {
      const runtime = createNodeSpineRuntime({ thread, features: ["jit", "spawn"] });
      runtimes.push(runtime);
      return runtime.client;
    },
    async adapterFactory(runtime, bindings) {
      return createPiSpineAdapter({
        enabled: true,
        runtime,
        host: {
          async claimOwnership() {},
          async appendCustomEntry() {},
          async materializeContext(context) {
            return materializePiContext(context, bindings);
          },
          async replaceContext(context) {
            installed.push(context.messages);
          },
        },
      });
    },
  });
  assert.equal(recovered.source.epoch, 1);
  assert.deepEqual(installed.at(-1), [summary, kept]);
  for (const runtime of runtimes) runtime.dispose();
});

test("Pi replay rejects an unacknowledged or non-hook compact entry", () => {
  const compact = {
    type: "custom",
    customType: PI_COMPACT_ENTRY_TYPE,
    data: {
      schema: PI_ADAPTER_ID,
      barrier: {
        schema: "spine.compact.barrier.v1",
        thread: "session",
        previous_epoch: 0,
        next_epoch: 1,
        boundary: 1,
        replacement_boundaries: [2],
        replacement_digest: "0".repeat(64),
      },
      replacementMessages: [{ role: "compactionSummary", summary: "checkpoint", tokensBefore: 1, timestamp: 1 }],
    },
  };
  const build = (branch) => buildPiReplayPlan({
    currentSessionId: "session",
    branch,
    messagesForEntry: () => [],
  });
  assert.throws(() => build([compact]), /missing its native compaction acknowledgement/);
  assert.throws(() => build([compact, { type: "compaction", fromHook: false }]), /not owned by the Spine hook/);
});

test("Pi session recovery installs exact bindings before publication then continues a fork", async () => {
  const messages = [
    { role: "user", content: "request", timestamp: 1 },
    { role: "assistant", content: [], timestamp: 2 },
  ];
  const plan = buildPiReplayPlan({
    currentSessionId: "fork-session",
    branch: [
      { type: "message", messages: [messages[0]] },
      archive(STARTED),
      { type: "message", messages: [messages[1]] },
      archive(COMMIT),
    ],
    messagesForEntry: (entry) => entry.messages ?? [],
  });
  const log = [];
  const originalSource = source("origin-session", messages);
  const continuedSource = source("fork-session", messages);

  const recovered = await recoverPiSession({
    plan,
    runtimeFactory(thread) {
      log.push(`runtime:${thread}`);
      return { execute() { throw new Error("unused"); } };
    },
    async adapterFactory(_runtime, bindings) {
      return {
        async replayWithSources(_inputs, install) {
          log.push("replay");
          await install(originalSource);
          assert.deepEqual(bindings.resolve(originalSource.cells[0].source_id), messages[0]);
          log.push("publish-replay");
          return { context: {}, source: originalSource };
        },
        async continueNamespace(thread) {
          log.push(`continue:${thread}`);
          return continuedSource;
        },
        async previewAndPublish() {
          assert.deepEqual(bindings.resolve(continuedSource.cells[1].source_id), messages[1]);
          log.push("publish-preview");
          return {};
        },
      };
    },
  });

  assert.equal(recovered.source.thread, "fork-session");
  assert.deepEqual(log, [
    "runtime:origin-session",
    "replay",
    "publish-replay",
    "continue:fork-session",
    "publish-preview",
  ]);
});

test("source binding installation fails closed on a mismatched snapshot", () => {
  const bindings = new PiSourceBindings();
  assert.throws(
    () => installSourceBindings(bindings, source("session", []), [
      { boundary: 0, message: { role: "user", content: "x", timestamp: 1 } },
    ]),
    PiSessionRecoveryError,
  );
});

test("live Spawn arrivals follow the active branch across append, fork and compaction", () => {
  const manager = SessionManager.inMemory();
  const root = manager.appendMessage({ role: "user", content: "request", timestamp: 1 });
  const arrive = (id) => manager.appendCustomMessageEntry("spine.arrival", "result", true, {
    schema: "spine.pi.arrival/v1",
    arrival: { producer: [1, id], outcome: "completed", memory: "result" },
  });
  arrive(1);
  const { live } = LivePiBranch.open(manager, "host");
  arrive(2);
  assert.deepEqual(live.read().entered, new Set(["1.1", "1.2"]));

  manager.branch(root);
  arrive(3);
  assert.deepEqual(live.read().entered, new Set(["1.3"]));

  const kept = arrive(4);
  manager.appendCompaction("checkpoint", kept, 500);
  assert.deepEqual(live.read().entered, new Set(["1.4"]));
});

test("Pi replay admits a durable arrival message as a typed arrival source", () => {
  const arrival = { producer: [0, 1], outcome: "completed", memory: "child memory" };
  const plan = buildPiReplayPlan({
    currentSessionId: "session",
    branch: [{
      type: "custom_message",
      messages: [{
        role: "custom",
        customType: "spine.arrival",
        content: "<spine_arrival/>",
        display: true,
        timestamp: 1,
        details: { schema: "spine.pi.arrival/v1", arrival },
      }],
    }],
    messagesForEntry: (entry) => entry.messages ?? [],
  });
  assert.deepEqual(plan.inputs, [{ type: "source", character: { type: "arrival", boundary: 0, arrival } }]);
});

test("Pi replay skips host system messages before assigning source boundaries", () => {
  const plan = buildPiReplayPlan({
    currentSessionId: "session",
    branch: [{
      type: "message",
      messages: [
        { role: "system", content: "", timestamp: 1 },
        { role: "user", content: "request", timestamp: 2 },
        { role: "toolResult", toolCallId: "call-1", toolName: "read", content: [], isError: false, timestamp: 3 },
      ],
    }],
    messagesForEntry: (entry) => entry.messages ?? [],
  });
  assert.deepEqual(plan.inputs.map(({ type }) => type), ["source", "source"]);
  assert.deepEqual(plan.sources.map(({ boundary, message }) => [boundary, message.role]), [
    [0, "user"],
    [1, "toolResult"],
  ]);
});

test("Pi host-mode replay accepts Pi compaction followed by spine.compact.v1 for both built-in and hook checkpoints", () => {
  const oldMsg = { role: "user", content: "old", timestamp: 1 };
  const summary = { role: "compactionSummary", summary: "", tokensBefore: 120, timestamp: 2 };
  const kept = { role: "user", content: "kept", timestamp: 3 };
  const next = { role: "user", content: "next", timestamp: 4 };

  for (const fromHook of [false, true]) {
    const plan = buildPiReplayPlan({
      currentSessionId: "origin-session",
      compactionMode: "host",
      branch: [
        { type: "message", id: "e0", messages: [oldMsg] },
        { type: "message", id: "e1", messages: [kept] },
        {
          type: "compaction",
          id: "cmp-1",
          firstKeptEntryId: "e1",
          summary: "",
          tokensBefore: 120,
          fromHook,
          timestamp: "2026-12-09T00:00:00.000Z",
        },
        // Sibling session_compact handler metadata entry between compaction and spine.compact.v1.
        { type: "custom", id: "meta-1", customType: "codex.checkpoint.meta", data: { opaque: true } },
        {
          type: "custom",
          id: "sc-1",
          customType: PI_COMPACT_ENTRY_TYPE,
          data: {
            schema: PI_ADAPTER_ID,
            barrier: {
              schema: "spine.compact.barrier.v1",
              thread: "origin-session",
              previous_epoch: 0,
              next_epoch: 1,
              boundary: 2,
              replacement_boundaries: [3, 4],
            },
            replacementMessages: [summary, kept],
            replacementEntryIds: ["cmp-1", "e1"],
          },
        },
        { type: "message", id: "e2", messages: [next] },
      ],
      messagesForEntry: (entry) => entry.messages ?? [],
    });
    assert.deepEqual(plan.inputs.map(({ type }) => type), ["source", "source", "compact", "source"]);
    assert.deepEqual(plan.sources.map((s) => [s.boundary, s.entryId]), [
      [3, "cmp-1"],
      [4, "e1"],
      [5, "e2"],
    ]);
  }
});

test("Pi host-mode replay recovers cleanly across a crash between Pi compaction and spine.compact.v1", async () => {
  const oldMsg = { role: "user", content: "old", timestamp: 1 };
  const kept = { role: "user", content: "kept", timestamp: 2 };
  const omitted = { role: "assistant", content: [{ type: "text", text: "omit me" }], api: "test", timestamp: 3 };
  const next = { role: "user", content: "after-crash", timestamp: 4 };
  const branchAtCrash = [
    { type: "message", id: "e0", parentId: null, timestamp: "2026-12-09T00:00:00.001Z", message: oldMsg },
    { type: "message", id: "e1", parentId: "e0", timestamp: "2026-12-09T00:00:00.002Z", message: kept },
    { type: "message", id: "e2", parentId: "e1", timestamp: "2026-12-09T00:00:00.003Z", message: omitted },
    { type: "context_edit", id: "ed1", parentId: "e2", timestamp: "2026-12-09T00:00:00.004Z", targetId: "e2", replacement: null },
    {
      type: "compaction",
      id: "cmp-crash",
      parentId: "ed1",
      firstKeptEntryId: "e1",
      summary: "",
      tokensBefore: 250,
      fromHook: true,
      timestamp: "2026-12-09T00:00:00.005Z",
    },
  ];
  assert.throws(
    () => buildPiReplayPlan({
      currentSessionId: "origin-session",
      compactionMode: "host",
      branch: branchAtCrash,
      messagesForEntry: (entry) => sessionEntryToContextMessages(entry),
    }),
    (err) => err instanceof PiSessionRecoveryError && /requires projectSession/.test(err.message),
  );
  const planAtCrash = buildPiReplayPlan({
    currentSessionId: "origin-session",
    compactionMode: "host",
    branch: branchAtCrash,
    messagesForEntry: (entry) => sessionEntryToContextMessages(entry),
    projectSession: (entries) => buildSessionProjection(entries),
  });
  assert.deepEqual(planAtCrash.inputs.map(({ type }) => type), ["source", "source", "source", "compact"]);
  assert.deepEqual(planAtCrash.sources.map((s) => [s.boundary, s.entryId, s.message.role]), [
    [4, "cmp-crash", "compactionSummary"],
    [5, "e1", "user"],
  ]);

  // Verify real WASM recovery succeeds and reaches epoch 1 with exact bindings.
  const runtimes = [];
  const installed = [];
  const recovered = await recoverPiSession({
    plan: planAtCrash,
    runtimeFactory(thread) {
      const runtime = createNodeSpineRuntime({ thread, features: ["jit", "spawn"] });
      runtimes.push(runtime);
      return runtime.client;
    },
    async adapterFactory(runtime, bindings) {
      return createPiSpineAdapter({
        enabled: true,
        runtime,
        host: {
          async claimOwnership() {},
          async appendCustomEntry() {},
          async materializeContext(context) {
            return materializePiContext(context, bindings);
          },
          async replaceContext(context) {
            installed.push(context.messages);
          },
        },
      });
    },
  });
  assert.equal(recovered.source.epoch, 1);
  assert.equal(installed.at(-1).length, 2);
  assert.equal(installed.at(-1)[0].role, "compactionSummary");
  assert.equal(installed.at(-1)[0].summary, "");
  assert.deepEqual(installed.at(-1)[1], kept);

  // Prefix-invariance: subsequent turns and post-compaction context_edit replay identically
  // on a second reopen even though spine.compact.v1 was never written for cmp-crash.
  const branchAfterContinue = [
    ...branchAtCrash,
    { type: "message", id: "e3", parentId: "cmp-crash", timestamp: "2026-12-09T00:00:00.006Z", message: next },
    { type: "context_edit", id: "ed2", parentId: "e3", timestamp: "2026-12-09T00:00:00.007Z", targetId: "e1", replacement: null },
  ];
  const planAfterContinue = buildPiReplayPlan({
    currentSessionId: "origin-session",
    compactionMode: "host",
    branch: branchAfterContinue,
    messagesForEntry: (entry) => sessionEntryToContextMessages(entry),
    projectSession: (entries) => buildSessionProjection(entries),
  });
  assert.deepEqual(planAfterContinue.inputs[3], planAtCrash.inputs[3]);
  assert.deepEqual(planAfterContinue.sources.map((s) => [s.boundary, s.entryId]), [
    [4, "cmp-crash"],
    [5, "e1"],
    [6, "e3"],
  ]);
  for (const runtime of runtimes) runtime.dispose();
});

test("Pi host-mode replay stays backwards-compatible with legacy spine-ordered compactions and rejects mismatched anchors", () => {
  const summary = { role: "compactionSummary", summary: "legacy", tokensBefore: 10, timestamp: 2 };
  const plan = buildPiReplayPlan({
    currentSessionId: "origin-session",
    compactionMode: "host",
    branch: [
      { type: "message", id: "e0", messages: [{ role: "user", content: "old", timestamp: 1 }] },
      {
        type: "custom",
        id: "sc-legacy",
        customType: PI_COMPACT_ENTRY_TYPE,
        data: {
          schema: PI_ADAPTER_ID,
          barrier: {
            schema: "spine.compact.barrier.v1",
            thread: "origin-session",
            previous_epoch: 0,
            next_epoch: 1,
            boundary: 1,
            replacement_boundaries: [2],
          },
          replacementMessages: [summary],
          replacementEntryIds: [null],
        },
      },
      { type: "compaction", id: "cmp-legacy", fromHook: true },
    ],
    messagesForEntry: (entry) => entry.messages ?? [],
  });
  assert.deepEqual(plan.inputs.map(({ type }) => type), ["source", "compact"]);
  assert.deepEqual(plan.sources.map((s) => [s.boundary, s.entryId]), [[2, "cmp-legacy"]]);

  assert.throws(
    () => buildPiReplayPlan({
      currentSessionId: "origin-session",
      compactionMode: "host",
      branch: [
        { type: "compaction", id: "cmp-1", firstKeptEntryId: "cmp-1", fromHook: true },
        {
          type: "custom",
          customType: PI_COMPACT_ENTRY_TYPE,
          data: {
            schema: PI_ADAPTER_ID,
            barrier: {
              schema: "spine.compact.barrier.v1",
              thread: "origin-session",
              previous_epoch: 0,
              next_epoch: 1,
              boundary: 0,
              replacement_boundaries: [1],
            },
            replacementMessages: [summary],
            replacementEntryIds: ["wrong-id"],
          },
        },
      ],
      messagesForEntry: () => [],
    }),
    /does not match the preceding host compaction entry/,
  );
});

test("host-mode replay buffers message-bearing siblings between compaction and spine.compact.v1 across every prefix", () => {
  const userA = { role: "user", content: "first turn", timestamp: 1 };
  const userB = { role: "user", content: "kept turn", timestamp: 2 };
  const cmpTimestamp = "2026-12-09T00:00:00.003Z";
  const opaqueSummary = { role: "compactionSummary", summary: "", tokensBefore: 900, timestamp: Date.parse(cmpTimestamp) };
  const afterTurn = { role: "user", content: "follow-up after compaction", timestamp: 5 };

  const branch = [
    { type: "message", id: "e-a", parentId: null, timestamp: "2026-12-09T00:00:00.001Z", message: userA },
    { type: "message", id: "e-b", parentId: "e-a", timestamp: "2026-12-09T00:00:00.002Z", message: userB },
    {
      type: "compaction",
      id: "cmp-1",
      parentId: "e-b",
      firstKeptEntryId: "e-b",
      summary: "",
      tokensBefore: 900,
      timestamp: cmpTimestamp,
      fromHook: true,
    },
    { type: "custom", id: "meta-1", parentId: "cmp-1", timestamp: "2026-12-09T00:00:00.004Z", customType: "ext.meta", data: { note: "sidecar" } },
    {
      type: "custom_message",
      id: "msg-sibling",
      parentId: "meta-1",
      timestamp: "2026-12-09T00:00:00.005Z",
      customType: "ext.notice",
      content: "Compacted by upstream host",
      display: true,
    },
    {
      type: "custom",
      id: "sc-1",
      parentId: "msg-sibling",
      timestamp: "2026-12-09T00:00:00.006Z",
      customType: PI_COMPACT_ENTRY_TYPE,
      data: {
        schema: PI_ADAPTER_ID,
        barrier: {
          schema: "spine.compact.barrier.v1",
          thread: "host-sibling-session",
          previous_epoch: 0,
          next_epoch: 1,
          boundary: 2,
          replacement_boundaries: [3, 4],
        },
        replacementMessages: [opaqueSummary, userB],
        replacementEntryIds: ["cmp-1", "e-b"],
      },
    },
    { type: "message", id: "e-after", parentId: "sc-1", timestamp: "2026-12-09T00:00:00.007Z", message: afterTurn },
  ];

  // Property: every non-empty prefix replays cleanly and transitions monotonically.
  const plans = [];
  for (let len = 1; len <= branch.length; len += 1) {
    const plan = buildPiReplayPlan({
      currentSessionId: "host-sibling-session",
      compactionMode: "host",
      branch: branch.slice(0, len),
      messagesForEntry: (entry) => sessionEntryToContextMessages(entry),
      projectSession: (entries) => buildSessionProjection(entries),
    });
    plans.push(plan);
  }

  // Prefix ending at custom_message (crash before spine.compact.v1) vs prefix right after spine.compact.v1:
  const crashAfterSibling = plans[4];
  const committedAfterSibling = plans[5];
  assert.deepEqual(
    crashAfterSibling.sources.map((s) => [s.boundary, s.entryId, s.message.role]),
    committedAfterSibling.sources.map((s) => [s.boundary, s.entryId, s.message.role]),
  );
  assert.deepEqual(
    committedAfterSibling.sources.map((s) => [s.boundary, s.entryId, s.message.role]),
    [
      [3, "cmp-1", "compactionSummary"],
      [4, "e-b", "user"],
      [5, "msg-sibling", "custom"],
    ],
  );
  assert.deepEqual(
    plans[6].sources.map((s) => [s.boundary, s.entryId, s.message.role]),
    [
      [3, "cmp-1", "compactionSummary"],
      [4, "e-b", "user"],
      [5, "msg-sibling", "custom"],
      [6, "e-after", "user"],
    ],
  );

  // Stray host-mode spine.compact.v1 (carrying a non-null anchored compaction entry id) without
  // a preceding compaction entry must fail loudly rather than falling into the legacy path.
  assert.throws(
    () => buildPiReplayPlan({
      currentSessionId: "host-sibling-session",
      compactionMode: "host",
      branch: [
        branch[0],
        branch[5],
      ],
      messagesForEntry: (entry) => sessionEntryToContextMessages(entry),
      projectSession: (entries) => buildSessionProjection(entries),
    }),
    /missing its preceding compaction entry/,
  );
});
