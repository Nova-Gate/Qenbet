import { lstat, readFile, readdir, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { attachmentName, MAX_ATTACHMENT_BYTES, mediaTypeAllows } from "./attachments.mjs";

export const MAX_GENERATED_FILES = 4;
export const MAX_GENERATED_TOTAL_BYTES = 16 * 1024 * 1024;
export const MAX_GENERATED_DEPTH = 4;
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

async function readManifest(outbox, warnings) {
  const manifestPath = join(outbox, "manifest.json");
  let info;
  try {
    info = await lstat(manifestPath);
  } catch (error) {
    if (error.code === "ENOENT") return { entries: new Map(), path: null };
    throw error;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    warnings.push({ path: "manifest.json", reason: "manifest is not a regular file" });
    return { entries: new Map(), path: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch {
    warnings.push({ path: "manifest.json", reason: "invalid JSON" });
    return { entries: new Map(), path: manifestPath };
  }
  const files = parsed?.files;
  if (!Array.isArray(files)) {
    warnings.push({ path: "manifest.json", reason: "files must be an array" });
    return { entries: new Map(), path: manifestPath };
  }
  const entries = new Map();
  for (const [index, entry] of files.entries()) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      warnings.push({ path: `manifest.json[${index}]`, reason: "entry must be an object" });
      continue;
    }
    const raw = entry.path;
    if (typeof raw !== "string" || !raw || raw.includes("\u0000") || isAbsolute(raw)
      || raw.split(/[\\/]/).some((segment) => segment === "" || segment === "." || segment === ".." || segment.startsWith("."))) {
      warnings.push({ path: typeof raw === "string" ? raw.slice(0, 80) : `manifest.json[${index}]`, reason: "path must be a relative non-hidden outbox path" });
      continue;
    }
    const key = raw.split(/[\\/]/).join("/");
    if (key.split("/").length > MAX_GENERATED_DEPTH) {
      warnings.push({ path: key, reason: "path depth exceeds 4" });
      continue;
    }
    if (entries.has(key)) {
      warnings.push({ path: key, reason: "duplicate manifest entry" });
      continue;
    }
    let name = null;
    if (entry.name !== undefined) {
      try {
        name = attachmentName(entry.name);
      } catch {
        warnings.push({ path: key, reason: "invalid display name" });
        continue;
      }
    }
    let mediaType = null;
    if (entry.mediaType !== undefined) {
      if (typeof entry.mediaType !== "string" || !mediaTypeAllows(entry.mediaType, basename(key))) {
        warnings.push({ path: key, reason: "unsupported media type for this file" });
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
  const attachments = [];
  const delivered = [];
  let error = null;
  let info;
  try {
    info = await lstat(outbox);
  } catch (err) {
    if (err.code === "ENOENT") return { attachments, warnings, error, delivered, manifestPath: null };
    throw err;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    warnings.push({ path: "outbox", reason: "outbox is not a regular directory" });
    return { attachments, warnings, error, delivered, manifestPath: null };
  }
  const realOutbox = await realpath(outbox);
  const manifest = await readManifest(realOutbox, warnings);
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
      if (depth === 0 && entry.name === "manifest.json") continue;
      const full = join(directory, entry.name);
      const rel = relative(realOutbox, full).split(sep).join("/");
      if (entry.isSymbolicLink()) {
        warnings.push({ path: rel, reason: "symlink" });
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) {
          warnings.push({ path: rel, reason: "hidden directory" });
          continue;
        }
        if (depth + 1 >= MAX_GENERATED_DEPTH) {
          warnings.push({ path: rel, reason: "path depth exceeds 4" });
          continue;
        }
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) {
        warnings.push({ path: rel, reason: "not a regular file" });
        continue;
      }
      if (entry.name.startsWith(".")) {
        warnings.push({ path: rel, reason: "hidden file" });
        continue;
      }
      if (rel.split("/").length > MAX_GENERATED_DEPTH) {
        warnings.push({ path: rel, reason: "path depth exceeds 4" });
        continue;
      }
      candidates.push({ full, rel });
    }
  }
  await walk(realOutbox, 0);

  for (const key of manifest.entries.keys()) {
    if (!candidates.some((candidate) => candidate.rel === key)) warnings.push({ path: key, reason: "manifest entry does not match a regular file" });
  }

  const usedNames = new Set();
  let total = 0;
  for (const candidate of candidates) {
    if (attachments.length >= MAX_GENERATED_FILES) {
      warnings.push({ path: candidate.rel, reason: "more than 4 generated files" });
      continue;
    }
    let fileInfo;
    try {
      fileInfo = await lstat(candidate.full);
    } catch (err) {
      if (err.code === "ENOENT") {
        warnings.push({ path: candidate.rel, reason: "file disappeared" });
        continue;
      }
      throw err;
    }
    if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) {
      warnings.push({ path: candidate.rel, reason: "not a regular file" });
      continue;
    }
    const realFile = await realpath(candidate.full);
    if (realFile !== realOutbox && !realFile.startsWith(`${realOutbox}${sep}`)) {
      warnings.push({ path: candidate.rel, reason: "escapes the outbox" });
      continue;
    }
    if (fileInfo.size > MAX_ATTACHMENT_BYTES) {
      warnings.push({ path: candidate.rel, reason: "exceeds 8 MiB" });
      continue;
    }
    if (total + fileInfo.size > MAX_GENERATED_TOTAL_BYTES) {
      warnings.push({ path: candidate.rel, reason: "total exceeds 16 MiB" });
      continue;
    }
    const meta = manifest.entries.get(candidate.rel) ?? null;
    const mediaType = meta?.mediaType ?? inferredGeneratedMediaType(basename(candidate.rel));
    if (!mediaType) {
      warnings.push({ path: candidate.rel, reason: "unsupported type" });
      continue;
    }
    const name = displayName(meta?.name ?? basename(candidate.rel), usedNames);
    try {
      const stored = await store.saveFile({ name, mediaType, sourcePath: realFile });
      attachments.push({
        id: stored.id,
        name: stored.name,
        mediaType: stored.mediaType,
        size: stored.size,
        sha256: stored.sha256,
        createdAt: stored.createdAt,
        path: stored.path,
      });
      delivered.push(realFile);
      total += stored.size;
    } catch (err) {
      if (err.status !== undefined || err.code === "ENOENT") {
        warnings.push({ path: candidate.rel, reason: err.message });
        continue;
      }
      error = err.message;
      break;
    }
  }
  return { attachments, warnings, error, delivered, manifestPath: manifest.path };
}
