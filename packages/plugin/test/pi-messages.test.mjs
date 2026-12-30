import assert from "node:assert/strict";
import test from "node:test";

import { convertToLlm } from "@earendil-works/pi-coding-agent";
import {
  isPiHostSystemMessage,
  materializePiContext,
  PI_SPINE_MEMORY_MESSAGE_TYPE,
  PI_SPINE_NODE_MESSAGE_TYPE,
  PI_SPINE_BIRTH_MESSAGE_TYPE,
  arrivalMessage,
  PiContextMaterializationError,
  PiSourceBindings,
  sourceObservation,
} from "../dist/pi/index.js";

const SOURCE_ID = { thread: "pi-session", epoch: 0, ordinal: 0 };

test("Pi host system messages are not conversation sources", () => {
  assert.equal(isPiHostSystemMessage({ role: "system" }), true);
  assert.equal(isPiHostSystemMessage({ role: "user" }), false);
  assert.equal(isPiHostSystemMessage({ role: "toolResult" }), false);
});

test("Pi source observations preserve native messages outside the semantic core", () => {
  const message = {
    role: "user",
    content: [
      { type: "image", data: "abc", mimeType: "image/png" },
      { type: "text", text: "inspect" },
    ],
    timestamp: 42,
  };
  const observation = sourceObservation(message, 7);

  assert.equal(observation.character.type, "message");
  assert.equal(observation.character.role, "user");
  assert.equal(observation.character.boundary, 7);
  assert.equal(observation.character.type === "message" ? observation.character.content : null, "<image>inspect");
  assert.deepEqual(observation.message, message);
  assert.deepEqual(sourceObservation({
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read",
    content: [{ type: "text", text: "contents" }],
    isError: false,
    timestamp: 43,
  }, 8).character, { type: "opaque", boundary: 8 });
});

test("arrivals and replies become typed source characters", () => {
  const arrival = { producer: [0, 1, 2], outcome: "completed", memory: "child memory" };
  const message = arrivalMessage(arrival);
  assert.equal(message.content, '<spine_arrival node_id="0.1.2" outcome="completed">\nchild memory\n</spine_arrival>');
  assert.deepEqual(sourceObservation(message, 5).character, { type: "arrival", boundary: 5, arrival });
  const failed = arrivalMessage({ producer: [0, 1], outcome: "aborted", diagnostic: "cancelled" });
  assert.match(failed.content, /outcome="aborted">\ncancelled\n/);
  assert.throws(
    () => sourceObservation({ ...message, details: { schema: "other" } }, 5),
    PiContextMaterializationError,
  );

  const assistant = (content, stopReason) => ({ role: "assistant", content, stopReason, timestamp: 1 });
  const role = (message) => sourceObservation(message, 0).character.role;
  assert.equal(role(assistant([{ type: "thinking", thinking: "hm" }, { type: "text", text: "answer" }], "stop")), "reply");
  assert.equal(sourceObservation(assistant([{ type: "thinking", thinking: "hm" }, { type: "text", text: "answer" }], "stop"), 0).character.content, "answer");
  assert.equal(role(assistant([{ type: "text", text: "calling" }, { type: "toolCall", id: "c", name: "read", arguments: {} }], "toolUse")), "assistant");
  assert.equal(role(assistant([{ type: "text", text: "cut off" }], "length")), "assistant");
  assert.equal(role(assistant([{ type: "thinking", thinking: "only thought" }], "stop")), "assistant");
  assert.equal(role({ role: "custom", customType: "note", content: "ctx", display: false, timestamp: 1 }), "contextual_user");
});

