import test from "node:test";
import assert from "node:assert/strict";
import { access, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const webRoot = join(root, "web");
const pagePath = join(webRoot, "ontology.html");
const cssPath = join(webRoot, "ontology/ontology.css");
const scriptPath = join(webRoot, "ontology/ontology.js");

test("ontology field guide exposes canonical sections, anchors, and local assets", async () => {
  const html = await readFile(pagePath, "utf8");
  const sections = ["orientation", "glossary", "taxonomy", "entities", "relationships", "flows", "ui-map", "ambiguities", "status"];
  for (const id of sections) {
    assert.ok(html.includes(`id="${id}"`), `missing section #${id}`);
    assert.ok(html.includes(`href="#${id}"`), `missing navigation link to #${id}`);
  }
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<title>Qenbet — Field Guide to the V1 System<\/title>/);
  assert.match(html, /<link rel="stylesheet" href="ontology\/ontology\.css">/);
  assert.match(html, /<script src="ontology\/ontology\.js" defer><\/script>/);

  assert.equal((html.match(/class="term"/g) || []).length, 49, "glossary term count");
  assert.equal((html.match(/class="entity-card"/g) || []).length, 15, "entity card count");
  assert.equal((html.match(/data-lightbox="[^"]+"/g) || []).length, 16, "capture count");
  assert.equal((html.match(/id="flow-tab-[a-h]"/g) || []).length, 8, "flow tab count");
  assert.match(html, /<svg class="relationship-map"/);
  assert.match(html, /id="ambiguity-table"/);

  const assets = [...html.matchAll(/src="(ontology\/assets\/[^"]+)"/g)].map((match) => match[1]);
  assert.ok(assets.length >= 16, `expected at least 16 local capture references, found ${assets.length}`);
  for (const asset of new Set(assets)) {
    await assert.doesNotReject(access(join(webRoot, asset)), `missing capture ${asset}`);
  }
  await access(cssPath);
  await access(scriptPath);
});

test("ontology field guide stays offline and CSP-safe", async () => {
  const [html, css, script] = await Promise.all([
    readFile(pagePath, "utf8"),
    readFile(cssPath, "utf8"),
    readFile(scriptPath, "utf8"),
  ]);

  assert.doesNotMatch(html, /\sstyle\s*=/i, "CSP forbids inline style attributes");
  assert.doesNotMatch(html, /<style[\s>]/i, "CSP forbids inline style blocks");
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i, "inline scripts are not allowed");

  const resourceAttributes = [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((match) => match[1]);
  const remoteResources = resourceAttributes.filter((value) => /^(?:https?:)?\/\//i.test(value));
  assert.deepEqual(remoteResources, [], "resources must not load from the network");
  assert.doesNotMatch(css, /@import\b/i, "CSS imports are not allowed");
  assert.doesNotMatch(css, /url\(\s*['"]?(?:https?:)?\/\//i, "remote CSS resources are not allowed");
  assert.doesNotMatch(script, /\b(?:fetch|XMLHttpRequest|sendBeacon|WebSocket)\b/, "runtime network APIs are not allowed");
  assert.doesNotMatch(script, /https?:\/\//i, "script must not contain external URLs");
});
