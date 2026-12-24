import assert from "node:assert/strict";
import { test } from "node:test";
import { getActiveResourcesInfo } from "node:process";
import { setTimeout as sleep } from "node:timers/promises";
import { withDeadline } from "./deadline.js";

const timers = () =>
  getActiveResourcesInfo().filter((name) => name === "Timeout").length;

test("a deadline aborts work that overruns it and leaves no timer behind", async () => {
  const before = timers();
  assert.equal(await withDeadline(60_000, async () => "done"), "done");
  await assert.rejects(
    withDeadline(60_000, async () => {
      assert.equal(timers(), before + 1);
      throw new Error("failed work");
    }),
    /failed work/,
  );
  assert.equal(timers(), before);
  await assert.rejects(
    withDeadline(10, (signal) => sleep(60_000, undefined, { signal })),
    { name: "AbortError" },
  );
  assert.equal(timers(), before);
  await withDeadline(10, async (signal) => {
    while (!signal.aborted) await sleep(5);
    assert.equal(signal.reason.name, "TimeoutError");
  });
});
