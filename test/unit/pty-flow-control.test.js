const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PtyFlowControl } = require("../../lib/pty-flow-control");

const chunk = "a".repeat(32 * 1024);

function session() {
  const events = [];
  const flow = new PtyFlowControl({
    pause() {
      events.push("pause");
    },
    resume() {
      events.push("resume");
    },
  });
  return { events, flow };
}

test("a producer waits for its own checkpoints while a sibling can echo input", () => {
  const busy = session();
  const prompt = session();
  assert.equal(busy.flow.record(chunk), 1);
  assert.deepEqual(busy.events, []);
  assert.equal(busy.flow.record(chunk), 2);
  assert.deepEqual(busy.events, ["pause"]);
  assert.equal(prompt.flow.record("x"), undefined);
  assert.deepEqual(prompt.events, []);
  for (const invalid of [-1, 0, 0.5, 3, NaN, "1", null]) busy.flow.acknowledge(invalid);
  assert.deepEqual(busy.events, ["pause"]);
  busy.flow.acknowledge(1);
  assert.deepEqual(busy.events, ["pause", "resume"]);
  assert.equal(busy.flow.record(chunk), 3);
  busy.flow.acknowledge(1);
  assert.deepEqual(busy.events, ["pause", "resume", "pause"]);
  busy.flow.acknowledge(3);
  busy.flow.acknowledge(2);
  assert.deepEqual(busy.events, ["pause", "resume", "pause", "resume"]);
});

test("tiny messages are bounded even when each contains only one character", () => {
  const { flow, events } = session();
  for (let i = 0; i < 511; i++) flow.record("x");
  assert.deepEqual(events, []);
  assert.equal(flow.record("y"), 2);
  assert.deepEqual(events, ["pause"]);
});

for (const ackFirst of [true, false]) {
  test(
    "requires both the renderer and the pipe to resume, acknowledgement " +
      (ackFirst ? "first" : "last"),
    () => {
      const { flow, events } = session();
      flow.record(chunk);
      flow.record(chunk);
      flow.setPaused(true);
      flow.setPaused(true);
      if (ackFirst) flow.acknowledge(2);
      else flow.setPaused(false);
      assert.deepEqual(events, ["pause"]);
      if (ackFirst) flow.setPaused(false);
      else flow.acknowledge(2);
      assert.deepEqual(events, ["pause", "resume"]);
    },
  );
}

test("a synchronous refill on resume can immediately block the session again", () => {
  let paused = 0;
  const flow = new PtyFlowControl({
    pause: () => paused++,
    resume: () => flow.record(chunk),
  });
  flow.record(chunk);
  flow.record(chunk);
  flow.acknowledge(1);
  assert.equal(paused, 2);
});