test("Pi context materialization resolves exact source identity and user anchors", () => {
  const bindings = new PiSourceBindings();
  const original = { role: "user", content: "request", timestamp: 42 };
  bindings.bind(SOURCE_ID, original);
  const context = {
    transactionId: "preview:plan-1",
    contextPlan: {
      schema: "spine.context.plan.v2",
      thread: "pi-session",
      epoch: 0,
      source_snapshot_digest: "source",
      cells: [
        { type: "source", source_id: SOURCE_ID, labels: [{ UserAnchor: 3 }] },
      ],
      plan_digest: "plan-1",
    },
    projection: { nodes: [], cursor: [0], visible_context: [], last_boundary: 0 },
  };

  assert.deepEqual(materializePiContext(context, bindings), [
    { role: "user", content: "[U3]\nrequest", timestamp: 42 },
  ]);
  assert.deepEqual(original, { role: "user", content: "request", timestamp: 42 });

  const masked = { ...original, content: [{ type: "text", text: "redacted" }] };
  class RedactedBindings extends PiSourceBindings {
    resolve() {
      return masked;
    }
  }
  const redacted = new RedactedBindings();
  redacted.bind(SOURCE_ID, original);
  const render = () => materializePiContext(context, redacted)[0].content[0].text;
  assert.deepEqual([render(), render()], ["[U3]\nredacted", "[U3]\nredacted"]);
  assert.equal(masked.content[0].text, "redacted");
});

test("Pi renders only the canonical Spine-owned projection forms", () => {
  const bindings = new PiSourceBindings();
  const projection = (item, ordinal) => ({
    type: "projection",
    projection_id: { thread: "pi-session", epoch: 0, ordinal },
    item,
  });
  const context = {
    transactionId: "commit-1",
    contextPlan: {
      schema: "spine.context.plan.v2",
      thread: "pi-session",
      epoch: 0,
      source_snapshot_digest: "source",
      cells: [
        projection({ SyntheticNode: {
          node_id: [0, 1], summary: "child <scope>", status: "Closed",
        } }, 0),
        projection({ MemorySlot: { Summary: {
          owner_node: [0, 2], source: { start: 1, end: 2 }, body: "memory",
        } } }, 1),
        projection({ MemorySlot: { Birth: {
          owner_node: [0, 3],
          source: { start: 3, end: 3 },
          task: { summary: "task <a>", prompt: "prompt" },
        } } }, 2),
      ],
      plan_digest: "plan-1",
    },
    projection: { nodes: [], cursor: [0], visible_context: [], last_boundary: 0 },
  };

  const messages = materializePiContext(context, bindings);
  assert.equal(messages[0].role, "custom");
  assert.equal(messages[0].customType, PI_SPINE_NODE_MESSAGE_TYPE);
  assert.equal(messages[0].details.kind, "node");
  assert.equal(messages[0].content,
    '<spine_node id="0.1" summary="child &lt;scope&gt;" status="closed">\n</spine_node>');
  assert.equal(messages[1].role, "custom");
  assert.equal(messages[1].customType, PI_SPINE_MEMORY_MESSAGE_TYPE);
  assert.equal(messages[1].details.kind, "memory");
  assert.equal(messages[1].content,
    '<spine_memory node_id="0.2">\nmemory\n</spine_memory>');
  assert.equal(messages[2].role, "custom");
  assert.equal(messages[2].customType, PI_SPINE_BIRTH_MESSAGE_TYPE);
  assert.equal(messages[2].details.kind, "birth");
  assert.equal(messages[2].content, '<spine_spawn node_id="0.3" summary="task &lt;a&gt;">\n</spine_spawn>');

  // Every provider receives each Spine item where it was projected.
  const provider = convertToLlm(messages);
  assert.deepEqual(provider.map((message) => message.role), ["user", "user", "user"]);
  assert.equal(provider[0].content[0].text, messages[0].content);
});

