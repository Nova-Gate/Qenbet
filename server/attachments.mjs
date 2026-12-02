import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream, createWriteStream } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { extname, join, resolve, sep } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
const EXTENSIONS = {
  "text/plain": new Set([".txt", ".md"]),
  "text/markdown": new Set([".md"]),
  "text/csv": new Set([".csv"]),
  "application/json": new Set([".json"]),
  "application/pdf": new Set([".pdf"]),
  "image/png": new Set([".png"]),
  "image/jpeg": new Set([".jpg", ".jpeg"]),
};
const INLINE_MEDIA_TYPES = new Set(["text/plain", "text/markdown", "text/csv", "application/json", "image/png", "image/jpeg"]);
const TEMPORARY = /^[-a-f0-9]{36}\.\d+\.[-a-f0-9]{36}\.tmp$/;
const problem = (message, status = 400) => Object.assign(new Error(message), { status });
const digest = (content) => createHash("sha256").update(content).digest("hex");

export function allowedAttachmentTypes() {
  return Object.fromEntries(Object.entries(EXTENSIONS).map(([type, extensions]) => [type, [...extensions]]));
}

export function attachmentName(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 120 || [".", ".."].includes(name) || /[\/\\\u0000-\u001f\u007f]/.test(name)) {
    throw problem("Attachment names must be 1–120 safe filename characters without paths.");
  }
  return name;
}

export function attachmentMediaType(name, value) {
  const mediaType = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!EXTENSIONS[mediaType]?.has(extname(name).toLowerCase())) {
    throw problem("Unsupported attachment type or filename extension. Use TXT, MD, CSV, JSON, PDF, PNG, or JPEG.");
  }
  return mediaType;
}

export function mediaTypeAllows(mediaType, fileName) {
  return typeof mediaType === "string" && Boolean(EXTENSIONS[mediaType]?.has(extname(fileName).toLowerCase()));
}

export function isPreviewableMediaType(mediaType) {
  return ["text/plain", "text/markdown", "text/csv", "application/json"].includes(mediaType);
}

export function publicAttachment(attachment) {
  const generated = attachment.origin === "generated";
  return {
    id: attachment.id,
    roomId: attachment.roomId,
    name: attachment.name,
    mediaType: attachment.mediaType,
    size: attachment.size,
    sha256: attachment.sha256,
    createdAt: attachment.createdAt,
    messageId: attachment.messageId ?? null,
    origin: generated ? "generated" : "upload",
    agentId: generated ? (attachment.agentId ?? null) : null,
    executionId: generated ? (attachment.executionId ?? null) : null,
    width: attachment.width ?? null,
    height: attachment.height ?? null,
  };
}

function validateContent(mediaType, content) {
  if (["text/plain", "text/markdown", "text/csv", "application/json"].includes(mediaType)) {
    try { new TextDecoder("utf-8", { fatal: true }).decode(content); } catch { throw problem("Text attachments must contain valid UTF-8."); }
  } else if (mediaType === "application/pdf" && content.subarray(0, 5).toString("ascii") !== "%PDF-") {
    throw problem("The PDF attachment does not contain a valid PDF header.");
  } else if (mediaType === "image/png" && !content.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    throw problem("The PNG attachment does not contain a valid PNG header.");
  } else if (mediaType === "image/jpeg" && (content.length < 3 || content[0] !== 0xff || content[1] !== 0xd8 || content[2] !== 0xff)) {
    throw problem("The JPEG attachment does not contain a valid JPEG header.");
  }
}

export function acpAttachmentBlock(attachment, content) {
  const uri = `qenbet://attachments/${attachment.id}/${encodeURIComponent(attachment.name)}`;
  const _meta = { attachmentId: attachment.id, fileName: attachment.name, sha256: attachment.sha256 };
  if (["text/plain", "text/markdown", "text/csv", "application/json"].includes(attachment.mediaType)) {
    return { type: "resource", resource: { uri, mimeType: attachment.mediaType, text: content.toString("utf8") }, _meta };
  }
  if (["image/png", "image/jpeg"].includes(attachment.mediaType)) {
    return { type: "image", data: content.toString("base64"), mimeType: attachment.mediaType, uri, _meta };
  }
  return { type: "resource", resource: { uri, mimeType: attachment.mediaType, blob: content.toString("base64") }, _meta };
}

