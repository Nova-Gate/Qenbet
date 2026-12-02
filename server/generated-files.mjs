import { constants } from "node:fs";
import { cp, lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { attachmentName, MAX_ATTACHMENT_BYTES, mediaTypeAllows } from "./attachments.mjs";

export const MAX_GENERATED_FILES = 4;
export const MAX_GENERATED_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_GENERATED_DEPTH = 4;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const OUTBOX_MARKER = ".qenbet-outbox";
export const GENERATED_STALE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const GENERATED_STALE_MAX_ENTRIES = 100;
const MAX_COLLECTED_WARNINGS = 50;
const EXTENSION_TYPES = {
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
};

export function inferredGeneratedMediaType(fileName) {
  return EXTENSION_TYPES[extname(fileName).toLowerCase()] ?? null;
}

// Filesystem basenames are not trusted display names: they may contain
// backslashes, control characters, or be longer than the attachment limit.
export function sanitizeInferredName(fileName) {
  const cleaned = String(fileName).replace(/[\/\\\u0000-\u001f\u007f]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === "..") return "generated-file";
  return cleaned.length > 120 ? cleaned.slice(0, 120) : cleaned;
}

function displayName(name, used) {
  const sanitized = typeof name === "string" && name.length > 120 ? name.slice(0, 120) : name;
  const ext = extname(sanitized);
  const base = sanitized.slice(0, sanitized.length - ext.length);
  let candidate = sanitized;
  let suffix = 2;
  while (used.has(candidate.toLowerCase())) {
    const marker = `-${suffix}`;
    const trimmed = base.slice(0, Math.max(0, 120 - ext.length - marker.length));
    candidate = `${trimmed}${marker}${ext}`;
    suffix += 1;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

async function readManifest(outbox, warn) {
  const manifestPath = join(outbox, "manifest.json");
  let info;
  try {
    info = await lstat(manifestPath);
  } catch (error) {
    if (error.code === "ENOENT") return { entries: new Map(), path: null };
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    warn("manifest.json", "manifest is not a regular file");
    return { entries: new Map(), path: null };
  }
  if (info.size > MAX_MANIFEST_BYTES) {
    warn("manifest.json", "manifest exceeds 64 KiB");
    return { entries: new Map(), path: manifestPath };
  }
  let parsed;
  let buffer;
  let handle = null;
  try {
    // Re-open through a descriptor so a regular-file swap to a FIFO cannot
    // block the collector, and so a post-lstat size change is caught.
    handle = await open(manifestPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const fdInfo = await handle.stat();
    if (!fdInfo.isFile()) {
      warn("manifest.json", "manifest is not a regular file");
      return { entries: new Map(), path: null };
    }
    if (fdInfo.size > MAX_MANIFEST_BYTES) {
      warn("manifest.json", "manifest exceeds 64 KiB");
      return { entries: new Map(), path: manifestPath };
    }
    buffer = Buffer.alloc(MAX_MANIFEST_BYTES + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset > MAX_MANIFEST_BYTES) {
      warn("manifest.json", "manifest exceeds 64 KiB");
      return { entries: new Map(), path: manifestPath };
    }
    buffer = buffer.subarray(0, offset);
  } catch (error) {
    const code = typeof error.code === "string" && /^[A-Z0-9_]+$/.test(error.code) ? error.code : "unknown";
    warn("manifest.json", `manifest could not be read (${code})`);
    return { entries: new Map(), path: null };
  } finally {
    await handle?.close().catch(() => {});
  }
  try {
    parsed = JSON.parse(buffer.toString("utf8"));
  } catch {
    warn("manifest.json", "invalid JSON");
    return { entries: new Map(), path: manifestPath };
  }
  const files = parsed?.files;
  if (!Array.isArray(files)) {
    warn("manifest.json", "files must be an array");
    return { entries: new Map(), path: manifestPath };
  }
  const entries = new Map();
  for (const [index, entry] of files.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      warn(`manifest.json[${index}]`, "entry must be an object");
      continue;
    }
    const raw = entry.path;
    if (typeof raw !== "string" || !raw || raw.includes("\u0000") || isAbsolute(raw)
      || raw.split(/[\\/]/).some((segment) => segment === "" || segment === "." || segment === ".." || segment.startsWith("."))) {
      warn(typeof raw === "string" ? raw.slice(0, 80) : `manifest.json[${index}]`, "path must be a relative non-hidden outbox path");
      continue;
    }
    const key = raw.split(/[\\/]/).join("/");
    if (key.split("/").length > MAX_GENERATED_DEPTH) {
      warn(key, "path depth exceeds 4");
      continue;
    }
    if (entries.has(key)) {
      warn(key, "duplicate manifest entry");
      continue;
    }
    let name = null;
    if (entry.name !== undefined) {
      try {
        name = attachmentName(entry.name);
      } catch {
        warn(key, "invalid display name");
        continue;
      }
    }
    let mediaType = null;
    if (entry.mediaType !== undefined) {
      if (typeof entry.mediaType !== "string" || !mediaTypeAllows(entry.mediaType, basename(key))) {
        warn(key, "unsupported media type for this file");
        continue;
      }
      mediaType = entry.mediaType;
    }
    entries.set(key, { name, mediaType });
  }
  return { entries, path: manifestPath };
}

function warningCollector() {
  const warnings = [];
  let omitted = 0;
  return {
    warn(path, reason) {
      if (warnings.length < MAX_COLLECTED_WARNINGS) warnings.push({ path, reason });
      else omitted += 1;
    },
    final() {
      return omitted ? [...warnings, { path: "", reason: `${omitted} more warnings omitted` }] : warnings;
    },
  };
}

// Inspect an agent outbox without copying. Node and Hub share this so the
// ownership, manifest, containment, hardlink, size, and naming rules cannot
// drift between the local and remote paths.
export async function inspectGeneratedOutbox({ outbox }) {
  const collector = warningCollector();
  const { warn } = collector;
  const empty = () => ({ outbox: null, manifestPath: null, candidates: [], warnings: collector.final() });
  let info;
  try {
    info = await lstat(outbox);
  } catch (error) {
    if (error.code === "ENOENT") return empty();
    throw error;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    warn("outbox", "outbox is not a regular directory");
    return empty();
  }
  const realOutbox = await realpath(outbox);
  const manifest = await readManifest(realOutbox, warn);
  const walked = [];
  async function walk(directory, depth) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (depth === 0 && (entry.name === "manifest.json" || entry.name === OUTBOX_MARKER)) continue;
      const full = join(directory, entry.name);
      const rel = relative(realOutbox, full).split(sep).join("/");
      if (entry.isSymbolicLink()) {
        warn(rel, "symlink");
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) {
          warn(rel, "hidden directory");
          continue;
        }
        if (depth + 1 >= MAX_GENERATED_DEPTH) {
          warn(rel, "path depth exceeds 4");
          continue;
        }
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) {
        warn(rel, "not a regular file");
        continue;
      }
      if (entry.name.startsWith(".")) {
        warn(rel, "hidden file");
        continue;
      }
      if (rel.split("/").length > MAX_GENERATED_DEPTH) {
        warn(rel, "path depth exceeds 4");
        continue;
      }
      walked.push({ full, rel });
    }
  }
  await walk(realOutbox, 0);

  for (const key of manifest.entries.keys()) {
    if (!walked.some((candidate) => candidate.rel === key)) warn(key, "manifest entry does not match a regular file");
  }

  const usedNames = new Set();
  const candidates = [];
  let total = 0;
  for (const candidate of walked) {
    if (candidates.length >= MAX_GENERATED_FILES) {
      warn(candidate.rel, "more than 4 generated files");
      continue;
    }
    let fileInfo;
    try {
      fileInfo = await lstat(candidate.full);
    } catch (error) {
      if (error.code === "ENOENT") {
        warn(candidate.rel, "file disappeared");
        continue;
      }
      throw error;
    }
    if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
      warn(candidate.rel, "not a regular file");
      continue;
    }
    if (fileInfo.nlink > 1) {
      warn(candidate.rel, "hardlinks are not returned");
      continue;
    }
    const realFile = await realpath(candidate.full);
    if (realFile !== realOutbox && !realFile.startsWith(`${realOutbox}${sep}`)) {
      warn(candidate.rel, "escapes the outbox");
      continue;
    }
    if (fileInfo.size > MAX_ATTACHMENT_BYTES) {
      warn(candidate.rel, "exceeds 8 MiB");
      continue;
    }
    if (total + fileInfo.size > MAX_GENERATED_TOTAL_BYTES) {
      warn(candidate.rel, "total exceeds 16 MiB");
      continue;
    }
    const meta = manifest.entries.get(candidate.rel) ?? null;
    const mediaType = meta?.mediaType ?? inferredGeneratedMediaType(basename(candidate.rel));
    if (!mediaType) {
      warn(candidate.rel, "unsupported type");
      continue;
    }
    const name = displayName(meta?.name ?? sanitizeInferredName(basename(candidate.rel)), usedNames);
    candidates.push({
      rel: candidate.rel,
      sourcePath: realFile,
      name,
      mediaType,
      size: fileInfo.size,
      dev: fileInfo.dev,
      ino: fileInfo.ino,
    });
    total += fileInfo.size;
  }
  return { outbox: realOutbox, manifestPath: manifest.path, candidates, warnings: collector.final() };
}

