import test from "node:test";
import assert from "node:assert/strict";
import { REMOVED_AGENT, contentEntries, displayName, hasDetail } from "../web/presentation.mjs";

test("history names prefer the live agent, then the stored snapshot, then a plain label", () => {
  assert.equal(displayName({ name: "Dell DSH" }, "Old name"), "Dell DSH");
  assert.equal(displayName(null, "Browser-Helper-Pro"), "Browser-Helper-Pro");
  assert.equal(displayName(undefined, "  Snapshot Name  "), "Snapshot Name");
  assert.equal(displayName(undefined, null), REMOVED_AGENT);
  assert.equal(displayName(undefined, "   "), REMOVED_AGENT);
  // An agent object without a usable name must never leak an id; the caller
  // passes only the name fields, so the fallback stays a plain label.
  assert.equal(displayName({ id: "b46635a5-2621-494a-9664-526c2a47eda5" }, undefined), REMOVED_AGENT);
  assert.equal(REMOVED_AGENT, "removed agent");
});

test("empty containers and blank strings count as absent detail", () => {
  for (const empty of [undefined, null, "", "   ", [], {}]) assert.equal(hasDetail(empty), false);
  for (const present of ["x", 0, false, [0], { command: "" }, { command: ["sh"] }]) assert.equal(hasDetail(present), true);
});

test("ACP content envelopes unwrap into readable text and diffs", () => {
  assert.deepEqual(contentEntries(undefined), []);
  assert.deepEqual(contentEntries([]), []);
  assert.deepEqual(
    contentEntries([{ type: "content", content: { type: "text", text: "Found 2 matching files." } }]),
    [{ kind: "text", text: "Found 2 matching files." }],
  );
  assert.deepEqual(contentEntries([{ type: "content", content: "plain text" }]), [{ kind: "text", text: "plain text" }]);
  assert.deepEqual(contentEntries(["raw text", "  "]), [{ kind: "text", text: "raw text" }]);
  assert.deepEqual(
    contentEntries([{ type: "diff", path: "/tmp/proof.txt", oldText: "before\n", newText: "after\n" }]),
    [{ kind: "diff", path: "/tmp/proof.txt", oldText: "before\n", newText: "after\n" }],
  );
  assert.deepEqual(contentEntries([{ type: "diff" }]), [{ kind: "diff", path: "(no path)", oldText: "", newText: "" }]);
  // Unknown shapes stay visible as data so other tool calls keep their detail.
  assert.deepEqual(
    contentEntries([{ type: "image", data: "base64" }]),
    [{ kind: "data", data: { type: "image", data: "base64" } }],
  );
});