// Binary content (anything that is not inline text or image) cannot be sent to
// a harness that rejects ACP binary resources. It is written into that agent's
// own workspace instead, under the existing received-attachments convention.
export function needsWorkspaceDelivery(attachment) {
  return !INLINE_MEDIA_TYPES.has(attachment.mediaType);
}

export function workspaceDeliveryText(attachment, path) {
  return `Attachment ${attachment.name} (${attachment.mediaType}, ${attachment.size} bytes, SHA-256 ${attachment.sha256}) is available in your workspace at ${path}.`;
}

// A hard crash between write and rename can leave a delivery temporary. Only
// agent delivery directories use this suffix, and only old files are removed.
async function removeStaleDeliveryTemporaries(directory, olderThanMs = 60 * 60 * 1000) {
  const cutoff = Date.now() - olderThanMs;
  const entries = await readdir(directory).catch(() => []);
  await Promise.all(entries.filter((name) => TEMPORARY.test(name)).map(async (name) => {
    const path = join(directory, name);
    const info = await stat(path).catch(() => null);
    if (info && info.mtimeMs < cutoff) await rm(path, { force: true }).catch(() => {});
  }));
}

export async function deliverAttachmentToWorkspace({ workspace, attachment, content }) {
  if (!/^[-a-f0-9]{36}$/.test(attachment.id)) throw problem("Invalid attachment identity.");
  const root = resolve(workspace);
  await mkdir(root, { recursive: true, mode: 0o700 });
  const realRoot = await realpath(root);
  const directory = join(root, "received-attachments");
  const existingDirectory = await lstat(directory).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (existingDirectory?.isSymbolicLink()) throw problem("The attachment delivery directory is a symlink.", 409);
  if (existingDirectory && !existingDirectory.isDirectory()) throw problem("The attachment delivery path is not a directory.", 409);
  if (!existingDirectory) await mkdir(directory, { recursive: true, mode: 0o700 });
  const realDirectory = await realpath(directory);
  if (realDirectory !== realRoot && !realDirectory.startsWith(`${realRoot}${sep}`)) {
    throw problem("Attachment delivery escaped the workspace.", 409);
  }
  await removeStaleDeliveryTemporaries(realDirectory);
  const target = join(realDirectory, attachment.id);
  const existing = await lstat(target).catch((error) => error.code === "ENOENT" ? null : Promise.reject(error));
  if (existing?.isSymbolicLink()) throw problem("The attachment target is a symlink.", 409);
  if (existing && !existing.isFile()) throw problem("The attachment target is not a regular file.", 409);
  if (existing) {
    if (existing.size !== content.length) throw problem("The attachment target already holds different bytes.", 409);
    const current = await readFile(target);
    if (digest(current) !== attachment.sha256) throw problem("The attachment target already holds different bytes.", 409);
    return target;
  }
  const temporary = join(realDirectory, `${attachment.id}.${process.pid}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
  return target;
}

export class AttachmentStore {
  constructor(root) {
    this.root = resolve(root);
  }

  async init() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
  }

  path(id) {
    const path = resolve(this.root, id);
    if (!/^[-a-f0-9]{36}$/.test(id) || !path.startsWith(`${this.root}/`)) throw problem("Invalid attachment storage identity.");
    return path;
  }

  async list(olderThanMs = 0) {
    const entries = await readdir(this.root).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const cutoff = Date.now() - olderThanMs;
    const files = [];
    for (const name of entries.filter((entry) => /^[-a-f0-9]{36}$/.test(entry))) {
      if (olderThanMs <= 0) {
        files.push(name);
        continue;
      }
      const info = await stat(join(this.root, name)).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (info && info.mtimeMs < cutoff) files.push(name);
    }
    return files;
  }

  async listTemporary(olderThanMs = 0) {
    const entries = await readdir(this.root).catch((error) => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    const cutoff = Date.now() - olderThanMs;
    const temporaries = [];
    for (const name of entries.filter((entry) => TEMPORARY.test(entry))) {
      if (olderThanMs <= 0) {
        temporaries.push(name);
        continue;
      }
      const info = await stat(join(this.root, name)).catch((error) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (info && info.mtimeMs < cutoff) temporaries.push(name);
    }
    return temporaries;
  }

  async removeTemporary(name) {
    if (!TEMPORARY.test(name)) throw problem("Invalid attachment temporary identity.");
    await rm(join(this.root, name), { force: true });
  }

  async save({ name, mediaType, body }) {
    const chunks = [];
    let size = 0;
    for await (const chunk of body) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > MAX_ATTACHMENT_BYTES) throw problem("Attachment exceeds the 8 MiB limit.", 413);
      chunks.push(buffer);
    }
    if (!size) throw problem("Attachment content cannot be empty.");
    const content = Buffer.concat(chunks, size);
    validateContent(mediaType, content);
    const id = randomUUID();
    const path = this.path(id);
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, content, { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
    return { id, name, mediaType, size, sha256: digest(content), createdAt: new Date().toISOString(), path };
  }

  // Stream a generated file into the UUID store, hashing while copying and
  // enforcing the per-file byte cap during the copy, then verify the stored
  // bytes before returning the attachment record. The source is opened with
  // O_NOFOLLOW and read from the descriptor so a symlink swap after the
  // collector's realpath check cannot redirect the read. Hardlinks cannot be
  // detected by path checks and are a documented residual limitation.
  async saveFile({ name, mediaType, sourcePath, expected = null, expectedSha256 = null }) {
    const id = randomUUID();
    const path = this.path(id);
    const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
    const hash = createHash("sha256");
    let size = 0;
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        size += chunk.length;
        if (size > MAX_ATTACHMENT_BYTES) {
          callback(problem("Attachment exceeds the 8 MiB limit.", 413));
          return;
        }
        hash.update(chunk);
        callback(null, chunk);
      },
    });
    let handle = null;
    try {
      handle = await open(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const info = await handle.stat();
      if (!info.isFile()) throw problem("Generated source is not a regular file.", 409);
      if (info.nlink > 1) throw problem("Generated source is a hardlink.", 409);
      if (expected && (info.dev !== expected.dev || info.ino !== expected.ino)) {
        throw problem("Generated source changed before it could be read.", 409);
      }
      await pipeline(handle.createReadStream({ autoClose: false }), meter, createWriteStream(temporary, { mode: 0o600, flags: "wx" }));
      const sha256 = hash.digest("hex");
      const content = await readFile(temporary);
      if (content.length !== size) throw problem("Attachment copy size changed during the transfer.", 409);
      validateContent(mediaType, content);
      await rename(temporary, path);
      const stored = await readFile(path);
      if (stored.length !== size || digest(stored) !== sha256) {
        await rm(path, { force: true });
        throw problem("Attachment content failed its size or SHA-256 integrity check.", 409);
      }
      if (expectedSha256 && sha256 !== String(expectedSha256).toLowerCase()) {
        await rm(path, { force: true });
        throw problem("Attachment content does not match the declared SHA-256.", 409);
      }
      return { id, name, mediaType, size, sha256, createdAt: new Date().toISOString(), path };
    } catch (error) {
      await rm(temporary, { force: true });
      await rm(path, { force: true });
      throw error;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async read(attachment) {
    const content = await readFile(this.path(attachment.id));
    if (content.length !== attachment.size || digest(content) !== attachment.sha256) {
      throw problem("Attachment content failed its size or SHA-256 integrity check.", 409);
    }
    return content;
  }

  async remove(id) {
    await rm(this.path(id), { force: true });
  }
}
