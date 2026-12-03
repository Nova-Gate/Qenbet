import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const serverScript = resolve(root, "server/server.mjs");
const fixture = await mkdtemp(join(tmpdir(), "qenbet-directory-api-"));
const stateDirectory = await mkdtemp(join(tmpdir(), "qenbet-directory-state-"));
const fixtureRoot = join(fixture, "listing");
let realFixtureRoot;
let app;
let appDirectory;

function withTimeout(promise, milliseconds, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    }),
  ]).finally(() => clearTimeout(timer));
}

function waitReady(child) {
  return withTimeout(new Promise((resolveReady, reject) => {
    let text = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      text += chunk.toString("utf8");
      for (let index = text.indexOf("\n"); index >= 0; index = text.indexOf("\n")) {
        const line = text.slice(0, index);
        text = text.slice(index + 1);
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === "qenbet.ready") {
          child.stdout.removeAllListeners("data");
          resolveReady(new URL(event.url));
          return;
        }
      }
    });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.once("exit", (code) => reject(new Error(`Server exited ${code}: ${stderr}`)));
  }), 8_000, "Server startup timed out");
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await withTimeout(exited, 8_000, "Server shutdown timed out");
}

async function get(path) {
  const response = await fetch(new URL(path, app.url));
  const value = await response.json();
  return { response, value };
}

async function createDirectoryListings() {
  await mkdir(join(fixtureRoot, "sort"), { recursive: true });
  realFixtureRoot = await realpath(fixtureRoot);
  for (const name of ["beta", "Alpha", "gamma"]) await mkdir(join(fixtureRoot, "sort", name));
  await writeFile(join(fixtureRoot, "sort", "not-a-directory.txt"), "file\n");
  await mkdir(join(fixtureRoot, "real-target"));
  await symlink(join(fixtureRoot, "real-target"), join(fixtureRoot, "link-target"), "dir");
  await writeFile(join(fixtureRoot, "file.txt"), "not a directory\n");
  const many = join(fixtureRoot, "many");
  await mkdir(many);
  await Promise.all(Array.from({ length: 505 }, (_, index) => mkdir(join(many, `dir-${String(index).padStart(3, "0")}`))));
}