test("Pi shows a kept reply without its reasoning", () => {
  const bindings = new PiSourceBindings();
  const reply = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "private", thinkingSignature: "sig" },
      { type: "text", text: "first part", textSignature: "text-sig" },
      { type: "thinking", thinking: "", thinkingSignature: "opaque", redacted: true },
      { type: "text", text: "second part" },
    ],
    api: "anthropic-messages",
    stopReason: "stop",
    timestamp: 7,
  };
  bindings.bind(SOURCE_ID, reply, "reply");
  const messages = materializePiContext({
    transactionId: "preview:plan",
    contextPlan: {
      schema: "spine.context.plan.v2",
      thread: "pi-session",
      epoch: 0,
      source_snapshot_digest: "source",
      cells: [{ type: "source", source_id: SOURCE_ID, labels: ["WithoutReasoning"] }],
      plan_digest: "plan",
    },
    projection: { nodes: [], cursor: [], visible_context: [], last_boundary: null },
  }, bindings);

  assert.deepEqual(messages, [{
    ...reply,
    content: [{ type: "text", text: "first part" }, { type: "text", text: "second part" }],
  }]);
  assert.equal(reply.content.length, 4);
});

test("Pi shows a sampling labelled WithoutReasoning without its reasoning, calls and results kept", () => {
  const bindings = new PiSourceBindings();
  const source = (ordinal) => ({ thread: "pi-session", epoch: 0, ordinal });
  const closing = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "why close", thinkingSignature: "think-sig" },
      { type: "text", text: "closing", textSignature: "text-sig" },
      { type: "toolCall", id: "call_1|fc_1", name: "spine_close", arguments: { memory: "m" }, thoughtSignature: "call-sig" },
      { type: "toolCall", id: "toolu_2", name: "read", arguments: { path: "a" }, thoughtSignature: "call-sig-2" },
    ],
    api: "openai-responses",
    stopReason: "toolUse",
    timestamp: 1,
  };
  const result1 = { role: "toolResult", toolCallId: "call_1|fc_1", toolName: "spine_close", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 2 };
  const result2 = { role: "toolResult", toolCallId: "toolu_2", toolName: "read", content: [{ type: "text", text: "a" }], isError: false, timestamp: 3 };
  bindings.bind(source(0), closing, "closing");
  bindings.bind(source(1), result1, "result1");
  bindings.bind(source(2), result2, "result2");
  const context = {
    transactionId: "preview:plan",
    contextPlan: {
      schema: "spine.context.plan.v2",
      thread: "pi-session",
      epoch: 0,
      source_snapshot_digest: "source",
      cells: [
        { type: "source", source_id: source(0), labels: ["WithoutReasoning"] },
        { type: "source", source_id: source(1), labels: [] },
        { type: "source", source_id: source(2), labels: [] },
      ],
      plan_digest: "plan",
    },
    projection: { nodes: [], cursor: [], visible_context: [], last_boundary: null },
  };
  const messages = materializePiContext(context, bindings);

  assert.deepEqual(messages, [
    {
      ...closing,
      content: [
        { type: "text", text: "closing" },
        { type: "toolCall", id: "call_1", name: "spine_close", arguments: { memory: "m" } },
        { type: "toolCall", id: "toolu_2", name: "read", arguments: { path: "a" } },
      ],
    },
    { ...result1, toolCallId: "call_1" },
    result2,
  ]);

  const cache = [closing, result1, result2];
  bindings.resolve = id => cache[id.ordinal];
  assert.deepEqual(materializePiContext(context, bindings), messages);
  assert.equal(closing.content.length, 4);
  assert.equal(closing.content[2].id, "call_1|fc_1");
  assert.equal(result1.toolCallId, "call_1|fc_1");
});

test("Pi shows a Gemini output labelled WithoutReasoning with its reasoning: Gemini requires its signatures", () => {
  const bindings = new PiSourceBindings();
  const after = {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "read next", thinkingSignature: "think-sig" },
      { type: "toolCall", id: "call_1", name: "read", arguments: { path: "a" }, thoughtSignature: "call-sig" },
    ],
    api: "google-generative-ai",
    stopReason: "toolUse",
    timestamp: 1,
  };
  bindings.bind(SOURCE_ID, after, "after");
  const messages = materializePiContext({
    transactionId: "preview:plan",
    contextPlan: {
      schema: "spine.context.plan.v2",
      thread: "pi-session",
      epoch: 0,
      source_snapshot_digest: "source",
      cells: [{ type: "source", source_id: SOURCE_ID, labels: ["WithoutReasoning"] }],
      plan_digest: "plan",
    },
    projection: { nodes: [], cursor: [], visible_context: [], last_boundary: null },
  }, bindings);

  assert.deepEqual(messages, [after]);
});