// Walk an agent outbox and copy valid generated files into the attachment
// store. Per-file problems become warnings; a store-level failure is returned
// as `error` so the caller can keep the reply text and any already-copied files.
export async function collectGeneratedFiles({ outbox, store }) {
  const inspected = await inspectGeneratedOutbox({ outbox });
  const warnings = [...inspected.warnings];
  const attachments = [];
  const delivered = [];
  let error = null;
  let total = 0;
  for (const candidate of inspected.candidates) {
    if (attachments.length >= MAX_GENERATED_FILES) {
      warnings.push({ path: candidate.rel, reason: "more than 4 generated files" });
      continue;
    }
    try {
      const stored = await store.saveFile({
        name: candidate.name,
        mediaType: candidate.mediaType,
        sourcePath: candidate.sourcePath,
        expected: { dev: candidate.dev, ino: candidate.ino },
      });
      // The inspection check used lstat. Re-check the real stored size so a
      // file that grew between inspection and copy cannot exceed 16 MiB.
      if (total + stored.size > MAX_GENERATED_TOTAL_BYTES) {
        await store.remove(stored.id).catch(() => {});
        warnings.push({ path: candidate.rel, reason: "total exceeds 16 MiB after copy" });
        continue;
      }
      attachments.push({
        id: stored.id,
        name: stored.name,
        mediaType: stored.mediaType,
        size: stored.size,
        sha256: stored.sha256,
        createdAt: stored.createdAt,
        path: stored.path,
      });
      delivered.push({ path: candidate.sourcePath, rel: candidate.rel });
      total += stored.size;
    } catch (err) {
      if (err.status !== undefined) {
        warnings.push({ path: candidate.rel, reason: err.message });
        continue;
      }
      if (err.code) {
        warnings.push({ path: candidate.rel, reason: `read failed (${err.code})` });
        continue;
      }
      error = err.message;
      break;
    }
  }
  return { attachments, warnings, error, delivered, manifestPath: inspected.manifestPath, outbox: inspected.outbox };
}

