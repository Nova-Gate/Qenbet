import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { attachmentName, mediaTypeAllows, MAX_ATTACHMENT_BYTES } from "./attachments.mjs";
import { MAX_GENERATED_FILES, MAX_GENERATED_TOTAL_BYTES } from "./generated-files.mjs";

const UUID = /^[-a-f0-9]{36}$/;
const SHA256 = /^[a-f0-9]{64}$/i;
const MAX_WARNINGS = 50;

function uniqueDisplayName(name, used) {
  if (!used.has(name.toLowerCase())) return name;
  const ext = extname(name);
  const base = name.slice(0, name.length - ext.length);
  let suffix = 2;
  let candidate;
  do {
    const marker = `-${suffix}`;
    candidate = `${base.slice(0, Math.max(0, 120 - ext.length - marker.length))}${marker}${ext}`;
    suffix += 1;
  } while (used.has(candidate.toLowerCase()));
  return candidate;
}

function cleanRel(rel) {
  if (typeof rel !== "string" || !rel || rel.includes("\u0000") || isAbsolute(rel)) return null;
  const segments = rel.split("/");
  if (!segments.length || segments.length > 4) return null;
  for (const segment of segments) {
    if (!segment || segment === "." || segment === ".." || segment.startsWith(".") || segment.includes("\\")) return null;
  }
  return rel;
}

// Validate the metadata a remote node/proxy returned before any temp file is
// trusted. Bad entries become bounded warnings; a non-array payload is a
// whole-pull failure.
export function validateRemotePull({ files, warnings, incomingDir }) {
  if (!Array.isArray(files)) throw Object.assign(new Error("The remote pull result was malformed."), { code: "PULL_MALFORMED" });
  const out = [];
  const collected = [];
  const root = resolve(incomingDir);
  const addWarning = (rel, reason) => {
    if (collected.length < MAX_WARNINGS) collected.push({ path: typeof rel === "string" ? rel.slice(0, 120) : "", reason: String(reason).slice(0, 200) });
  };
  for (const warning of Array.isArray(warnings) ? warnings : []) {
    addWarning(warning?.rel ?? warning?.path ?? "", warning?.reason ?? "rejected");
  }
  let total = 0;
  const tempIds = new Set();
  const usedNames = new Set();
  for (const file of files) {
    if (out.length >= MAX_GENERATED_FILES) {
      addWarning(file?.rel, "more than 4 generated files");
      continue;
    }
    if (!file || typeof file !== "object") {
      addWarning("", "invalid file entry");
      continue;
    }
    if (typeof file.tempId !== "string" || !UUID.test(file.tempId)) {
      addWarning(file.rel, "invalid temporary identity");
      continue;
    }
    if (tempIds.has(file.tempId)) {
      addWarning(file.rel, "duplicate temporary identity");
      continue;
    }
    const rel = cleanRel(file.rel);
    if (!rel) {
      addWarning(file.rel, "invalid outbox path");
      continue;
    }
    let name;
    try {
      name = uniqueDisplayName(attachmentName(file.name), usedNames);
    } catch {
      addWarning(rel, "invalid display name");
      continue;
    }
    if (typeof file.mediaType !== "string" || !mediaTypeAllows(file.mediaType, rel.split("/").at(-1))) {
      addWarning(rel, "unsupported media type for this file");
      continue;
    }
    const size = Number(file.size);
    if (!Number.isInteger(size) || size < 0 || size > MAX_ATTACHMENT_BYTES) {
      addWarning(rel, "exceeds 8 MiB");
      continue;
    }
    if (typeof file.sha256 !== "string" || !SHA256.test(file.sha256)) {
      addWarning(rel, "invalid SHA-256");
      continue;
    }
    if (total + size > MAX_GENERATED_TOTAL_BYTES) {
      addWarning(rel, "total exceeds 16 MiB");
      continue;
    }
    const tempPath = resolve(root, file.tempId);
    if (!tempPath.startsWith(`${root}${sep}`)) {
      addWarning(rel, "temporary path escaped the incoming directory");
      continue;
    }
    // Reserve only after every field passed, so a rejected entry cannot make a
    // later valid entry look like a duplicate.
    tempIds.add(file.tempId);
    usedNames.add(name.toLowerCase());
    out.push({ tempId: file.tempId, rel, name, mediaType: file.mediaType, size, sha256: file.sha256.toLowerCase(), tempPath });
    total += size;
  }
  return { files: out, warnings: collected };
}

export function incomingDirectory(statePath, executionId) {
  return join(dirname(resolve(statePath)), "incoming", executionId);
}
