const { describe, beforeEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { coalesce } = require("../../lib/utils");

describe("utils", () => {
  describe("coalesce()", () => {
    beforeEach(() => {});

    it("collapses a burst into a single call", async () => {
      let calls = 0;
      let coalesced = coalesce(() => calls++);

      coalesced();
      coalesced();
      coalesced();
      assert.ok(calls === 0);

      await null;
      assert.equal(calls, 1);
    });

    it("runs before the next task, so DOM writes make the same frame", async () => {
      // This is the whole point of using it over `debounce`: the theme switch
      // wraps its stylesheet swap in a View Transition, and the terminal has to
      // repaint within that same task to be part of the cross-fade.
      let order = [];
      let coalesced = coalesce(() => order.push("coalesced"));

      setTimeout(() => order.push("task"), 0);
      coalesced();

      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(order, ["coalesced", "task"]);
    });

    it("re-arms after running", async () => {
      let calls = 0;
      let coalesced = coalesce(() => calls++);

      coalesced();
      await null;
      coalesced();
      await null;
      assert.equal(calls, 2);
    });

    it("passes through the arguments of the first call in a burst", async () => {
      let seen;
      let coalesced = coalesce((...args) => (seen = args));

      coalesced("a", 1);
      coalesced("b", 2);

      await null;
      assert.deepEqual(seen, ["a", 1]);
    });
  });
});
