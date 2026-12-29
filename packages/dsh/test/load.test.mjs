import assert from "node:assert/strict";
import test from "node:test";

import { mountDsh } from "./harness.mjs";

test("the Loader mounts the plugin and the loop runs and restores", async () => {
  const dsh = await mountDsh(["hello"]);
  try {
    const entry = [...dsh.ctx.loader.entries()].find((candidate) => candidate.options.id === "spinejit");
    assert.equal(entry?.fiber?.state, 2, "the plugin fiber is active");
    const agent = await dsh.run("hi");
    assert.equal(dsh.adapter.requests.length, 1);
    const messages = agent.session.deriveMessages();
    assert.deepEqual(messages.map((message) => message.role), ["system", "user", "user", "assistant"]);
    assert.deepEqual(await dsh.restored(agent), messages);
  } finally {
    await dsh.dispose();
  }
});

test("enableSpawn: false in the bundle keeps serial work and leaves Spawn out", async () => {
  const spawn = [["spine_spawn", { tasks: [{ summary: "X", prompt: "find x" }, { summary: "Y", prompt: "find y" }] }]];
  const dsh = await mountDsh([
    [["spine_open", { goal: "A" }]], spawn, [["spine_close", { memory: "m" }]], "done",
  ], { config: { enableSpawn: false } });
  try {
    const agent = await dsh.run("start");
    const [first] = dsh.adapter.requests;
    assert.deepEqual(first.tools.map((tool) => tool.name).filter((name) => name.startsWith("spine_")).sort(), ["spine_close", "spine_next", "spine_open"]);
    assert.doesNotMatch(JSON.stringify(first), /spine_spawn/);
    assert.equal(dsh.adapter.requests.length, 4);
    assert.equal(dsh.adapter.requests[2].messages.at(-1).isError, true, "the call is a tool error");
    assert.deepEqual([...dsh.ctx.agents.list()].map(({ id }) => id), [agent.id], "no child started");
    assert.deepEqual(await dsh.restored(agent), agent.session.deriveMessages());
  } finally {
    await dsh.dispose();
  }
});
