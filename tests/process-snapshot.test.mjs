import test from "node:test";
import assert from "node:assert/strict";
import { processSnapshotStatus, readProcessSnapshot } from "../server/acp-client.mjs";

test("a missing ps surfaces descendant cleanup as unavailable and never fakes a snapshot", async (t) => {
  const originalPath = process.env.PATH;
  t.after(() => { process.env.PATH = originalPath; });
  process.env.PATH = "";
  assert.equal(await readProcessSnapshot(), null);
  assert.equal(processSnapshotStatus(), "unavailable");
  process.env.PATH = originalPath;
  const snapshot = await readProcessSnapshot();
  assert.ok(snapshot instanceof Map);
  assert.equal(processSnapshotStatus(), "available");
});