before(async () => {
  await createDirectoryListings();
  await writeFile(join(stateDirectory, "agents.json"), "[]\n");
  appDirectory = await mkdtemp(join(tmpdir(), "qenbet-directory-app-"));
  app = await new Promise((resolveApp, reject) => {
    const child = spawn(process.execPath, [
      serverScript,
      "--host", "127.0.0.1",
      "--port", "0",
      "--state", join(appDirectory, "state.json"),
      "--agents", join(stateDirectory, "agents.json"),
    ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    waitReady(child).then((url) => resolveApp({ child, url })).catch(reject);
    child.once("error", reject);
  });
});

after(async () => {
  await stop(app?.child);
  await rm(appDirectory, { recursive: true, force: true });
  await rm(stateDirectory, { recursive: true, force: true });
  await rm(fixture, { recursive: true, force: true });
});

test("directory listing API lists sorted directories, navigates, resolves relative paths, and reports parents", async () => {
  const sorted = await get(`/api/fs/dirs?path=${encodeURIComponent(join(fixtureRoot, "sort"))}`);
  assert.equal(sorted.response.status, 200);
  assert.equal(sorted.value.path, await realpath(join(fixtureRoot, "sort")));
  assert.equal(sorted.value.parent, realFixtureRoot);
  assert.deepEqual(sorted.value.entries.map((entry) => entry.name), ["Alpha", "beta", "gamma"]);
  assert.equal(sorted.value.truncated, false);
  assert.deepEqual(Object.keys(sorted.value.entries[0]).sort(), ["name", "path"]);

  const listing = await get(`/api/fs/dirs?path=${encodeURIComponent(fixtureRoot)}`);
  assert.equal(listing.response.status, 200);
  assert.equal(listing.value.path, realFixtureRoot);
  assert.ok(listing.value.entries.some((entry) => entry.name === "sort" && entry.path === join(realFixtureRoot, "sort")));
  assert.equal(listing.value.entries.some((entry) => entry.name === "file.txt"), false);

  const relative = await get("/api/fs/dirs?path=web");
  assert.equal(relative.response.status, 200);
  assert.equal(relative.value.path, await realpath(join(root, "web")));
  assert.equal(relative.value.parent, await realpath(root));

  const defaulted = await get("/api/fs/dirs");
  assert.equal(defaulted.response.status, 200);
  assert.equal(defaulted.value.path, await realpath(root));
  assert.ok(defaulted.value.entries.some((entry) => entry.name === "server"));
  assert.ok(defaulted.value.entries.some((entry) => entry.name === "web"));

  const filesystemRoot = await get(`/api/fs/dirs?path=${encodeURIComponent("/")}`);
  assert.equal(filesystemRoot.response.status, 200);
  assert.equal(filesystemRoot.value.path, "/");
  assert.equal(filesystemRoot.value.parent, null);
});

test("directory listing API rejects files, missing targets, and NUL paths", async () => {
  const file = await get(`/api/fs/dirs?path=${encodeURIComponent(join(fixtureRoot, "file.txt"))}`);
  assert.equal(file.response.status, 400);
  assert.equal(file.value.error, "Path is not a directory.");

  const missing = await get(`/api/fs/dirs?path=${encodeURIComponent(join(fixtureRoot, "missing"))}`);
  assert.equal(missing.response.status, 404);
  assert.equal(missing.value.error, "Directory not found.");

  const nul = await get("/api/fs/dirs?path=%00");
  assert.equal(nul.response.status, 400);
  assert.equal(nul.value.error, "Directory path is invalid.");

  const oversized = await get(`/api/fs/dirs?path=${encodeURIComponent(`/${"a".repeat(4_100)}`)}`);
  assert.equal(oversized.response.status, 400);
  assert.equal(oversized.value.error, "Directory path is invalid.");
});

test("directory listing API bounds large listings, includes symlinked directories, and enforces guards", async () => {
  const bounded = await get(`/api/fs/dirs?path=${encodeURIComponent(join(fixtureRoot, "many"))}`);
  assert.equal(bounded.response.status, 200);
  assert.equal(bounded.value.entries.length, 500);
  assert.equal(bounded.value.truncated, true);
  assert.deepEqual(
    bounded.value.entries.map((entry) => entry.name),
    Array.from({ length: 500 }, (_, index) => `dir-${String(index).padStart(3, "0")}`),
  );

  const linked = await get(`/api/fs/dirs?path=${encodeURIComponent(fixtureRoot)}`);
  const link = linked.value.entries.find((entry) => entry.name === "link-target");
  assert.ok(link);
  assert.equal(link.symlink, true);
  assert.equal(link.path, join(realFixtureRoot, "link-target"));
  const linkedTarget = await get(`/api/fs/dirs?path=${encodeURIComponent(link.path)}`);
  assert.equal(linkedTarget.response.status, 200);
  assert.equal(linkedTarget.value.path, await realpath(join(fixtureRoot, "real-target")));

  const port = Number(app.url.port);
  const foreignHost = await new Promise((resolveRequest, reject) => {
    const request = http.request({
      hostname: "127.0.0.1",
      port,
      path: "/api/fs/dirs",
      headers: { Host: "evil.example" },
    }, (response) => {
      response.resume();
      response.once("end", () => resolveRequest(response.statusCode));
    });
    request.once("error", reject);
    request.end();
  });
  assert.equal(foreignHost, 403);

  const crossOrigin = await fetch(new URL("/api/fs/dirs", app.url), { headers: { Origin: "http://evil.example" } });
  assert.equal(crossOrigin.status, 403);
  const crossSite = await fetch(new URL("/api/fs/dirs", app.url), { headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.equal(crossSite.status, 403);
  const wrongMethod = await fetch(new URL("/api/fs/dirs", app.url), { method: "POST" });
  assert.equal(wrongMethod.status, 404);
});