const outboxProblem = (message, code) => Object.assign(new Error(message), { status: 409, code });

async function ensureStaleRoot(staleRoot, stateRoot) {
  const info = await lstat(staleRoot).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (info) {
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw outboxProblem("The generated-stale path is not a real directory inside the Qenbet state root; quarantine is unavailable.", "OUTBOX_STALE_UNSAFE");
    }
  } else {
    await mkdir(staleRoot, { recursive: true, mode: 0o700 });
  }
  let realState;
  let realStale;
  try {
    realState = await realpath(stateRoot);
    realStale = await realpath(staleRoot);
  } catch {
    throw outboxProblem("The generated-stale path could not be verified inside the Qenbet state root; quarantine is unavailable.", "OUTBOX_STALE_UNSAFE");
  }
  if (realStale !== join(realState, basename(staleRoot))) {
    throw outboxProblem("The generated-stale path does not stay inside the Qenbet state root; quarantine is unavailable.", "OUTBOX_STALE_UNSAFE");
  }
  return realStale;
}

// Create or adopt a Hub-managed outbox, quarantining marked leftovers first.
// Shared by the local Hub and the remote node so ownership behavior matches.
export async function prepareManagedOutbox({ outbox, staleRoot, executionId, stateRoot = null, sweep = true }) {
  if (sweep) await sweepGeneratedStaleRoot({ staleRoot, stateRoot: stateRoot ?? join(staleRoot, "..") }).catch(() => {});
  const info = await lstat(outbox).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  const markManaged = () => writeFile(join(outbox, OUTBOX_MARKER), "managed by Qenbet\n", { mode: 0o600 });
  if (!info) {
    await mkdir(outbox, { recursive: true, mode: 0o700 });
    await markManaged();
    return;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw outboxProblem("The agent outbox path exists but is not a directory managed by Qenbet. Move or remove it, then retry.", "OUTBOX_NOT_DIRECTORY");
  }
  const marker = await lstat(join(outbox, OUTBOX_MARKER)).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (marker && (marker.isSymbolicLink() || !marker.isFile())) {
    throw outboxProblem("The agent outbox marker is not a regular file managed by Qenbet. Remove it, then retry.", "OUTBOX_MARKER_INVALID");
  }
  const managed = Boolean(marker);
  const entries = await readdir(outbox).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error));
  const unmanagedEntries = entries.filter((name) => name !== OUTBOX_MARKER);
  if (!managed) {
    if (unmanagedEntries.length > 0) {
      throw outboxProblem("The agent outbox directory is not empty and is not managed by Qenbet. Move or remove its contents, then retry; Qenbet will not read or move unmanaged files.", "OUTBOX_UNMANAGED");
    }
    await markManaged();
    return;
  }
  if (unmanagedEntries.length > 0) {
    const realStaleRoot = await ensureStaleRoot(staleRoot, stateRoot ?? join(staleRoot, ".."));
    const stale = join(realStaleRoot, executionId);
    await rm(stale, { recursive: true, force: true });
    try {
      await rename(outbox, stale);
    } catch (error) {
      if (error.code !== "EXDEV") throw error;
      await cp(outbox, stale, { recursive: true, force: true });
      await rm(outbox, { recursive: true, force: true });
    }
  }
  await mkdir(outbox, { recursive: true, mode: 0o700 });
  await markManaged();
}

