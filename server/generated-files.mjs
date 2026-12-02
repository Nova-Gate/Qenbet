import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { attachmentName, MAX_ATTACHMENT_BYTES, mediaTypeAllows } from "./attachments.mjs";

export const MAX_GENERATED_FILES = 4;
export const MAX_GENERATED_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_GENERATED_DEPTH = 4;
export const MAX_MANIFEST_BYTES = 64 * 1024;
export const OUTBOX_MARKER = ".qenbet-outbox";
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

// Walk an agent outbox and copy valid generated files into the attachment
// store. Per-file problems become warnings; a store-level failure is returned
// as `error` so the caller can keep the reply text and any already-copied files.
export async function collectGeneratedFiles({ outbox, store }) {
  const warnings = [];
  let omittedWarnings = 0;
  const warn = (path, reason) => {
    if (warnings.length < MAX_COLLECTED_WARNINGS) warnings.push({ path, reason });
    else omittedWarnings += 1;
  };
  const finalWarnings = () => omittedWarnings
    ? [...warnings, { path: "", reason: `${omittedWarnings} more warnings omitted` }]
    : warnings;
  const attachments = [];
  const delivered = [];
  let error = null;
  let info;
  try {
    info = await lstat(outbox);
  } catch (err) {
    if (err.code === "ENOENT") return { attachments, warnings: finalWarnings(), error, delivered, manifestPath: null, outbox: null };
    throw err;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    warn("outbox", "outbox is not a regular directory");
    return { attachments, warnings: finalWarnings(), error, delivered, manifestPath: null, outbox: null };
  }
  const realOutbox = await realpath(outbox);
  const manifest = await readManifest(realOutbox, warn);
  const candidates = [];
  async function walk(directory, depth) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (err) {
      if (err.code === "ENOENT") return;
      throw err;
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
      candidates.push({ full, rel });
    }
  }
  await walk(realOutbox, 0);

  for (const key of manifest.entries.keys()) {
    if (!candidates.some((candidate) => candidate.rel === key)) warn(key, "manifest entry does not match a regular file");
  }

  const usedNames = new Set();
  let total = 0;
  for (const candidate of candidates) {
    if (attachments.length >= MAX_GENERATED_FILES) {
      warn(candidate.rel, "more than 4 generated files");
      continue;
    }
    let fileInfo;
    try {
      fileInfo = await lstat(candidate.full);
    } catch (err) {
      if (err.code === "ENOENT") {
        warn(candidate.rel, "file disappeared");
        continue;
      }
      throw err;
    }
    if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
      warn(candidate.rel, "not a regular file");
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
    try {
      const stored = await store.saveFile({
        name,
        mediaType,
        sourcePath: realFile,
        expected: { dev: fileInfo.dev, ino: fileInfo.ino },
      });
      // The pre-copy check used lstat. Re-check the real stored size so a file
      // that grew between lstat and copy cannot push the batch over 16 MiB.
      if (total + stored.size > MAX_GENERATED_TOTAL_BYTES) {
        await store.remove(stored.id).catch(() => {});
        warn(candidate.rel, "total exceeds 16 MiB after copy");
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
      delivered.push({ path: realFile, rel: candidate.rel });
      total += stored.size;
    } catch (err) {
      if (err.status !== undefined) {
        warn(candidate.rel, err.message);
        continue;
      }
      if (err.code) {
        warn(candidate.rel, `read failed (${err.code})`);
        continue;
      }
      error = err.message;
      break;
    }
  }
  return { attachments, warnings: finalWarnings(), error, delivered, manifestPath: manifest.path, outbox: realOutbox };
}
