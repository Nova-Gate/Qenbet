import http from "node:http";
import { mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Hub } from "./hub.mjs";
import { processSnapshotStatus, readProcessSnapshot } from "./acp-client.mjs";
import { redactError } from "./redact.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const webRoot = resolve(root, "web");
const args = process.argv.slice(2);
const option = (name, fallback) => {
  const exact = args.indexOf(`--${name}`);
  if (exact >= 0) return args[exact + 1];
  const inline = args.find((arg) => arg.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : fallback;
};
const host = option("host", "127.0.0.1");
const port = Number(option("port", "7100"));
const statePath = resolve(root, option("state", "runtime/hub/state.json"));
const agentsPath = option("agents", null);
const milliseconds = (name, fallback, minimum) => {
  const value = Number(option(name, String(fallback)));
  if (!Number.isFinite(value) || value < minimum) throw new Error(`--${name} must be a number of at least ${minimum} ms.`);
  return value;
};
const approvalTimeoutMs = milliseconds("approval-timeout-ms", 600_000, 100);
const requestTimeoutMs = milliseconds("request-timeout-ms", 120_000, 100);
const promptIdleTimeoutMs = milliseconds("prompt-idle-timeout-ms", 600_000, 100);
const promptAbsoluteTimeoutMs = milliseconds("prompt-absolute-timeout-ms", 1_800_000, 1_000);
const descendantPollMs = milliseconds("descendant-poll-ms", 250, 50);
const descendantSweepGraceMs = milliseconds("descendant-sweep-grace-ms", 1_500, 100);
const shutdownGraceMs = milliseconds("shutdown-grace-ms", 5_000, 0);
const shutdownDeadlineMs = milliseconds("shutdown-deadline-ms", 20_000, 1_000);
const shutdownFloor = shutdownGraceMs + 4_000 + 2 * descendantSweepGraceMs + 3_000 + 1_000;
if (shutdownDeadlineMs < shutdownFloor) {
  throw new Error(`--shutdown-deadline-ms must be at least ${shutdownFloor} ms (grace ${shutdownGraceMs} + client stop 4000 + two descendant sweeps ${2 * descendantSweepGraceMs} + snapshot budget 3000 + persistence 1000).`);
}
const agents = agentsPath ? JSON.parse(await readFile(resolve(root, agentsPath), "utf8")) : null;
if (agents !== null && !Array.isArray(agents)) throw new Error("Agent configuration must be a JSON array.");
const hub = new Hub({
  root,
  statePath,
  agents,
  approvalTimeoutMs,
  requestTimeoutMs,
  promptIdleTimeoutMs,
  promptAbsoluteTimeoutMs,
  descendantPollMs,
  descendantSweepGraceMs,
  shutdownGraceMs,
});
await hub.load();
await readProcessSnapshot();

const mime = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};
const json = (response, status, value) => {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  response.end(JSON.stringify(value));
};
const body = async (request) => {
  const contentType = request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase();
  if (contentType !== "application/json") throw Object.assign(new Error("JSON content type is required."), { status: 415 });
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 32_768) throw Object.assign(new Error("Request is too large."), { status: 413 });
  }
  try {
    return JSON.parse(text || "{}");
  } catch (error) {
    // A client syntax error is a 400, not an unexpected server failure.
    if (error instanceof SyntaxError) throw Object.assign(new Error("Request body is not valid JSON."), { status: 400 });
    throw error;
  }
};

// decodeURIComponent throws URIError for malformed escapes; a path parameter
// must be a client error, not an unexpected 500.
const decodePathSegment = (value) => {
  try {
    return decodeURIComponent(value);
  } catch {
    throw Object.assign(new Error("Path encoding is invalid."), { status: 400 });
  }
};

const DIRECTORY_LIST_LIMIT = 500;
const directoryProblem = (message, status) => Object.assign(new Error(message), { status });
const directoryFailure = (error) => {
  switch (error?.code) {
    case "ENOENT": return directoryProblem("Directory not found.", 404);
    case "EACCES":
    case "EPERM": return directoryProblem("Directory is not readable.", 403);
    case "ENOTDIR": return directoryProblem("Path is not a directory.", 400);
    case "ENAMETOOLONG":
    case "ELOOP":
    case "EINVAL": return directoryProblem("Directory path is invalid.", 400);
    default: return directoryProblem("Directory could not be listed.", 500);
  }
};

// Read-only local directory browsing for the agent path picker. Relative paths
// resolve against the repository root; absolute paths are allowed. The caller
// already enforces loopback-only Host/Origin/sec-fetch-site protections.
const expandDirectoryPath = (input) => (input === "~" || input.startsWith("~/") ? `${homedir()}${input.slice(1)}` : input);