test("late Pi entry IDs link unresolved sources but never turn retained memory into an editable entry", () => {
  const bindings = new PiSourceBindings();
  const source = ordinal => ({ ...SOURCE_ID, ordinal });
  const memory = {
    role: "custom", customType: PI_SPINE_MEMORY_MESSAGE_TYPE, content: "fold", display: false, timestamp: 0,
    details: {
      schema: "spine.pi.projection/v1", kind: "memory", nodeId: "1", renderer: "xml",
      retained: { at: "cut", coveredEntryIds: ["covered"] },
    },
  };
  bindings.bind(source(0), memory, null);
  bindings.bind(source(1), memory, "known");
  bindings.bind(source(2), memory);
  bindings.bind(source(3), { role: "user", content: "old session", timestamp: 1 }, null);

  bindings.assignEntryIds(["cut", "other", "incomplete"]);
  assert.equal(bindings.entryId(source(2)), null);
  bindings.assignEntryIds(["cut", "other", "live", "old"]);
  assert.deepEqual([0, 1, 2, 3].map(i => bindings.entryId(source(i))), [null, "known", "live", "old"]);
});

test("Pi materialization applies an entry projection without matching message text", () => {
  const bindings = new PiSourceBindings();
  const kept = { role: "user", content: "keep", timestamp: 1 };
  const omitted = { role: "user", content: "OMITTED", timestamp: 2 };
  const rewritten = {
    role: "assistant",
    content: [{ type: "text", text: "old" }],
    timestamp: 3,
  };
  const source = (ordinal) => ({ thread: "pi-session", epoch: 0, ordinal });
  bindings.bind(source(0), kept, "keep");
  bindings.bind(source(1), omitted, "omit");
  bindings.bind(source(2), rewritten, "edit");
  const cell = (ordinal, labels = []) => ({
    type: "source",
    source_id: source(ordinal),
    labels,
  });
  const messages = materializePiContext({
    transactionId: "preview:plan",
    contextPlan: {
      schema: "spine.context.plan.v2",
      thread: "pi-session",
      epoch: 0,
      source_snapshot_digest: "source",
      cells: [
        cell(0, [{ UserAnchor: 4 }]),
        cell(1, [{ UserAnchor: 5 }]),
        cell(2),
      ],
      plan_digest: "plan",
    },
    projection: { nodes: [], cursor: [], visible_context: [], last_boundary: null },
  }, bindings, {
    projectedMessages: new Map([
      ["keep", [kept]],
      ["omit", []],
      ["edit", [{ ...rewritten, content: [{ type: "text", text: "new" }] }]],
    ]),
  });

  assert.deepEqual(messages, [
    { role: "user", content: "[U4]\nkeep", timestamp: 1 },
    { ...rewritten, content: [{ type: "text", text: "new" }] },
  ]);
});

test("Pi fails closed for missing source identity and unsupported projection", () => {
  const plan = (cell) => ({
    transactionId: "preview:plan",
    contextPlan: {
      schema: "spine.context.plan.v2",
      thread: "pi-session",
      epoch: 0,
      source_snapshot_digest: "source",
      cells: [cell],
      plan_digest: "plan",
    },
    projection: { nodes: [], cursor: [], visible_context: [], last_boundary: null },
  });
  const bindings = new PiSourceBindings();

  assert.throws(
    () => materializePiContext(plan({ type: "source", source_id: SOURCE_ID, labels: [] }), bindings),
    PiContextMaterializationError,
  );
  assert.throws(
    () => materializePiContext(plan({
      type: "projection",
      projection_id: SOURCE_ID,
      item: { Message: { message: { boundary: 0, role: "User", content: "x" }, user_anchor: null } },
    }), bindings),
    PiContextMaterializationError,
  );
});
