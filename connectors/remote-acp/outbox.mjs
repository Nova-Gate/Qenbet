import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import {
  inspectGeneratedOutbox,
  prepareManagedOutbox,
  sweepGeneratedStaleRoot,
} from "../../server/generated-files.mjs";

const REL_PART = /^[^\\/\u0000]+$/;
const CHUNK = 64 * 1024;

export function nodeOutboxPaths(workspace, stateRoot) {
  return {
    workspace,
    stateRoot,
    outbox: join(workspace, "outbox"),
    staleRoot: join(stateRoot, "generated-stale"),
  };
}

export async function prepareNodeOutbox({ workspace, stateRoot, executionId }) {
  const paths = nodeOutboxPaths(workspace, stateRoot);
  await sweepGeneratedStaleRoot({ staleRoot: paths.staleRoot, stateRoot }).catch(() => {});
  await prepareManagedOutbox({
    outbox: paths.outbox,
    staleRoot: paths.staleRoot,
    stateRoot,
    executionId,
    sweep: false,
  });
}

export function inspectNodeOutbox({ workspace }) {
  return inspectGeneratedOutbox({ outbox: join(workspace, "outbox") });
}

// Open a generated source for streaming. Re-check regularity, hardlinks, size,
// and identity on the descriptor so a swap after inspection is not followed.
export async function openNodeSource(file) {
  const handle = await open(file.sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw Object.assign(new Error("Generated source is not a regular file."), { code: "ENOTREG" });
    if (info.nlink > 1) throw Object.assign(new Error("Generated source is a hardlink."), { code: "EHARDLINK" });
    if (info.dev !== file.dev || info.ino !== file.ino) throw Object.assign(new Error("Generated source changed before it could be read."), { code: "ECHANGED" });
    if (info.size !== file.size) throw Object.assign(new Error("Generated source size changed before it could be read."), { code: "ECHANGED" });
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    throw error;
  }
}

// Stream one inspected candidate to the pull writer. A failure before the
// header (the source vanished, changed, or is unreadable) still emits an abort
// with the attempted index so the proxy can consume that attempt and keep its
// counters aligned. Reasons stay code-only and path-free.
export async function streamNodeSource({ file, index, write }) {
  let handleSource = null;
  try {
    handleSource = await openNodeSource(file);
    await write({ type: "qenbet.pull.file", index, rel: file.rel, name: file.name, mediaType: file.mediaType, size: file.size });
    const hash = createHash("sha256");
    let offset = 0;
    let seq = 0;
    while (offset < file.size || (file.size === 0 && seq === 0)) {
      const buffer = Buffer.alloc(Math.min(CHUNK, Math.max(file.size - offset, 0)));
      const { bytesRead } = await handleSource.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      offset += bytesRead;
      const final = offset >= file.size;
      await write({ type: "qenbet.pull.chunk", index, seq, data: chunk.toString("base64"), final });
      seq += 1;
    }
    await write({ type: "qenbet.pull.file.end", index, sha256: hash.digest("hex"), size: offset });
  } catch (error) {
    const code = typeof error?.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "error";
    await write({ type: "qenbet.pull.file.abort", index, rel: file.rel, reason: `read failed (${code})` });
  } finally {
    await handleSource?.close().catch(() => {});
  }
}

function cleanRel(rel) {
  if (typeof rel !== "string" || rel.includes("\u0000")) return null;
  const segments = rel.split("/");
  if (!segments.length || segments.length > 4) return null;
  for (const segment of segments) {
    if (!REL_PART.test(segment) || segment === "." || segment === ".." || segment.startsWith(".")) return null;
  }
  return rel;
}

export async function cleanupNodeOutbox({ workspace, delivered = [], manifest = false }) {
  const warnings = [];
  const outbox = join(workspace, "outbox");
  let realOutbox;
  try {
    realOutbox = await realpath(outbox);
  } catch (error) {
    return [{ rel: "outbox", reason: `cleanup failed (${error.code ?? "error"})` }];
  }
  const targets = new Set();
  for (const rel of delivered) {
    const clean = cleanRel(rel);
    if (!clean) {
      warnings.push({ rel: typeof rel === "string" ? rel.slice(0, 120) : "", reason: "invalid cleanup path" });
      continue;
    }
    targets.add(clean);
  }
  if (manifest) targets.add("manifest.json");
  for (const rel of targets) {
    const full = join(realOutbox, ...rel.split("/"));
    const info = await lstat(full).catch(() => null);
    if (!info) continue;
    // Never follow a delivered rel that was swapped to a symlink; only remove
    // the regular copy that was actually inspected and streamed.
    if (info.isSymbolicLink() || !info.isFile()) {
      warnings.push({ rel, reason: "cleanup skipped a non-regular file" });
      continue;
    }
    try {
      await rm(full, { force: true });
    } catch (error) {
      warnings.push({ rel, reason: `cleanup failed (${error.code ?? "error"})` });
    }
  }
  return warnings;
}

export async function ensureNodeDirs(workspace, stateRoot) {
  await mkdir(workspace, { recursive: true });
  await mkdir(stateRoot, { recursive: true });
}

export function nodeRelWithin(outbox, full) {
  const rel = relative(outbox, full).split(sep).join("/");
  return rel.startsWith("..") ? null : rel;
}