async function listDirectories(input) {
  if (typeof input !== "string") throw directoryProblem("Directory path is invalid.", 400);
  if (input.includes("\0") || input.length > 4_096) throw directoryProblem("Directory path is invalid.", 400);
  const expanded = expandDirectoryPath(input);
  let target;
  try {
    target = await realpath(resolve(root, expanded));
  } catch (error) {
    throw directoryFailure(error);
  }
  let info;
  try {
    info = await stat(target);
  } catch (error) {
    throw directoryFailure(error);
  }
  if (!info.isDirectory()) throw directoryProblem("Path is not a directory.", 400);
  let dirents;
  try {
    dirents = await readdir(target, { withFileTypes: true });
  } catch (error) {
    throw directoryFailure(error);
  }
  const candidates = dirents
    .filter((dirent) => dirent.isDirectory() || dirent.isSymbolicLink())
    .sort((left, right) => left.name.toLowerCase().localeCompare(right.name.toLowerCase()) || left.name.localeCompare(right.name));
  const entries = [];
  let truncated = false;
  for (const dirent of candidates) {
    let isDirectory = dirent.isDirectory();
    const symlink = dirent.isSymbolicLink();
    if (symlink) {
      try {
        isDirectory = (await stat(join(target, dirent.name))).isDirectory();
      } catch {
        isDirectory = false;
      }
    }
    if (!isDirectory) continue;
    if (entries.length >= DIRECTORY_LIST_LIMIT) {
      truncated = true;
      break;
    }
    entries.push({ name: dirent.name, path: join(target, dirent.name), ...(symlink ? { symlink: true } : {}) });
  }
  const parent = dirname(target);
  return { path: target, parent: parent === target ? null : parent, entries, truncated };
}

// One directory creation per request, behind the same loopback Host/Origin
// guards as the listing route. The name must be a single path segment, the
// parent must resolve to an existing directory, and nothing is ever
// overwritten: mkdir without recursive mode refuses any existing entry.
const DIRECTORY_NAME_BYTES = 255;
const directoryNameProblem = (message) => directoryProblem(message, 400);

const directoryName = (value) => {
  if (typeof value !== "string" || !value) throw directoryNameProblem("Folder name is required.");
  if (value !== value.trim()) throw directoryNameProblem("Folder name must not start or end with whitespace.");
  if (value === "." || value === "..") throw directoryNameProblem("Folder name must not be . or ..");
  if (/[\/\\]/.test(value)) throw directoryNameProblem("Folder name must be a single path segment.");
  if (/[\u0000-\u001F\u007F]/.test(value)) throw directoryNameProblem("Folder name must not contain control characters.");
  if (Buffer.byteLength(value, "utf8") > DIRECTORY_NAME_BYTES) throw directoryNameProblem("Folder name is too long.");
  return value;
};

const createDirectoryFailure = (error, name) => {
  switch (error?.code) {
    case "EEXIST": return directoryProblem(`"${name}" already exists in that folder.`, 409);
    case "ENOENT": return directoryProblem("Directory not found.", 404);
    case "EACCES":
    case "EPERM": return directoryProblem("Folder could not be created (permission denied).", 403);
    case "ENAMETOOLONG": return directoryProblem("Folder name is too long.", 400);
    case "ENOTDIR": return directoryProblem("Path is not a directory.", 400);
    case "ENOSPC": return directoryProblem("Folder could not be created (no space left).", 507);
    case "EROFS": return directoryProblem("Folder could not be created (read-only filesystem).", 403);
    case "EINVAL":
    case "ELOOP": return directoryProblem("Folder name is invalid.", 400);
    default: return directoryProblem("Folder could not be created.", 500);
  }
};

async function createDirectory(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw directoryNameProblem("A folder body is required.");
  const name = directoryName(input.name);
  if (typeof input.parent !== "string" || !input.parent) throw directoryProblem("Parent folder is required.", 400);
  if (input.parent.includes("\0") || input.parent.length > 4_096) throw directoryProblem("Directory path is invalid.", 400);
  let parent;
  try {
    parent = await realpath(resolve(root, expandDirectoryPath(input.parent)));
  } catch (error) {
    throw directoryFailure(error);
  }
  let info;
  try {
    info = await stat(parent);
  } catch (error) {
    throw directoryFailure(error);
  }
  if (!info.isDirectory()) throw directoryProblem("Path is not a directory.", 400);
  const target = join(parent, name);
  try {
    await mkdir(target, { mode: 0o700 });
  } catch (error) {
    throw createDirectoryFailure(error, name);
  }
  return { path: target };
}