// Prune only UUID execution directories directly under a real generated-stale
// root inside the given state tree. A symlinked or redirected root is ignored.
export async function sweepGeneratedStaleRoot({
  staleRoot,
  stateRoot,
  now = Date.now(),
  retentionMs = GENERATED_STALE_RETENTION_MS,
  maxEntries = GENERATED_STALE_MAX_ENTRIES,
}) {
  const rootInfo = await lstat(staleRoot).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return;
  let realState;
  let realStale;
  try {
    realState = await realpath(stateRoot);
    realStale = await realpath(staleRoot);
  } catch {
    return;
  }
  if (realStale !== join(realState, basename(staleRoot))) return;
  const entries = await readdir(staleRoot, { withFileTypes: true }).catch((error) => error.code === "ENOENT" ? [] : Promise.reject(error));
  const candidates = [];
  for (const entry of entries) {
    if (!/^[-a-f0-9]{36}$/.test(entry.name)) continue;
    const path = join(staleRoot, entry.name);
    const info = await lstat(path).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
    candidates.push({ path, mtimeMs: info.mtimeMs });
  }
  candidates.sort((left, right) => left.mtimeMs - right.mtimeMs);
  const survivors = [];
  for (const candidate of candidates) {
    if (now - candidate.mtimeMs > retentionMs) await rm(candidate.path, { recursive: true, force: true });
    else survivors.push(candidate);
  }
  for (const candidate of survivors.slice(0, Math.max(0, survivors.length - maxEntries))) {
    await rm(candidate.path, { recursive: true, force: true });
  }
}