const server = http.createServer(async (request, response) => {
  try {
    if (!request.headers.host) throw Object.assign(new Error("Host header is required."), { status: 403 });
    const url = new URL(request.url, `http://${request.headers.host}`);
    if (!new Set(["127.0.0.1", "localhost", "[::1]"]).has(url.hostname)) {
      throw Object.assign(new Error("Foreign Host headers are not allowed."), { status: 403 });
    }
    if (request.headers["sec-fetch-site"] === "cross-site") {
      throw Object.assign(new Error("Cross-site requests are not allowed."), { status: 403 });
    }
    if (request.headers.origin) {
      let origin;
      try { origin = new URL(request.headers.origin).origin; } catch { origin = null; }
      if (origin !== `http://${request.headers.host}`) {
        throw Object.assign(new Error("Cross-origin requests are not allowed."), { status: 403 });
      }
    }
    if (url.pathname === "/api/state" && request.method === "GET") return json(response, 200, hub.snapshot());
    if (url.pathname === "/api/health" && request.method === "GET") {
      return json(response, 200, { ok: true, product: "Qenbet", accounts: false, externalAnalytics: false, descendantCleanup: processSnapshotStatus() });
    }
    if (url.pathname === "/api/fs/dirs" && request.method === "GET") {
      return json(response, 200, await listDirectories(url.searchParams.get("path") ?? ""));
    }
    if (url.pathname === "/api/fs/dirs" && request.method === "POST") {
      return json(response, 201, await createDirectory(await body(request)));
    }
    const roomAttachmentMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)\/attachments$/);
    if (roomAttachmentMatch && request.method === "POST") {
      if (request.headers["content-type"]?.split(";", 1)[0].trim().toLowerCase() !== "application/octet-stream") {
        throw Object.assign(new Error("Binary attachment uploads require application/octet-stream."), { status: 415 });
      }
      let name;
      try { name = decodeURIComponent(request.headers["x-attachment-name"] ?? ""); } catch {
        throw Object.assign(new Error("Attachment name encoding is invalid."), { status: 400 });
      }
      const result = await hub.uploadAttachment(decodeURIComponent(roomAttachmentMatch[1]), {
        name,
        mediaType: request.headers["x-attachment-media-type"],
        clientAttachmentId: request.headers["x-client-attachment-id"],
        body: request,
      });
      return json(response, result.duplicate ? 200 : 201, result);
    }
    const attachmentMatch = url.pathname.match(/^\/api\/attachments\/([^/]+)$/);
    if (attachmentMatch && request.method === "DELETE") {
      return json(response, 200, await hub.removeAttachment(decodeURIComponent(attachmentMatch[1])));
    }
    const attachmentContentMatch = url.pathname.match(/^\/api\/attachments\/([^/]+)\/(?:content|download)$/);
    if (attachmentContentMatch && request.method === "GET") {
      const { attachment, content } = await hub.attachmentContent(decodeURIComponent(attachmentContentMatch[1]));
      const encodedName = encodeURIComponent(attachment.name).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
      response.writeHead(200, {
        "Content-Type": attachment.mediaType,
        "Content-Length": content.length,
        "Content-Disposition": `attachment; filename="download"; filename*=UTF-8''${encodedName}`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(content);
      return;
    }
    const attachmentPreviewMatch = url.pathname.match(/^\/api\/attachments\/([^/]+)\/preview$/);
    if (attachmentPreviewMatch && request.method === "GET") {
      const { content } = await hub.attachmentPreview(decodeURIComponent(attachmentPreviewMatch[1]));
      response.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": content.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      response.end(content);
      return;
    }
    if (url.pathname === "/api/messages" && request.method === "POST") {
      return json(response, 202, await hub.post(await body(request)));
    }
    if (url.pathname === "/api/rooms" && request.method === "POST") {
      return json(response, 201, await hub.createRoom(await body(request)));
    }
    if (url.pathname === "/api/teams" && request.method === "GET") {
      return json(response, 200, hub.listTeams());
    }
    if (url.pathname === "/api/nodes" && request.method === "GET") {
      return json(response, 200, { nodes: hub.listNodes() });
    }
    if (url.pathname === "/api/nodes" && request.method === "POST") {
      return json(response, 201, await hub.createNode(await body(request)));
    }
    const nodeAgentsMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)\/agents$/);
    if (nodeAgentsMatch && request.method === "GET") {
      return json(response, 200, await hub.listNodeAgents(decodePathSegment(nodeAgentsMatch[1])));
    }
    if (nodeAgentsMatch && request.method === "POST") {
      return json(response, 201, await hub.registerNodeAgent(decodePathSegment(nodeAgentsMatch[1]), await body(request)));
    }
    const nodeMatch = url.pathname.match(/^\/api\/nodes\/([^/]+)$/);
    if (nodeMatch && request.method === "PATCH") {
      return json(response, 200, await hub.updateNode(decodePathSegment(nodeMatch[1]), await body(request)));
    }
    if (nodeMatch && request.method === "DELETE") {
      return json(response, 200, await hub.removeNode(decodePathSegment(nodeMatch[1])));
    }
    if (url.pathname === "/api/teams" && request.method === "POST") {
      return json(response, 201, await hub.createTeam(await body(request)));
    }
    const teamMatch = url.pathname.match(/^\/api\/teams\/([^/]+)$/);
    if (teamMatch && request.method === "PATCH") {
      return json(response, 200, await hub.updateTeam(decodeURIComponent(teamMatch[1]), await body(request)));
    }
    if (teamMatch && request.method === "DELETE") {
      return json(response, 200, await hub.removeTeam(decodeURIComponent(teamMatch[1])));
    }
    const roomMatch = url.pathname.match(/^\/api\/rooms\/([^/]+)$/);
    if (roomMatch && request.method === "PATCH") {
      return json(response, 200, await hub.updateRoom(decodeURIComponent(roomMatch[1]), await body(request)));
    }
    if (roomMatch && request.method === "DELETE") {
      return json(response, 200, await hub.removeRoom(decodeURIComponent(roomMatch[1]), url.searchParams.get("confirm")));
    }
    if (url.pathname === "/api/agents" && request.method === "POST") {
      return json(response, 201, await hub.createAgent(await body(request)));
    }
    const agentTestMatch = url.pathname.match(/^\/api\/agents\/([^/]+)\/test$/);
    if (agentTestMatch && request.method === "POST") {
      return json(response, 200, await hub.testAgent(decodeURIComponent(agentTestMatch[1])));
    }
    const executionMatch = url.pathname.match(/^\/api\/executions\/([^/]+)\/(stop|retry)$/);
    if (executionMatch && request.method === "POST") {
      const executionId = decodeURIComponent(executionMatch[1]);
      if (executionMatch[2] === "stop") return json(response, 200, await hub.stopExecution(executionId));
      return json(response, 202, await hub.retryExecution(executionId));
    }
    const approvalMatch = url.pathname.match(/^\/api\/approvals\/([^/]+)$/);
    if (approvalMatch && request.method === "POST") {
      const input = await body(request);
      return json(response, 200, await hub.respondApproval(decodeURIComponent(approvalMatch[1]), input));
    }
    const agentMatch = url.pathname.match(/^\/api\/agents\/([^/]+)$/);
    if (agentMatch && request.method === "PATCH") {
      return json(response, 200, await hub.updateAgent(decodeURIComponent(agentMatch[1]), await body(request)));
    }
    if (agentMatch && request.method === "DELETE") {
      return json(response, 200, await hub.removeAgent(decodeURIComponent(agentMatch[1]), { force: url.searchParams.get("force") === "1" }));
    }
    if (url.pathname === "/api/events" && request.method === "GET") {
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      response.write("event: change\ndata: ready\n\n");
      const remove = hub.onEvent((type) => response.write(`event: ${type}\ndata: update\n\n`));
      const heartbeat = setInterval(() => response.write(": heartbeat\n\n"), 20_000);
      request.once("close", () => {
        clearInterval(heartbeat);
        remove();
      });
      return;
    }
    if (request.method !== "GET" && request.method !== "HEAD") return json(response, 404, { error: "Not found" });
    const requested = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
    const path = resolve(webRoot, requested);
    if (!path.startsWith(`${webRoot}/`)) return json(response, 403, { error: "Forbidden" });
    const content = await readFile(path);
    response.writeHead(200, {
      "Content-Type": mime[extname(path)] ?? "application/octet-stream",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self'; base-uri 'none'; form-action 'self'",
    });
    response.end(content);
  } catch (error) {
    const payload = { error: redactError(error.message) };
    if (typeof error.code === "string") payload.code = error.code;
    if (error.details && typeof error.details === "object" && !Array.isArray(error.details)) Object.assign(payload, error.details);
    json(response, error.status ?? (error.code === "ENOENT" ? 404 : 500), payload);
  }
});
server.listen(port, host, () => {
  const address = server.address();
  const actualPort = typeof address === "object" && address ? address.port : port;
  console.log(JSON.stringify({ type: "qenbet.ready", url: `http://${host}:${actualPort}/` }));
});
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  const deadline = setTimeout(() => {
    console.error(`Qenbet shutdown exceeded ${shutdownDeadlineMs} ms; process cleanup or state persistence may be incomplete.`);
    process.exit(1);
  }, shutdownDeadlineMs);
  let failure = null;
  try {
    server.closeAllConnections();
    await hub.stop();
  } catch (error) {
    failure = error;
    console.error(`Qenbet shutdown failed: ${redactError(error.message)}`);
  } finally {
    clearTimeout(deadline);
  }
  const code = failure ? 1 : 0;
  server.close(() => process.exit(code));
  setTimeout(() => process.exit(code), 1_000).unref();
};
process.once("SIGINT", () => void stop());
process.once("SIGTERM", () => void stop());
