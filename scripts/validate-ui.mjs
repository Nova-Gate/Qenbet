import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const artifacts = resolve(root, "artifacts/ui-validation");
const validationState = resolve(root, "runtime/ui-validation");
await mkdir(artifacts, { recursive: true });
await rm(validationState, { recursive: true, force: true });
await mkdir(validationState, { recursive: true });
const attachmentFixture = join(validationState, "browser attachment.txt");
const attachmentContent = "Browser attachment proof: bytes arrived separately from the prompt.\n";
await writeFile(attachmentFixture, attachmentContent);
const pickerBases = {
  workspace: join(validationState, "picker-workspace"),
  state: join(validationState, "picker-state"),
  central: join(validationState, "picker-central"),
};
const pickerSelected = {};
for (const [key, base] of Object.entries(pickerBases)) {
  await mkdir(join(base, "child"), { recursive: true });
  pickerSelected[key] = await realpath(join(base, "child"));
  pickerBases[key] = await realpath(base);
}
const profile = await mkdtemp(join(tmpdir(), "qenbet-chrome-"));
let dev;
let chrome;
let socket;
const failures = [];

async function cleanupAfter(primaryError, cleanup) {
  try {
    await cleanup();
  } catch (cleanupError) {
    if (!primaryError) throw cleanupError;
    primaryError.cleanupError = cleanupError;
  }
  if (primaryError) throw primaryError;
}

function waitOutput(child, stream, pattern, timeout = 10_000) {
  return new Promise((resolveEvent, reject) => {
    let text = "";
    const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${pattern}: ${text}`)), timeout);
    child[stream].on("data", (chunk) => {
      text += chunk.toString("utf8");
      const match = text.match(pattern);
      if (match) {
        clearTimeout(timer);
        resolveEvent(match);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Process exited ${code}: ${text}`));
    });
  });
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error("Shutdown timed out")), 8_000))]);
}

async function stateUntil(url, predicate, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const snapshot = await (await fetch(new URL("/api/state", url))).json();
    if (predicate(snapshot)) return snapshot;
    await new Promise((wait) => setTimeout(wait, 120));
  }
  throw new Error("Timed out waiting for Hub state.");
}

class Cdp {
  constructor(url) {
    this.url = url;
    this.id = 0;
    this.pending = new Map();
  }
  async open() {
    socket = new WebSocket(this.url);
    socket.onmessage = ({ data }) => {
      const event = JSON.parse(data);
      if (event.method === "Runtime.exceptionThrown") failures.push(event.params.exceptionDetails.text);
      if (!event.id) return;
      const pending = this.pending.get(event.id);
      if (!pending) return;
      this.pending.delete(event.id);
      if (event.error) pending.reject(new Error(event.error.message));
      else pending.resolve(event.result);
    };
    await new Promise((resolveOpen, reject) => {
      socket.onopen = resolveOpen;
      socket.onerror = reject;
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolveSend, reject) => {
      this.pending.set(id, { resolve: resolveSend, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  }
  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
    return result.result.value;
  }
  async wait(expression) {
    const deadline = Date.now() + 8_000;
    while (Date.now() < deadline) {
      if (await this.evaluate(expression)) return;
      await new Promise((resolveWait) => setTimeout(resolveWait, 60));
    }
    throw new Error(`Browser condition timed out: ${expression}`);
  }
  async screenshot(name) {
    const result = await this.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
    await writeFile(join(artifacts, `${name}.png`), Buffer.from(result.data, "base64"));
  }
}

try {
  dev = spawn(process.execPath, [resolve(root, "server/server.mjs"), "--host", "127.0.0.1", "--port", "0", "--state", "runtime/ui-validation/state.json"], {
    cwd: root,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ready = await waitOutput(dev, "stdout", /"type":"qenbet\.ready","url":"([^"]+)"/);
  const url = ready[1];

  chrome = spawn("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--metrics-recording-only",
    "--disable-gpu",
    "--hide-scrollbars",
    "--mute-audio",
    "about:blank",
  ], { stdio: ["ignore", "ignore", "pipe"] });
  const debugging = await waitOutput(chrome, "stderr", /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//);
  const targets = await (await fetch(`http://127.0.0.1:${debugging[1]}/json/list`)).json();
  const cdp = new Cdp(targets.find((target) => target.type === "page").webSocketDebuggerUrl);
  await cdp.open();
  await cdp.send("Page.enable");
  await cdp.send("Runtime.enable");
  // Never let an automated run make the machine audible.
  await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    class StubAudioContext {
      constructor() { this.state = "suspended"; this.destination = {}; }
      resume() { return Promise.resolve(); }
      close() { return Promise.resolve(); }
      createOscillator() { return { connect() {}, start() {}, stop() {} }; }
      createGain() { return { connect() {}, gain: { value: 0 } }; }
    }
    Object.defineProperty(window, "AudioContext", { value: StubAudioContext });
    Object.defineProperty(window, "webkitAudioContext", { value: StubAudioContext });
  })();` });
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
  await cdp.send("Page.navigate", { url });
  await cdp.wait(`document.querySelectorAll('#agent-list .agent-row').length === 2`);
  await cdp.wait(`document.querySelector('#connection-state').textContent.includes('LIVE')`);
  await cdp.evaluate(`(() => {
    const input = document.querySelector('#message-input');
    input.value = '@Mini Fake browser acceptance';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('#messages').textContent.includes('Received: @Mini Fake browser acceptance')`);
  await cdp.wait(`document.querySelector('#messages').textContent.includes('MAC-MINI')`);
  const desktop = await cdp.evaluate(`({
    width: innerWidth,
    rooms: document.querySelectorAll('#room-list .room-row').length,
    agents: document.querySelectorAll('#agent-list .agent-row').length,
    railVisible: getComputedStyle(document.querySelector('#rail')).display !== 'none',
    inspectorVisible: getComputedStyle(document.querySelector('#inspector')).display !== 'none',
    horizontalOverflow: document.documentElement.scrollWidth > innerWidth,
    replyVisible: document.querySelector('#messages').textContent.includes('Received: @Mini Fake browser acceptance')
  })`);
  await cdp.screenshot("desktop");
  const railGuideVisible = await cdp.evaluate(`(() => {
    const link = document.querySelector('.rail-guide');
    return Boolean(link) && link.getAttribute('href') === '/ontology.html' && !link.hasAttribute('target') && getComputedStyle(link).display !== 'none';
  })()`);
  const appResponse = await fetch(new URL('/', url));
  const guideResponse = await fetch(new URL('/ontology.html', url));
  const [appHtml, guideHtml] = await Promise.all([appResponse.text(), guideResponse.text()]);
  const links = {
    railVisible: railGuideVisible,
    appStatus: appResponse.status === 200,
    guideStatus: guideResponse.status === 200,
    appLink: appHtml.includes('class="rail-guide" href="/ontology.html"'),
    guideLink: guideHtml.includes('class="back-to-app" href="/"') && guideHtml.includes('Back to Qenbet'),
    sameTab: !/class="rail-guide"[^>]*target=/.test(appHtml) && !/class="back-to-app"[^>]*target=/.test(guideHtml),
  };

  await cdp.send("DOM.enable");
  const browserDocument = await cdp.send("DOM.getDocument", { depth: 0 });
  const fileInput = await cdp.send("DOM.querySelector", { nodeId: browserDocument.root.nodeId, selector: "#attachment-input" });
  await cdp.send("DOM.setFileInputFiles", { nodeId: fileInput.nodeId, files: [attachmentFixture] });
  await cdp.wait(`document.querySelector('.attachment-chip[data-status="ready"]')`);
  const deleteBefore = await (await fetch(new URL('/api/state', url))).json();
  await cdp.evaluate(`document.querySelector('.attachment-chip .attachment-remove').click()`);
  await cdp.wait(`!document.querySelector('.attachment-chip') && document.querySelector('#attachment-list').hidden`);
  const deleteAfter = await (await fetch(new URL('/api/state', url))).json();
  const attachmentDelete = deleteBefore.attachments.length === 1 && deleteAfter.attachments.length === 0;
  await cdp.send("DOM.setFileInputFiles", { nodeId: fileInput.nodeId, files: [attachmentFixture] });
  await cdp.wait(`document.querySelector('.attachment-chip[data-status="ready"]')`);
  const before404 = await (await fetch(new URL('/api/state', url))).json();
  await fetch(new URL(`/api/attachments/${before404.attachments[0].id}`, url), { method: 'DELETE' });
  await cdp.evaluate(`document.querySelector('.attachment-chip .attachment-remove').click()`);
  await cdp.wait(`!document.querySelector('.attachment-chip') && document.querySelector('#attachment-list').hidden`);
  const after404 = await (await fetch(new URL('/api/state', url))).json();
  const attachmentDelete404 = after404.attachments.length === 0;
  const fileInputAgain = await cdp.send("DOM.querySelector", { nodeId: browserDocument.root.nodeId, selector: "#attachment-input" });
  await cdp.send("DOM.setFileInputFiles", { nodeId: fileInputAgain.nodeId, files: [attachmentFixture] });
  await cdp.wait(`document.querySelector('.attachment-chip[data-status="ready"]')`);
  const attachmentSelection = await cdp.evaluate(`({
    roomLocked: [...document.querySelectorAll('#room-list .room-row')].every((button) => button.disabled),
    sendEnabled: !document.querySelector('#send-button').disabled,
    hashVisible: document.querySelector('.attachment-chip').textContent.includes('SHA-256')
  })`);
  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Mini Fake browser attachment';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('.message-attachment') && document.querySelector('#messages').textContent.includes('Received: @Mini Fake browser attachment')`);
  const attachmentBrowser = await cdp.evaluate(`(async () => {
    const link = document.querySelector('.message-attachment');
    const response = await fetch(link.href);
    return {
      metadata: link.textContent.includes('browser attachment.txt') && link.textContent.includes('SHA-256'),
      download: await response.text(),
      composerCleared: !document.querySelector('.attachment-chip') && document.querySelector('#attachment-list').hidden,
      roomUnlocked: [...document.querySelectorAll('#room-list .room-row')].every((button) => !button.disabled),
      fitsViewport: document.documentElement.scrollWidth <= innerWidth
    };
  })()`);
  const attachmentState = await (await fetch(new URL('/api/state', url))).json();
  const attachmentMessage = attachmentState.messages.find((message) => message.text === '@Mini Fake browser attachment');
  const deliveredAttachment = await readFile(join(root, 'runtime/hub/mini-workspace/received-attachments', attachmentMessage.attachments[0].id), 'utf8');
  const attachmentUi = {
    ...attachmentSelection,
    ...attachmentBrowser,
    deleteChip: attachmentDelete,
    delete404: attachmentDelete404,
    download: attachmentBrowser.download === attachmentContent,
    byteDelivery: deliveredAttachment === attachmentContent,
  };
  await cdp.screenshot("desktop-attachment");

  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Mini Fake write-outbox';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelectorAll('.generated-attachment').length === 2`);
  await cdp.evaluate(`document.querySelector('img.generated-thumbnail')?.scrollIntoView({ block: 'center' })`);
  await cdp.wait(`[...document.querySelectorAll('img.generated-thumbnail')].some((image) => image.src.startsWith('blob:'))`);
  await cdp.evaluate(`document.querySelector('.generated-preview summary').click()`);
  await cdp.wait(`document.querySelector('.generated-preview-body')?.textContent.includes('Generated report')`);
  const generated = await cdp.evaluate(`(async () => {
    const cards = [...document.querySelectorAll('.generated-attachment')];
    const reportCard = cards.find((card) => card.querySelector('.generated-name')?.textContent === 'Generated report.md');
    const link = reportCard.querySelector('.generated-download');
    const response = await fetch(link.href);
    return {
      count: cards.length,
      badges: cards.every((card) => card.textContent.includes('GENERATED')),
      names: cards.map((card) => card.querySelector('.generated-name')?.textContent).sort(),
      node: cards.every((card) => card.textContent.includes('MAC-MINI')),
      hash: cards.every((card) => card.textContent.includes('SHA-256')),
      downloads: cards.every((card) => (card.querySelector('.generated-download')?.getAttribute('href') ?? '').includes('/content')),
      image: [...document.querySelectorAll('img.generated-thumbnail')].some((image) => image.src.startsWith('blob:')),
      preview: document.querySelector('.generated-preview-body').textContent,
      download: { status: response.status, text: await response.text() },
      fitsViewport: cards.every((card) => card.getBoundingClientRect().right <= innerWidth)
    };
  })()`);
  if (generated.count !== 2 || !generated.badges || generated.names.join(",") !== "Generated report.md,pixel.png" || !generated.node || !generated.hash || !generated.downloads || !generated.image || !generated.preview.includes("Generated report") || generated.download.status !== 200 || !generated.download.text.includes("Hello from the outbox") || !generated.fitsViewport) {
    throw new Error(`Generated file card acceptance failed: ${JSON.stringify(generated)}`);
  }
  await cdp.screenshot("desktop-generated");

  // F-06: an unrelated SSE refresh must reuse the cached blob URL instead of
  // revoking it and refetching the generated thumbnail bytes.
  const thumbnailProbe = await cdp.evaluate(`(() => {
    const image = document.querySelector('img.generated-thumbnail');
    const card = image?.closest('.generated-attachment');
    return { attachmentId: card?.dataset.attachmentId ?? null, url: image?.src ?? '', loaded: image?.dataset.loaded === 'true' };
  })()`);
  if (!thumbnailProbe.attachmentId || !thumbnailProbe.url.startsWith('blob:') || !thumbnailProbe.loaded) {
    throw new Error(`Generated thumbnail probe failed: ${JSON.stringify(thumbnailProbe)}`);
  }
  const thumbnailState = await (await fetch(new URL('/api/state', url))).json();
  const thumbnailRoom = thumbnailState.rooms.find((room) => room.global) ?? thumbnailState.rooms[0];
  await cdp.evaluate(`(() => {
    const originalFetch = window.fetch;
    const originalRevoke = URL.revokeObjectURL;
    window.__thumbFetches = 0;
    window.__thumbRevokes = 0;
    window.__thumbImage = document.querySelector('img.generated-thumbnail');
    window.__thumbUrl = window.__thumbImage?.src ?? '';
    window.fetch = (input, init) => {
      const raw = typeof input === 'string' ? input : input?.url ?? '';
      if (new URL(raw, location.href).pathname === '/api/attachments/${thumbnailProbe.attachmentId}/content') window.__thumbFetches += 1;
      return originalFetch.call(window, input, init);
    };
    URL.revokeObjectURL = (target) => { window.__thumbRevokes += 1; return originalRevoke.call(URL, target); };
    window.__restoreThumbProbe = () => { window.fetch = originalFetch; URL.revokeObjectURL = originalRevoke; };
  })()`);
  let thumbnailStability = null;
  let thumbnailFailure = null;
  try {
    const thumbnailPatch = await fetch(new URL(`/api/rooms/${encodeURIComponent(thumbnailRoom.id)}`, url), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'Thumbnail refresh acceptance probe' }),
    });
    if (!thumbnailPatch.ok) throw new Error(`Thumbnail refresh probe failed: ${thumbnailPatch.status} ${await thumbnailPatch.text()}`);
    await cdp.wait(`(() => {
      const image = document.querySelector('img.generated-thumbnail');
      return image && image !== window.__thumbImage && image.src.startsWith('blob:');
    })()`);
    thumbnailStability = await cdp.evaluate(`(() => {
      const image = document.querySelector('img.generated-thumbnail');
      const stable = {
        rendered: Boolean(image?.isConnected) && image !== window.__thumbImage,
        sameUrl: image?.src === window.__thumbUrl,
        noRefetch: window.__thumbFetches === 0,
        noRevoke: window.__thumbRevokes === 0
      };
      window.__restoreThumbProbe();
      return stable;
    })()`);
  } catch (error) {
    thumbnailFailure = error;
  }
  await cleanupAfter(thumbnailFailure, async () => {
    await cdp.evaluate(`window.__restoreThumbProbe?.()`);
  });

  const executionVisible = await cdp.evaluate(`[...document.querySelectorAll('.execution-card')].some((card) => card.dataset.status === 'completed')`);
  await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Mini Fake')).querySelector('.agent-test').click()`);
  await cdp.wait(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Mini Fake')).textContent.includes('AVAILABLE')`);
  const connectivity = await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Mini Fake')).textContent.includes('AVAILABLE')`);

  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Mini Fake fail-once browser retry';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('.execution-card[data-status="failed"] .retry-execution')`);
  const failureUi = await cdp.evaluate(`document.querySelector('.execution-card[data-status="failed"] .execution-error')?.textContent.includes('pre-execution')`);
  await cdp.evaluate(`document.querySelector('.execution-card[data-status="failed"] .retry-execution').click()`);
  await cdp.wait(`document.querySelector('#messages').textContent.includes('Received: @Mini Fake fail-once browser retry') && !document.querySelector('.retry-execution')`);
  const retryUi = await cdp.evaluate(`[...document.querySelectorAll('.execution-card')].some((card) => card.dataset.status === 'completed' && card.textContent.includes('attempt 2'))`);

  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Mini Fake progress slow:5000 browser progress';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('.execution-card[data-status="running"] .execution-event[data-kind="tool"][data-status="pending"]')`);
  const pendingProgress = await cdp.evaluate(`(() => {
    const tool = document.querySelector('.execution-card[data-status="running"] .execution-event[data-kind="tool"][data-status="pending"]');
    const card = tool.closest('.execution-card');
    return card.textContent.includes('mac-mini') && card.textContent.includes("printf 'progress complete") && card.querySelector('.execution-event[data-kind="plan"][data-status="in_progress"]')?.textContent.includes('Inspect the assigned workspace');
  })()`);
  await cdp.screenshot("desktop-progress-pending");
  await cdp.wait(`document.querySelector('.execution-event[data-kind="tool"][data-status="completed"]') && document.querySelector('#messages').textContent.includes('Received: @Mini Fake progress slow:5000 browser progress')`);
  const completedProgress = await cdp.evaluate(`(() => {
    const tool = document.querySelector('.execution-event[data-kind="tool"][data-status="completed"]');
    const card = tool.closest('.execution-card');
    return card.textContent.includes('mac-mini') && card.textContent.includes('"stdout": "progress complete') && card.textContent.includes('"exitCode": 0') && card.querySelector('.execution-event[data-kind="plan"][data-status="completed"]')?.textContent.includes('Return verified output to the room');
  })()`);
  await cdp.evaluate(`document.querySelector('.execution-event[data-kind="tool"][data-status="completed"]').scrollIntoView({ block: 'center' })`);
  await cdp.screenshot("desktop-progress-completed");
  const progressUi = pendingProgress && completedProgress;

  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Mini Fake slow:5000 browser stop';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('.execution-card[data-status="running"] .stop-execution')`);
  await cdp.screenshot("desktop-running");
  await cdp.evaluate(`document.querySelector('.execution-card[data-status="running"] .stop-execution').click()`);
  await cdp.wait(`document.querySelector('.execution-card[data-status="interrupted"]')`);
  const stoppedUi = await cdp.evaluate(`Boolean(document.querySelector('.execution-card[data-status="interrupted"]')) && !document.querySelector('#messages').textContent.includes('Received: @Mini Fake slow:5000 browser stop')`);

  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Mini Fake approval browser decision';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('.execution-card[data-status="waiting"] .approval-option[data-option-id="allow_once"]')`);
  await cdp.screenshot("desktop-approval");
  const approvalDetails = await cdp.evaluate(`(() => {
    const card = document.querySelector('.approval-card[data-status="pending"]');
    return card.textContent.includes("printf 'approved\\\\n' > approval-proof.txt") && card.textContent.includes('approval-proof.txt:1') && card.textContent.includes('--- old text') && card.textContent.includes('+++ new text');
  })()`);
  await new Promise((resolveWait) => setTimeout(resolveWait, 1_200));
  const approvalCountdown = await cdp.evaluate(`Boolean(document.querySelector('.approval-card[data-status="pending"] .approval-countdown')) && /DECISION DEADLINE/.test(document.querySelector('.approval-card[data-status="pending"] .approval-countdown').textContent)`);
  const pendingBadge = await cdp.evaluate(`Boolean(document.querySelector('.room-row .room-badge'))`);
  await cdp.evaluate(`document.querySelector('.execution-card[data-status="waiting"] .approval-option[data-option-id="allow_once"]').click()`);
  await cdp.wait(`document.querySelector('.approval-card[data-status="approved"]') && document.querySelector('#messages').textContent.includes('Received: @Mini Fake approval browser decision')`);
  const approvalUi = await cdp.evaluate(`Boolean(document.querySelector('.approval-card[data-status="approved"]')) && !document.querySelector('.execution-card[data-status="waiting"] .approval-option')`);

  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Mini Fake question browser structured answer';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('.approval-card[data-kind="question"][data-status="pending"] .question-submit')`);
  await new Promise((resolveWait) => setTimeout(resolveWait, 120));
  await cdp.evaluate(`(() => {
    const card = document.querySelector('.approval-card[data-kind="question"][data-status="pending"]');
    card.querySelector('[name="pm"]').value = 'npm';
    card.querySelector('[name="pm_custom"]').value = 'pnpm';
    card.querySelector('[name="count"]').value = '3';
    card.querySelector('[name="ratio"]').value = '0.5';
    card.querySelector('[name="verbose"]').checked = true;
    for (const option of card.querySelector('[name="channels"]').options) option.selected = true;
  })()`);
  const questionBeforeRefresh = await cdp.evaluate(`(() => {
    const card = document.querySelector('.approval-card[data-kind="question"][data-status="pending"]');
    const custom = card.querySelector('[name="pm_custom"]');
    custom.focus();
    custom.setSelectionRange(1, 4);
    return { approvalId: card.dataset.approvalId };
  })()`);
  const draftProbeResponse = await fetch(new URL('/api/messages', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'SSE refresh probe for question drafts', roomId: 'army', clientMessageId: crypto.randomUUID(), attachmentIds: [] }),
  });
  if (!draftProbeResponse.ok) throw new Error(`Question draft probe failed: ${draftProbeResponse.status}`);
  await cdp.wait(`document.querySelector('#messages').textContent.includes('SSE refresh probe for question drafts')`);
  const questionDraftSurvived = await cdp.evaluate(`(() => {
    const card = document.querySelector('.approval-card[data-kind="question"][data-status="pending"]');
    if (!card || card.dataset.approvalId !== ${JSON.stringify(questionBeforeRefresh.approvalId)}) return false;
    const custom = card.querySelector('[name="pm_custom"]');
    const channels = [...card.querySelector('[name="channels"]').selectedOptions].map((option) => option.value);
    return card.querySelector('[name="pm"]').value === 'npm' &&
      custom.value === 'pnpm' &&
      card.querySelector('[name="count"]').value === '3' &&
      card.querySelector('[name="ratio"]').value === '0.5' &&
      card.querySelector('[name="verbose"]').checked === true &&
      channels.includes('chat') && channels.includes('email') &&
      document.activeElement === custom &&
      custom.selectionStart === 1 && custom.selectionEnd === 4;
  })()`);
  const decimalForm = await cdp.evaluate(`(() => {
    const ratio = document.querySelector('.approval-question [name="ratio"]');
    return { step: ratio.step, valid: ratio.form.reportValidity(), stepMismatch: ratio.validity.stepMismatch };
  })()`);
  await cdp.screenshot("desktop-question");
  await cdp.evaluate(`document.querySelector('.approval-question').requestSubmit()`);
  await cdp.wait(`document.querySelector('.approval-card[data-status="answered"]') && document.querySelector('#messages').textContent.includes('Question answers:')`);
  const questionUi = await cdp.evaluate(`(() => {
    const card = document.querySelector('.approval-card[data-status="answered"]');
    return card.textContent.includes('"pm": "npm"') && card.textContent.includes('"pm_custom": "pnpm"') && card.textContent.includes('"count": 3') && card.textContent.includes('"ratio": 0.5') && document.querySelector('#messages').textContent.includes('\\"pm\\":\\"npm\\"');
  })()`);
  const decimalSubmission = decimalForm.step === 'any' && decimalForm.valid && !decimalForm.stepMismatch && questionUi;

  const terminalProbeResponse = await fetch(new URL('/api/messages', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'SSE refresh probe after terminal question', roomId: 'army', clientMessageId: crypto.randomUUID(), attachmentIds: [] }),
  });
  if (!terminalProbeResponse.ok) throw new Error(`Terminal question probe failed: ${terminalProbeResponse.status}`);
  await cdp.wait(`document.querySelector('#messages').textContent.includes('SSE refresh probe after terminal question')`);
  const questionTerminalCleared = await cdp.evaluate(`(() => {
    const card = document.querySelector('.approval-card[data-kind="question"][data-status="answered"]');
    return Boolean(card) && !card.querySelector('.approval-question') && !card.querySelector('[data-question-field]') && !document.querySelector('.approval-card[data-kind="question"][data-status="pending"]');
  })()`);

  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Mini Fake question deadline acceptance';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('.approval-card[data-kind="question"][data-status="pending"] .question-submit')`);
  const deadlineApprovalId = await cdp.evaluate(`(() => {
    const card = document.querySelector('.approval-card[data-kind="question"][data-status="pending"]');
    card.querySelector('[name="pm_custom"]').value = 'deadline draft';
    card.querySelector('.approval-countdown').dataset.expiresAt = new Date(Date.now() - 1000).toISOString();
    return card.dataset.approvalId;
  })()`);
  await new Promise((resolveWait) => setTimeout(resolveWait, 1_500));
  const deadlineUi = await cdp.evaluate(`(() => {
    const card = document.querySelector('.approval-card[data-kind="question"][data-status="pending"]');
    if (!card) return false;
    const countdown = card.querySelector('.approval-countdown');
    const buttons = [...card.querySelectorAll('.approval-options button')];
    const fields = [...card.querySelectorAll('[data-question-field]')];
    return countdown.textContent.includes('DECISION DEADLINE PASSED') &&
      countdown.textContent.includes('AWAITING HUB') &&
      buttons.length > 0 && buttons.every((button) => button.disabled) &&
      fields.length > 0 && fields.every((field) => field.disabled) &&
      card.dataset.status === 'pending';
  })()`);
  const deadlineState = await (await fetch(new URL('/api/state', url))).json();
  const deadlineServerPending = deadlineState.approvals.find((approval) => approval.id === deadlineApprovalId)?.status === 'pending';
  const deadlineSettle = await fetch(new URL(`/api/approvals/${encodeURIComponent(deadlineApprovalId)}`, url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'decline' }),
  });
  if (!deadlineSettle.ok) throw new Error(`Deadline cleanup failed: ${deadlineSettle.status}`);
  await cdp.wait(`document.querySelector('.approval-card[data-kind="question"][data-status="declined"]') && !document.querySelector('.approval-card[data-kind="question"][data-status="pending"]')`);
  const approvalDrafts = {
    survived: questionDraftSurvived,
    terminalCleared: questionTerminalCleared,
    deadlineAwaitingHub: deadlineUi,
    deadlineServerPending,
    deadlineSettled: true,
  };

  const supervision = { executionVisible, connectivity, failureUi, retryUi, progressUi, stoppedUi, approvalUi, approvalDetails, approvalCountdown, pendingBadge, questionUi, decimalSubmission };

  await cdp.evaluate(`document.querySelector('#add-agent-button').click()`);
  await cdp.wait(`document.querySelector('#agent-dialog').open`);

  const pickerFields = [
    ["agent-workspace", "workspace"],
    ["agent-state", "state"],
    ["agent-central-workspace", "central"],
  ];
  let pickerLists = true;
  let pickerFocus = true;
  let pickerSelectedAll = true;
  for (const [fieldId, key] of pickerFields) {
    await cdp.evaluate(`document.querySelector(${JSON.stringify(`#${fieldId}`)}).value = ${JSON.stringify(pickerBases[key])}`);
    await cdp.evaluate(`document.querySelector(${JSON.stringify(`[data-directory-target="${fieldId}"]`)}).click()`);
    await cdp.wait(`document.querySelector('#directory-dialog').open && document.querySelector('#directory-path').value === ${JSON.stringify(pickerBases[key])} && [...document.querySelectorAll('#directory-list .directory-entry')].some((entry) => entry.querySelector('.directory-entry-name')?.textContent === 'child')`);
    const opened = await cdp.evaluate(`({
      path: document.querySelector('#directory-path').value,
      child: [...document.querySelectorAll('#directory-list .directory-entry')].some((entry) => entry.querySelector('.directory-entry-name')?.textContent === 'child'),
      focused: document.querySelector('#directory-dialog').contains(document.activeElement),
      fits: document.querySelector('#directory-dialog').getBoundingClientRect().right <= innerWidth && document.querySelector('#directory-dialog').getBoundingClientRect().left >= 0,
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth
    })`);
    if (!opened.path || !opened.child || !opened.fits || opened.horizontalOverflow) pickerLists = false;
    if (!opened.focused) pickerFocus = false;
    if (key === "workspace") await cdp.screenshot("directory-picker");
    await cdp.evaluate(`[...document.querySelectorAll('#directory-list .directory-entry')].find((entry) => entry.querySelector('.directory-entry-name').textContent === 'child').click()`);
    await cdp.evaluate(`document.querySelector('#directory-use').click()`);
    await cdp.wait(`!document.querySelector('#directory-dialog').open`);
    const selectedValue = await cdp.evaluate(`document.querySelector(${JSON.stringify(`#${fieldId}`)}).value`);
    if (selectedValue !== pickerSelected[key]) pickerSelectedAll = false;
  }

  // Explicit Open control: selection stays distinct from navigation, and the
  // footer control descends into the selected folder without touching Use.
  const pickerOpen = { openControl: false, disabledUntilSelection: false, selectionPreserved: false, descends: false, notNested: false, useStillWorks: false, mobileFit: false };
  if (await cdp.evaluate(`Boolean(document.querySelector('#directory-open'))`)) {
    await cdp.evaluate(`document.querySelector('#agent-workspace').value = ${JSON.stringify(pickerBases.workspace)}`);
    await cdp.evaluate(`document.querySelector('[data-directory-target="agent-workspace"]').click()`);
    await cdp.wait(`document.querySelector('#directory-dialog').open && document.querySelector('#directory-path').value === ${JSON.stringify(pickerBases.workspace)} && [...document.querySelectorAll('#directory-list .directory-entry')].some((entry) => entry.querySelector('.directory-entry-name')?.textContent === 'child')`);
    const pickerOpenInitial = await cdp.evaluate(`({
      disabled: document.querySelector('#directory-open').disabled,
      label: document.querySelector('#directory-open').textContent.trim(),
      nestedButtons: document.querySelectorAll('#directory-list button button').length,
      allUnpressed: [...document.querySelectorAll('#directory-list .directory-entry')].every((entry) => entry.getAttribute('aria-pressed') === 'false')
    })`);
    await cdp.evaluate(`[...document.querySelectorAll('#directory-list .directory-entry')].find((entry) => entry.querySelector('.directory-entry-name').textContent === 'child').click()`);
    const pickerOpenSelected = await cdp.evaluate(`(() => {
      const entries = [...document.querySelectorAll('#directory-list .directory-entry')];
      const child = entries.find((entry) => entry.querySelector('.directory-entry-name').textContent === 'child');
      return {
        enabled: !document.querySelector('#directory-open').disabled,
        pressed: child?.getAttribute('aria-pressed') === 'true',
        othersUnpressed: entries.filter((entry) => entry !== child).every((entry) => entry.getAttribute('aria-pressed') === 'false')
      };
    })()`);
    await cdp.evaluate(`document.querySelector('#directory-open').click()`);
    await cdp.wait(`document.querySelector('#directory-path').value === ${JSON.stringify(pickerSelected.workspace)}`);
    const pickerOpenDescended = await cdp.evaluate(`({
      path: document.querySelector('#directory-path').value,
      disabled: document.querySelector('#directory-open').disabled,
      upEnabled: !document.querySelector('#directory-up').disabled
    })`);
    await cdp.evaluate(`document.querySelector('#directory-up').click()`);
    await cdp.wait(`document.querySelector('#directory-path').value === ${JSON.stringify(pickerBases.workspace)} && [...document.querySelectorAll('#directory-list .directory-entry')].some((entry) => entry.querySelector('.directory-entry-name')?.textContent === 'child')`);
    const pickerOpenBack = await cdp.evaluate(`({
      path: document.querySelector('#directory-path').value,
      child: [...document.querySelectorAll('#directory-list .directory-entry')].some((entry) => entry.querySelector('.directory-entry-name')?.textContent === 'child'),
      openDisabled: document.querySelector('#directory-open').disabled
    })`);
    await cdp.evaluate(`[...document.querySelectorAll('#directory-list .directory-entry')].find((entry) => entry.querySelector('.directory-entry-name').textContent === 'child').click()`);
    await cdp.evaluate(`document.querySelector('#directory-use').click()`);
    await cdp.wait(`!document.querySelector('#directory-dialog').open`);
    const pickerOpenUsed = await cdp.evaluate(`document.querySelector('#agent-workspace').value === ${JSON.stringify(pickerSelected.workspace)}`);
    pickerOpen.openControl = pickerOpenInitial.label === 'Open';
    pickerOpen.disabledUntilSelection = pickerOpenInitial.disabled && pickerOpenSelected.enabled;
    pickerOpen.selectionPreserved = pickerOpenInitial.allUnpressed && pickerOpenSelected.pressed && pickerOpenSelected.othersUnpressed;
    pickerOpen.descends = pickerOpenDescended.path === pickerSelected.workspace && pickerOpenDescended.disabled && pickerOpenDescended.upEnabled && pickerOpenBack.path === pickerBases.workspace && pickerOpenBack.child && pickerOpenBack.openDisabled;
    pickerOpen.notNested = pickerOpenInitial.nestedButtons === 0;
    pickerOpen.useStillWorks = pickerOpenUsed;
  }

  const sentinel = join(validationState, "picker-cancel-sentinel");
  await cdp.evaluate(`document.querySelector('#agent-workspace').value = ${JSON.stringify(sentinel)}`);
  await cdp.evaluate(`document.querySelector('[data-directory-target="agent-workspace"]').click()`);
  await cdp.wait(`document.querySelector('#directory-dialog').open`);
  await cdp.evaluate(`document.querySelector('[data-directory-cancel]:not(.icon-button)').click()`);
  await cdp.wait(`!document.querySelector('#directory-dialog').open`);
  const pickerCancel = await cdp.evaluate(`document.querySelector('#agent-workspace').value === ${JSON.stringify(sentinel)}`);

  await cdp.evaluate(`document.querySelector('[data-directory-target="agent-workspace"]').click()`);
  await cdp.wait(`document.querySelector('#directory-dialog').open`);
  await cdp.evaluate(`(() => {
    document.querySelector('#directory-path').value = ${JSON.stringify(pickerBases.workspace)};
    document.querySelector('#directory-go').click();
  })()`);
  await cdp.wait(`document.querySelector('#directory-path').value === ${JSON.stringify(pickerBases.workspace)} && [...document.querySelectorAll('#directory-list .directory-entry')].some((entry) => entry.querySelector('.directory-entry-name')?.textContent === 'child')`);
  await cdp.evaluate(`document.querySelector('#directory-use').click()`);
  await cdp.wait(`!document.querySelector('#directory-dialog').open`);
  const pickerTypedGo = await cdp.evaluate(`document.querySelector('#agent-workspace').value === ${JSON.stringify(pickerBases.workspace)}`);

  // Regression: a delayed listing from a cancelled picker must not fall back
  // into a newer picker opened for another field.
  await cdp.evaluate(`(() => {
    const originalFetch = window.fetch;
    let delayed = false;
    window.__pickerDelayHit = false;
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input?.url ?? '';
      if (!delayed && url.includes('/api/fs/dirs')) {
        delayed = true;
        window.__pickerDelayHit = true;
        return new Promise((resolveRequest, rejectRequest) => {
          setTimeout(() => originalFetch.call(window, input, init).then(resolveRequest, rejectRequest), 2500);
        });
      }
      return originalFetch.call(window, input, init);
    };
    window.__restorePickerFetch = () => { window.fetch = originalFetch; };
  })()`);
  await cdp.evaluate(`document.querySelector('#agent-workspace').value = ${JSON.stringify(pickerBases.workspace)}`);
  await cdp.evaluate(`document.querySelector('[data-directory-target="agent-workspace"]').click()`);
  await cdp.wait(`document.querySelector('#directory-dialog').open && window.__pickerDelayHit === true`);
  await cdp.evaluate(`document.querySelector('[data-directory-cancel]:not(.icon-button)').click()`);
  await cdp.wait(`!document.querySelector('#directory-dialog').open`);
  await cdp.evaluate(`document.querySelector('#agent-state').value = ${JSON.stringify(pickerBases.state)}`);
  await cdp.evaluate(`document.querySelector('[data-directory-target="agent-state"]').click()`);
  await cdp.wait(`document.querySelector('#directory-dialog').open && document.querySelector('#directory-path').value === ${JSON.stringify(pickerBases.state)} && [...document.querySelectorAll('#directory-list .directory-entry')].some((entry) => entry.querySelector('.directory-entry-name')?.textContent === 'child')`);
  await cdp.evaluate(`[...document.querySelectorAll('#directory-list .directory-entry')].find((entry) => entry.querySelector('.directory-entry-name').textContent === 'child').click()`);
  await new Promise((resolveWait) => setTimeout(resolveWait, 3000));
  const pickerRace = await cdp.evaluate(`({
    open: document.querySelector('#directory-dialog').open,
    pathIntact: document.querySelector('#directory-path').value === ${JSON.stringify(pickerBases.state)},
    childSelected: [...document.querySelectorAll('#directory-list .directory-entry')].some((entry) => entry.querySelector('.directory-entry-name')?.textContent === 'child' && entry.getAttribute('aria-pressed') === 'true'),
    useEnabled: !document.querySelector('#directory-use').disabled
  })`);
  await cdp.evaluate(`document.querySelector('#directory-use').click()`);
  await cdp.wait(`!document.querySelector('#directory-dialog').open`);
  const pickerRaceApplied = await cdp.evaluate(`document.querySelector('#agent-state').value === ${JSON.stringify(pickerSelected.state)}`);
  await cdp.evaluate(`window.__restorePickerFetch()`);
  const pickerRaceSurvived = pickerRace.open && pickerRace.pathIntact && pickerRace.childSelected && pickerRace.useEnabled && pickerRaceApplied;
  const directoryPicker = { lists: pickerLists, focus: pickerFocus, selected: pickerSelectedAll, cancelPreserved: pickerCancel, typedGo: pickerTypedGo, staleResponse: pickerRaceSurvived };

  // Regression: the generated ACP workspace must compare resolved paths, not
  // raw strings. An existing agent holding the absolute form of the generated
  // relative path is server-equal and must force the "-2" suffix.
  const collisionName = "Workspace Collision Holder";
  const rootListing = await (await fetch(new URL("/api/fs/dirs?path=", url))).json();
  const collisionAbsolute = join(rootListing.path, "runtime/hub/agents/browser-helper-acp");
  let collisionAgent = null;
  let collisionCleaned = false;
  let acpWorkspace = null;
  const explicitWorkspace = 'runtime/ui-validation/explicit-acp-workspace';
  const rootLookup = {};
  let collisionFailure = null;
  try {
    const collisionResponse = await fetch(new URL("/api/agents", url), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: collisionName,
        nodeId: "mac-mini",
        transport: "local-acp",
        centralWorkspace: collisionAbsolute,
        command: process.execPath,
        args: [],
        env: {},
        color: "yellow",
        enabled: false,
      }),
    });
    if (!collisionResponse.ok) throw new Error(`Collision fixture agent failed: ${collisionResponse.status} ${await collisionResponse.text()}`);
    collisionAgent = await collisionResponse.json();
    await cdp.wait(`document.querySelectorAll('#agent-list .agent-row').length === 3 && document.querySelector('#agent-list').textContent.includes(${JSON.stringify(collisionName)})`);

    await cdp.evaluate(`(() => {
      document.querySelector('#agent-name-input').value = 'Browser Helper';
      document.querySelector('#agent-node-input').value = 'mac-mini';
      document.querySelector('#agent-transport').value = 'local-acp';
      document.querySelector('#agent-transport').dispatchEvent(new Event('change'));
      document.querySelector('#dsh-preset-button').click();
    })()`);
    const dshPreset = await cdp.evaluate(`({
      commandVisible: !document.querySelector('#harness-command-fields').hidden,
      presetVisible: !document.querySelector('#acp-preset-fields').hidden,
      commandRequired: document.querySelector('#agent-command').required,
      workspaceRequired: document.querySelector('#agent-central-workspace').required,
      commandLabel: document.querySelector('#command-label').textContent === 'Command',
      workspaceLabel: document.querySelector('#central-workspace-label').textContent === 'ACP workspace',
      command: document.querySelector('#agent-command').value,
      preview: document.querySelector('#acp-args-preview').textContent,
      envRows: [...document.querySelectorAll('#acp-env-rows .env-row')].map((row) => [...row.querySelectorAll('input')].map((input) => input.value))
    })`);
    const expectedCommand = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
    if (!dshPreset.commandVisible || !dshPreset.presetVisible || !dshPreset.commandRequired || !dshPreset.workspaceRequired || !dshPreset.commandLabel || !dshPreset.workspaceLabel || dshPreset.command !== expectedCommand || dshPreset.preview !== '3 arguments' || dshPreset.envRows.length !== 1 || dshPreset.envRows[0][0] !== 'ELECTRON_RUN_AS_NODE' || dshPreset.envRows[0][1] !== '1') {
      throw new Error(`DSH preset agent form acceptance failed: ${JSON.stringify(dshPreset)}`);
    }
    const acpWorkspaceUi = await cdp.evaluate(`(() => {
      const fields = document.querySelector('#central-workspace-fields');
      const browse = fields.querySelector('[data-directory-target="agent-central-workspace"]');
      return {
        visible: !fields.hidden,
        required: document.querySelector('#agent-central-workspace').required,
        label: document.querySelector('#central-workspace-label').textContent === 'ACP workspace',
        browseLabel: browse.getAttribute('aria-label') === 'Browse for ACP workspace',
        explicitPickerPreserved: document.querySelector('#agent-central-workspace').value === ${JSON.stringify(pickerSelected.central)},
      };
    })()`);
    acpWorkspace = acpWorkspaceUi;

    // Regression: a failed or non-absolute root lookup must not auto-fill an
    // unchecked candidate. The field stays required for manual entry and the
    // notice must not promise that the Hub will reject a duplicate.
    await cdp.evaluate(`(() => {
      window.__rootLookupNativeFetch = window.fetch;
      const originalFetch = window.__rootLookupNativeFetch;
      window.__rootLookupFailures = 0;
      window.fetch = (input, init) => {
        const raw = typeof input === 'string' ? input : input?.url ?? '';
        const requestUrl = new URL(raw, location.href);
        if (requestUrl.pathname === '/api/fs/dirs' && requestUrl.search === '?path=') {
          window.__rootLookupFailures += 1;
          return Promise.reject(new TypeError('root lookup unavailable'));
        }
        return originalFetch.call(window, input, init);
      };
      window.__restoreRootLookupFetch = () => { window.fetch = window.__rootLookupNativeFetch; };
    })()`);
    const failuresBeforeRoot = failures.length;
    await cdp.evaluate(`document.querySelector('#toast').hidden = true; document.querySelector('#toast').textContent = ''; document.querySelector('#agent-central-workspace').value = ''`);
    await cdp.evaluate(`document.querySelector('#dsh-preset-button').click()`);
    await cdp.wait(`window.__rootLookupFailures > 0`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 350));
    const rootFailure = await cdp.evaluate(`({
      value: document.querySelector('#agent-central-workspace').value,
      failures: window.__rootLookupFailures,
      required: document.querySelector('#agent-central-workspace').required,
      formValid: document.querySelector('#agent-form').checkValidity(),
      toastVisible: !document.querySelector('#toast').hidden,
      toast: document.querySelector('#toast').textContent
    })`);
    rootLookup.noAutofill = rootFailure.value === '';
    rootLookup.truthfulToast = rootFailure.toastVisible
      && rootFailure.toast.includes('cannot verify')
      && rootFailure.toast.includes('manually')
      && !rootFailure.toast.includes('will reject');
    rootLookup.required = rootFailure.required;
    rootLookup.manualEntryBlocked = !rootFailure.formValid;
    console.log(`root lookup failure value: ${JSON.stringify(rootFailure.value)}; toast: ${JSON.stringify(rootFailure.toast)}`);
    await cdp.evaluate(`document.querySelector('#agent-form').requestSubmit()`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    const blockedSubmit = await cdp.evaluate(`({
      open: document.querySelector('#agent-dialog').open,
      saveEnabled: !document.querySelector('#save-agent-button').disabled
    })`);
    rootLookup.noPartialAgent = blockedSubmit.open && blockedSubmit.saveEnabled
      && !(await (await fetch(new URL('/api/state', url))).json()).agents.some((agent) => agent.name === 'Browser Helper');

    // A non-absolute payload is the same degraded lookup, not a usable root.
    await cdp.evaluate(`(() => {
      const originalFetch = window.__rootLookupNativeFetch ?? window.fetch;
      window.__rootLookupFailures = 0;
      window.fetch = (input, init) => {
        const raw = typeof input === 'string' ? input : input?.url ?? '';
        const requestUrl = new URL(raw, location.href);
        if (requestUrl.pathname === '/api/fs/dirs' && requestUrl.search === '?path=') {
          window.__rootLookupFailures += 1;
          return Promise.resolve(new Response(JSON.stringify({ path: 'relative/root' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
        }
        return originalFetch.call(window, input, init);
      };
      window.__restoreRootLookupFetch = () => { window.fetch = window.__rootLookupNativeFetch ?? originalFetch; };
      document.querySelector('#toast').hidden = true;
      document.querySelector('#toast').textContent = '';
    })()`);
    await cdp.evaluate(`document.querySelector('#agent-central-workspace').value = ''`);
    await cdp.evaluate(`document.querySelector('#dsh-preset-button').click()`);
    await cdp.wait(`window.__rootLookupFailures > 0`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 350));
    const nonAbsolute = await cdp.evaluate(`({
      value: document.querySelector('#agent-central-workspace').value,
      toastVisible: !document.querySelector('#toast').hidden,
      toast: document.querySelector('#toast').textContent
    })`);
    rootLookup.nonAbsoluteNoAutofill = nonAbsolute.value === ''
      && nonAbsolute.toastVisible
      && nonAbsolute.toast.includes('cannot verify')
      && nonAbsolute.toast.includes('manually');
    rootLookup.noUnhandledRejection = failures.length === failuresBeforeRoot;
    await cdp.evaluate(`window.__restoreRootLookupFetch()`);

    await cdp.evaluate(`document.querySelector('#agent-central-workspace').value = ''`);
    await cdp.evaluate(`document.querySelector('#dsh-preset-button').click()`);
    await cdp.wait(`document.querySelector('#agent-central-workspace').value === 'runtime/hub/agents/browser-helper-2-acp'`);
    rootLookup.recovered = true;

    const generatedCentral = await cdp.evaluate(`document.querySelector('#agent-central-workspace').value`);
    await cdp.evaluate(`document.querySelector('#agent-central-workspace').value = ''`);
    await cdp.evaluate(`document.querySelector('#dsh-preset-button').click()`);
    await cdp.wait(`document.querySelector('#agent-central-workspace').value === ${JSON.stringify(generatedCentral)}`);
    const regeneratedCentral = await cdp.evaluate(`document.querySelector('#agent-central-workspace').value`);
    const centralState = await (await fetch(new URL('/api/state', url))).json();
    acpWorkspace.generated = /^runtime\/hub\/agents\/[a-z0-9-]+-acp$/.test(generatedCentral);
    acpWorkspace.deterministic = regeneratedCentral === generatedCentral;
    acpWorkspace.collisionSuffixed = generatedCentral === 'runtime/hub/agents/browser-helper-2-acp';
    console.log(`collision candidate: ${generatedCentral} (fixture ${collisionAbsolute})`);
    acpWorkspace.unique = !centralState.agents.some((agent) => agent.centralWorkspace === generatedCentral);
    acpWorkspace.saveReady = await cdp.evaluate(`document.querySelector('#agent-form').checkValidity() && !document.querySelector('#save-agent-button').disabled`);
    await cdp.evaluate(`document.querySelector('#agent-central-workspace').value = ${JSON.stringify(explicitWorkspace)}`);
    await cdp.evaluate(`document.querySelector('#dsh-preset-button').click()`);
    acpWorkspace.explicitPreserved = await cdp.evaluate(`document.querySelector('#agent-central-workspace').value === ${JSON.stringify(explicitWorkspace)}`);
  } catch (error) {
    collisionFailure = error;
  }
  await cleanupAfter(collisionFailure, async () => {
    await cdp.evaluate(`(() => { if (window.__restoreRootLookupFetch) window.__restoreRootLookupFetch(); })()`);
    if (collisionAgent) {
      const collisionDelete = await fetch(new URL(`/api/agents/${encodeURIComponent(collisionAgent.id)}`, url), { method: "DELETE" });
      if (!collisionDelete.ok) throw new Error(`Collision fixture cleanup failed: ${collisionDelete.status} ${await collisionDelete.text()}`);
      await cdp.wait(`document.querySelectorAll('#agent-list .agent-row').length === 2 && !document.querySelector('#agent-list').textContent.includes(${JSON.stringify(collisionName)})`);
      collisionCleaned = true;
    }
  });
  acpWorkspace.collisionCleaned = collisionCleaned;
  await cdp.evaluate(`(() => {
    document.querySelector('#agent-transport').value = 'local-fake';
    document.querySelector('#agent-transport').dispatchEvent(new Event('change'));
  })()`);
  acpWorkspace.hiddenForLocalFake = await cdp.evaluate(`document.querySelector('#central-workspace-fields').hidden && getComputedStyle(document.querySelector('#central-workspace-fields')).display === 'none' && !document.querySelector('#agent-central-workspace').required`);
  await cdp.evaluate(`(() => {
    document.querySelector('#agent-transport').value = 'remote-acp';
    document.querySelector('#agent-transport').dispatchEvent(new Event('change'));
  })()`);
  acpWorkspace.remoteVisible = await cdp.evaluate(`!document.querySelector('#central-workspace-fields').hidden && document.querySelector('#agent-central-workspace').required && document.querySelector('#central-workspace-label').textContent === 'ACP workspace' && document.querySelector('#agent-config').required`);
  await cdp.evaluate(`(() => {
    document.querySelector('#agent-transport').value = 'local-acp';
    document.querySelector('#agent-transport').dispatchEvent(new Event('change'));
  })()`);
  acpWorkspace.acpVisibleAfterToggle = await cdp.evaluate(`!document.querySelector('#central-workspace-fields').hidden && document.querySelector('#agent-central-workspace').required && document.querySelector('#agent-central-workspace').value === ${JSON.stringify(explicitWorkspace)}`);
  await cdp.evaluate(`(() => {
    document.querySelector('#agent-acp-args').value = '"quoted value" --flag';
    document.querySelector('#agent-acp-args').dispatchEvent(new Event('input'));
  })()`);
  const customAcpForm = await cdp.evaluate(`({
    argsVisible: !document.querySelector('#acp-args-fields').hidden,
    envVisible: !document.querySelector('#acp-env-fields').hidden,
    commandLabel: document.querySelector('#command-label').textContent === 'Command',
    workspaceLabel: document.querySelector('#central-workspace-label').textContent === 'ACP workspace',
    preview: document.querySelector('#acp-args-preview').textContent,
    envRows: document.querySelectorAll('#acp-env-rows .env-row').length
  })`);
  if (!customAcpForm.argsVisible || !customAcpForm.envVisible || !customAcpForm.commandLabel || !customAcpForm.workspaceLabel || customAcpForm.preview !== '2 arguments' || customAcpForm.envRows !== 1) {
    throw new Error(`Custom ACP agent form acceptance failed: ${JSON.stringify(customAcpForm)}`);
  }
  await cdp.evaluate(`document.querySelector('#agent-dialog').close()`);
  const presetConversion = {};
  let registered = false;
  let storedFallback = null;
  let storedExplicit = null;
  let disabled = false;
  let removed = false;
  const disabledHealth = { hidden: false, enabledShown: false };
  const localFakeCentral = {};
  let lifecycleFailure = null;
  try {
    await cdp.evaluate(`document.querySelector('#add-agent-button').click()`);
    await cdp.wait(`document.querySelector('#agent-dialog').open`);
    const localFakeBlank = await cdp.evaluate(`({
      hidden: document.querySelector('#central-workspace-fields').hidden,
      value: document.querySelector('#agent-central-workspace').value,
      required: document.querySelector('#agent-central-workspace').required
    })`);
    await cdp.evaluate(`(() => {
      document.querySelector('#agent-name-input').value = 'Browser Helper';
      document.querySelector('#agent-node-input').value = 'mac-mini';
      document.querySelector('#agent-transport').value = 'local-fake';
      document.querySelector('#agent-transport').dispatchEvent(new Event('change'));
      document.querySelector('#agent-workspace').value = ${JSON.stringify(pickerSelected.workspace)};
      document.querySelector('#agent-state').value = ${JSON.stringify(pickerSelected.state)};
    })()`);
    await cdp.screenshot("agent-dialog");
    await cdp.evaluate(`document.querySelector('#agent-form').requestSubmit()`);
    await cdp.wait(`document.querySelectorAll('#agent-list .agent-row').length === 3 && !document.querySelector('#agent-dialog').open`);
    registered = await cdp.evaluate(`document.querySelector('#agent-list').textContent.includes('Browser Helper')`);
    const fallbackState = await (await fetch(new URL('/api/state', url))).json();
    storedFallback = fallbackState.agents.find((agent) => agent.name === 'Browser Helper')?.centralWorkspace ?? null;

    // Regression: converting a saved local-fake fallback to ACP must treat the
    // stored fallback as an auto value and generate a per-agent path. Explicit
    // typed and picker-selected values must still win.
    await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Browser Helper')).querySelector('.agent-edit').click()`);
    await cdp.wait(`document.querySelector('#agent-dialog').open && document.querySelector('#agent-transport').value === 'local-fake'`);
    await cdp.evaluate(`(() => {
      document.querySelector('#toast').hidden = true;
      document.querySelector('#toast').textContent = '';
      document.querySelector('#agent-transport').value = 'local-acp';
      document.querySelector('#agent-transport').dispatchEvent(new Event('change'));
      document.querySelector('#dsh-preset-button').click();
    })()`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 600));
    const conversionValue = await cdp.evaluate(`document.querySelector('#agent-central-workspace').value`);
    const conversionToast = await cdp.evaluate(`({ visible: !document.querySelector('#toast').hidden, text: document.querySelector('#toast').textContent })`);
    console.log(`preset conversion value: ${JSON.stringify(conversionValue)}; toast: ${JSON.stringify(conversionToast)}`);
    presetConversion.generated = conversionValue === 'runtime/hub/agents/browser-helper-acp';
    presetConversion.replacedNotice = conversionToast.visible
      && conversionToast.text.includes('Preset replaced the ACP workspace')
      && conversionToast.text.includes(storedFallback)
      && conversionToast.text.includes(conversionValue);
    presetConversion.generatedUnique = !(await (await fetch(new URL('/api/state', url))).json()).agents.some((agent) => agent.centralWorkspace === 'runtime/hub/agents/browser-helper-acp');

    const typedConversion = 'runtime/ui-validation/browser-helper-typed-acp';
    await cdp.evaluate(`(() => {
      const field = document.querySelector('#agent-central-workspace');
      field.value = ${JSON.stringify(typedConversion)};
      field.dispatchEvent(new Event('input'));
      document.querySelector('#dsh-preset-button').click();
    })()`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    presetConversion.typedPreserved = await cdp.evaluate(`document.querySelector('#agent-central-workspace').value === ${JSON.stringify(typedConversion)}`);

    await cdp.evaluate(`(() => {
      const field = document.querySelector('#agent-central-workspace');
      field.value = '';
      field.dispatchEvent(new Event('input'));
      document.querySelector('[data-directory-target="agent-central-workspace"]').click();
    })()`);
    await cdp.wait(`document.querySelector('#directory-dialog').open`);
    await cdp.evaluate(`(() => {
      document.querySelector('#directory-path').value = ${JSON.stringify(pickerBases.central)};
      document.querySelector('#directory-go').click();
    })()`);
    await cdp.wait(`document.querySelector('#directory-path').value === ${JSON.stringify(pickerBases.central)} && [...document.querySelectorAll('#directory-list .directory-entry')].some((entry) => entry.querySelector('.directory-entry-name')?.textContent === 'child')`);
    await cdp.evaluate(`[...document.querySelectorAll('#directory-list .directory-entry')].find((entry) => entry.querySelector('.directory-entry-name').textContent === 'child').click()`);
    await cdp.evaluate(`document.querySelector('#directory-use').click()`);
    await cdp.wait(`!document.querySelector('#directory-dialog').open`);
    await cdp.evaluate(`document.querySelector('#dsh-preset-button').click()`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    presetConversion.pickerPreserved = await cdp.evaluate(`document.querySelector('#agent-central-workspace').value === ${JSON.stringify(pickerSelected.central)}`);
    await cdp.evaluate(`document.querySelector('#agent-dialog').close()`);

    const explicitCentral = 'runtime/ui-validation/browser-helper-explicit-central';
    await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Browser Helper')).querySelector('.agent-edit').click()`);
    await cdp.wait(`document.querySelector('#agent-dialog').open`);
    await cdp.evaluate(`document.querySelector('#agent-central-workspace').value = ${JSON.stringify(explicitCentral)}; document.querySelector('#agent-form').requestSubmit()`);
    await cdp.wait(`!document.querySelector('#agent-dialog').open`);
    const explicitState = await (await fetch(new URL('/api/state', url))).json();
    storedExplicit = explicitState.agents.find((agent) => agent.name === 'Browser Helper')?.centralWorkspace ?? null;
    localFakeCentral.blankHidden = localFakeBlank.hidden && localFakeBlank.value === '' && !localFakeBlank.required;
    localFakeCentral.fallback = storedFallback === 'runtime/hub/central';
    localFakeCentral.explicit = storedExplicit === explicitCentral;
    console.log(`local-fake stored central: ${JSON.stringify({ fallback: storedFallback, explicit: storedExplicit })}`);

    await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Browser Helper')).querySelector('.agent-edit').click()`);
    await cdp.wait(`document.querySelector('#agent-dialog').open`);
    await cdp.evaluate(`(() => {
      document.querySelector('#agent-name-input').value = 'Browser Helper Pro';
      document.querySelector('#agent-enabled').checked = false;
      document.querySelector('#agent-form').requestSubmit();
    })()`);
    await cdp.wait(`document.querySelector('#agent-list').textContent.includes('DISABLED')`);
    disabled = await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Browser Helper Pro')).querySelector('.agent-address').disabled`);
    await stateUntil(url, (snapshot) => {
      const disabledAgent = snapshot.agents.find((agent) => agent.name === 'Browser Helper Pro');
      const enabledAgent = snapshot.agents.find((agent) => agent.name === 'Mini Fake');
      return Boolean(disabledAgent && !disabledAgent.enabled && disabledAgent.health?.checkedAt && enabledAgent?.enabled && enabledAgent.health?.checkedAt);
    });
    const disabledHealthUi = await cdp.evaluate(`(() => {
      const findRow = (name) => [...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes(name));
      return {
        disabledChecked: Boolean(findRow('Browser Helper Pro')?.querySelector('.agent-health-checked')),
        enabledChecked: findRow('Mini Fake')?.querySelector('.agent-health-checked')?.textContent ?? ''
      };
    })()`);
    disabledHealth.hidden = !disabledHealthUi.disabledChecked;
    disabledHealth.enabledShown = disabledHealthUi.enabledChecked.startsWith('LAST CHECK · ');

    await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Browser Helper Pro')).querySelector('.agent-edit').click()`);
    await cdp.evaluate(`(() => {
      document.querySelector('#agent-enabled').checked = true;
      document.querySelector('#agent-form').requestSubmit();
    })()`);
    await cdp.wait(`!document.querySelector('#agent-list').textContent.includes('DISABLED') && !document.querySelector('#agent-dialog').open`);
    await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Browser Helper Pro')).querySelector('.agent-edit').click()`);
    await cdp.evaluate(`window.confirm = () => true; document.querySelector('#remove-agent-button').click()`);
    await cdp.wait(`document.querySelectorAll('#agent-list .agent-row').length === 2 && !document.querySelector('#agent-dialog').open`);
    removed = await cdp.evaluate(`!document.querySelector('#agent-list').textContent.includes('Browser Helper')`);
  } catch (error) {
    lifecycleFailure = error;
  }
  await cleanupAfter(lifecycleFailure, async () => {
    const latest = await (await fetch(new URL('/api/state', url))).json();
    const leftovers = latest.agents.filter((agent) => agent.name === 'Browser Helper' || agent.name === 'Browser Helper Pro');
    for (const agent of leftovers) {
      const response = await fetch(new URL(`/api/agents/${encodeURIComponent(agent.id)}`, url), { method: 'DELETE' });
      if (!response.ok && response.status !== 404) throw new Error(`Agent lifecycle cleanup failed: ${response.status} ${await response.text()}`);
    }
  });

  // Regression: whitespace-only ACP workspaces on the remote and local ACP
  // transports must be stopped in the browser before the API call. Explicit
  // values, including values on existing agents, must survive untouched.
  const centralValidation = {};
  const remoteCentral = 'runtime/ui-validation/remote-central-agent';
  let remoteAgent = null;
  let remoteFailure = null;
  try {
    await cdp.evaluate(`document.querySelector('#add-agent-button').click()`);
    await cdp.wait(`document.querySelector('#agent-dialog').open`);
    await cdp.evaluate(`(() => {
      document.querySelector('#agent-name-input').value = 'Remote Central';
      document.querySelector('#agent-node-input').value = 'mac-mini';
      document.querySelector('#agent-transport').value = 'remote-acp';
      document.querySelector('#agent-transport').dispatchEvent(new Event('change'));
      document.querySelector('#agent-config').value = 'runtime/ui-validation/remote-connector.json';
      const central = document.querySelector('#agent-central-workspace');
      central.value = ${JSON.stringify(remoteCentral)};
      central.dispatchEvent(new Event('input'));
      document.querySelector('#agent-form').requestSubmit();
    })()`);
    await cdp.wait(`document.querySelectorAll('#agent-list .agent-row').length === 3 && !document.querySelector('#agent-dialog').open`);
    const remoteState = await (await fetch(new URL('/api/state', url))).json();
    remoteAgent = remoteState.agents.find((agent) => agent.name === 'Remote Central') ?? null;
    if (!remoteAgent) throw new Error('Remote ACP fixture was not created');
    centralValidation.explicitRemotePreserved = remoteAgent.centralWorkspace === remoteCentral;

    await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Remote Central')).querySelector('.agent-edit').click()`);
    await cdp.wait(`document.querySelector('#agent-dialog').open`);
    await cdp.evaluate(`document.querySelector('#dsh-preset-button').click()`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    presetConversion.remoteExistingPreserved = await cdp.evaluate(`document.querySelector('#agent-central-workspace').value === ${JSON.stringify(remoteCentral)}`);

    await cdp.evaluate(`(() => {
      const transport = document.querySelector('#agent-transport');
      transport.value = 'remote-acp';
      transport.dispatchEvent(new Event('change'));
    })()`);
    await cdp.evaluate(`(() => {
      document.querySelector('#toast').hidden = true;
      document.querySelector('#toast').textContent = '';
      const originalFetch = window.fetch;
      window.__agentWrites = 0;
      window.fetch = (input, init) => {
        const raw = typeof input === 'string' ? input : input?.url ?? '';
        const requestUrl = new URL(raw, location.href);
        if (requestUrl.pathname === '/api/agents' && (init?.method ?? 'GET').toUpperCase() !== 'GET') window.__agentWrites += 1;
        return originalFetch.call(window, input, init);
      };
      window.__restoreAgentFetch = () => { window.fetch = originalFetch; };
      const central = document.querySelector('#agent-central-workspace');
      central.value = '   ';
      central.dispatchEvent(new Event('input'));
      document.querySelector('#agent-form').requestSubmit();
    })()`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    const remoteWhitespaceUi = await cdp.evaluate(`({
      open: document.querySelector('#agent-dialog').open,
      validation: document.querySelector('#agent-central-workspace').validationMessage,
      toastVisible: !document.querySelector('#toast').hidden,
      toast: document.querySelector('#toast').textContent,
      writes: window.__agentWrites
    })`);
    const remoteWhitespaceState = await (await fetch(new URL('/api/state', url))).json();
    const remoteAfterWhitespace = remoteWhitespaceState.agents.find((agent) => agent.name === 'Remote Central') ?? null;
    console.log(`remote whitespace stored central: ${JSON.stringify(remoteAfterWhitespace?.centralWorkspace ?? null)}`);
    centralValidation.remoteWhitespaceBlocked = remoteWhitespaceUi.open
      && remoteWhitespaceUi.validation === 'ACP workspace cannot be blank.'
      && remoteWhitespaceUi.toastVisible
      && remoteWhitespaceUi.toast.includes('ACP workspace cannot be blank.')
      && remoteWhitespaceUi.writes === 0
      && remoteAfterWhitespace?.centralWorkspace === remoteCentral;
  } catch (error) {
    remoteFailure = error;
  }
  await cleanupAfter(remoteFailure, async () => {
    await cdp.evaluate(`(() => { if (window.__restoreAgentFetch) window.__restoreAgentFetch(); })()`);
    await cdp.evaluate(`if (document.querySelector('#agent-dialog').open) document.querySelector('#agent-dialog').close()`);
    if (remoteAgent?.id) {
      const remoteDelete = await fetch(new URL(`/api/agents/${encodeURIComponent(remoteAgent.id)}`, url), { method: 'DELETE' });
      if (!remoteDelete.ok && remoteDelete.status !== 404) throw new Error(`Remote fixture cleanup failed: ${remoteDelete.status} ${await remoteDelete.text()}`);
      await cdp.wait(`document.querySelectorAll('#agent-list .agent-row').length === 2`);
    }
  });

  let localWhitespaceFailure = null;
  try {
    await cdp.evaluate(`document.querySelector('#add-agent-button').click()`);
    await cdp.wait(`document.querySelector('#agent-dialog').open`);
    await cdp.evaluate(`(() => {
      document.querySelector('#agent-name-input').value = 'Local Whitespace';
      document.querySelector('#agent-node-input').value = 'mac-mini';
      document.querySelector('#agent-transport').value = 'local-acp';
      document.querySelector('#agent-transport').dispatchEvent(new Event('change'));
      document.querySelector('#agent-command').value = ${JSON.stringify(process.execPath)};
      document.querySelector('#toast').hidden = true;
      document.querySelector('#toast').textContent = '';
      const originalFetch = window.fetch;
      window.__agentWrites = 0;
      window.fetch = (input, init) => {
        const raw = typeof input === 'string' ? input : input?.url ?? '';
        const requestUrl = new URL(raw, location.href);
        if (requestUrl.pathname === '/api/agents' && (init?.method ?? 'GET').toUpperCase() !== 'GET') window.__agentWrites += 1;
        return originalFetch.call(window, input, init);
      };
      window.__restoreAgentFetch = () => { window.fetch = originalFetch; };
      const central = document.querySelector('#agent-central-workspace');
      central.value = '   ';
      central.dispatchEvent(new Event('input'));
      document.querySelector('#agent-form').requestSubmit();
    })()`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 400));
    const localWhitespaceUi = await cdp.evaluate(`({
      open: document.querySelector('#agent-dialog').open,
      validation: document.querySelector('#agent-central-workspace').validationMessage,
      toastVisible: !document.querySelector('#toast').hidden,
      toast: document.querySelector('#toast').textContent,
      writes: window.__agentWrites
    })`);
    const localWhitespaceState = await (await fetch(new URL('/api/state', url))).json();
    console.log(`local whitespace writes: ${localWhitespaceUi.writes}; validation: ${JSON.stringify(localWhitespaceUi.validation)}`);
    centralValidation.localAcpWhitespaceBlocked = localWhitespaceUi.open
      && localWhitespaceUi.validation === 'ACP workspace cannot be blank.'
      && localWhitespaceUi.toastVisible
      && localWhitespaceUi.toast.includes('ACP workspace cannot be blank.')
      && localWhitespaceUi.writes === 0
      && !localWhitespaceState.agents.some((agent) => agent.name === 'Local Whitespace');
  } catch (error) {
    localWhitespaceFailure = error;
  }
  await cleanupAfter(localWhitespaceFailure, async () => {
    await cdp.evaluate(`(() => { if (window.__restoreAgentFetch) window.__restoreAgentFetch(); })()`);
    await cdp.evaluate(`if (document.querySelector('#agent-dialog').open) document.querySelector('#agent-dialog').close()`);
  });

  const selfName = 'Self Collision';
  const selfCentral = 'runtime/hub/agents/self-collision-acp';
  let selfAgent = null;
  let selfFailure = null;
  try {
    const selfResponse = await fetch(new URL('/api/agents', url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: selfName,
        nodeId: 'mac-mini',
        transport: 'local-acp',
        centralWorkspace: selfCentral,
        command: process.execPath,
        args: [],
        env: {},
        color: 'yellow',
        enabled: false,
      }),
    });
    if (!selfResponse.ok) throw new Error(`Self-collision fixture failed: ${selfResponse.status} ${await selfResponse.text()}`);
    selfAgent = await selfResponse.json();
    await cdp.wait(`document.querySelectorAll('#agent-list .agent-row').length === 3 && document.querySelector('#agent-list').textContent.includes(${JSON.stringify(selfName)})`);
    await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes(${JSON.stringify(selfName)})).querySelector('.agent-edit').click()`);
    await cdp.wait(`document.querySelector('#agent-dialog').open`);
    await cdp.evaluate(`(() => {
      const central = document.querySelector('#agent-central-workspace');
      central.value = '';
      central.dispatchEvent(new Event('input'));
      document.querySelector('#dsh-preset-button').click();
    })()`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 600));
    const selfValue = await cdp.evaluate(`document.querySelector('#agent-central-workspace').value`);
    presetConversion.selfExcluded = selfValue === selfCentral;
    await cdp.evaluate(`document.querySelector('#agent-dialog').close()`);
  } catch (error) {
    selfFailure = error;
  }
  await cleanupAfter(selfFailure, async () => {
    if (selfAgent) {
      const selfDelete = await fetch(new URL(`/api/agents/${encodeURIComponent(selfAgent.id)}`, url), { method: 'DELETE' });
      if (!selfDelete.ok && selfDelete.status !== 404) throw new Error(`Self-collision cleanup failed: ${selfDelete.status} ${await selfDelete.text()}`);
      await cdp.wait(`document.querySelectorAll('#agent-list .agent-row').length === 2`);
    }
  });

  const customHarness = resolve(root, "connectors/remote-acp/fake-harness.mjs");
  const customWorkspace = resolve(root, "runtime/ui-validation/custom-workspace");
  await cdp.evaluate(`document.querySelector('#add-agent-button').click()`);
  await cdp.wait(`document.querySelector('#agent-dialog').open`);
  await cdp.evaluate(`(() => {
    document.querySelector('#agent-name-input').value = 'Custom UI';
    document.querySelector('#agent-node-input').value = 'mac-mini';
    document.querySelector('#agent-transport').value = 'local-acp';
    document.querySelector('#agent-transport').dispatchEvent(new Event('change'));
    document.querySelector('#agent-command').value = ${JSON.stringify(process.execPath)};
    document.querySelector('#agent-acp-args').value = ${JSON.stringify(`"${customHarness}"`)};
    document.querySelector('#agent-central-workspace').value = ${JSON.stringify(customWorkspace)};
    const env = ${JSON.stringify({
      QENBET_NODE_ID: "mac-mini",
      QENBET_AGENT_TITLE: "Custom UI",
      QENBET_WORKSPACE: customWorkspace,
      QENBET_STATE_ROOT: resolve(root, "runtime/ui-validation/custom-state"),
    })};
    for (const [name, value] of Object.entries(env)) {
      document.querySelector('#acp-env-add').click();
      const inputs = document.querySelectorAll('#acp-env-rows .env-row:last-child input');
      inputs[0].value = name;
      inputs[1].value = value;
    }
    document.querySelector('#agent-form').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelectorAll('#agent-list .agent-row').length === 3 && !document.querySelector('#agent-dialog').open`);
  await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Custom UI')).querySelector('.agent-test').click()`);
  await cdp.wait(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Custom UI')).textContent.includes('AVAILABLE')`);
  const customAgent = await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Custom UI')).textContent.includes('custom-acp')`);
  await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Custom UI')).querySelector('.agent-edit').click()`);
  await cdp.wait(`document.querySelector('#agent-dialog').open`);
  await cdp.evaluate(`document.querySelector('#dsh-preset-button').click()`);
  await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  presetConversion.localAcpExistingPreserved = await cdp.evaluate(`document.querySelector('#agent-central-workspace').value === ${JSON.stringify(customWorkspace)}`);

  await cdp.evaluate(`(() => {
    document.querySelector('#toast').hidden = true;
    document.querySelector('#toast').textContent = '';
    const originalFetch = window.fetch;
    window.__agentWrites = 0;
    window.fetch = (input, init) => {
      const raw = typeof input === 'string' ? input : input?.url ?? '';
      const requestUrl = new URL(raw, location.href);
      if (requestUrl.pathname === '/api/agents' && (init?.method ?? 'GET').toUpperCase() !== 'GET') window.__agentWrites += 1;
      return originalFetch.call(window, input, init);
    };
    window.__restoreAgentFetch = () => { window.fetch = originalFetch; };
    const central = document.querySelector('#agent-central-workspace');
    central.value = '   ';
    central.dispatchEvent(new Event('input'));
    document.querySelector('#agent-form').requestSubmit();
  })()`);
  await new Promise((resolveWait) => setTimeout(resolveWait, 400));
  const customWhitespaceUi = await cdp.evaluate(`({
    open: document.querySelector('#agent-dialog').open,
    validation: document.querySelector('#agent-central-workspace').validationMessage,
    toastVisible: !document.querySelector('#toast').hidden,
    toast: document.querySelector('#toast').textContent,
    writes: window.__agentWrites
  })`);
  const customWhitespaceState = await (await fetch(new URL('/api/state', url))).json();
  const customAfterWhitespace = customWhitespaceState.agents.find((agent) => agent.name === 'Custom UI') ?? null;
  console.log(`local existing stored central: ${JSON.stringify(customAfterWhitespace?.centralWorkspace ?? null)}`);
  centralValidation.localAcpExistingPreserved = customWhitespaceUi.open
    && customWhitespaceUi.validation === 'ACP workspace cannot be blank.'
    && customWhitespaceUi.toastVisible
    && customWhitespaceUi.toast.includes('ACP workspace cannot be blank.')
    && customWhitespaceUi.writes === 0
    && customAfterWhitespace?.centralWorkspace === customWorkspace;
  await cdp.evaluate(`window.__restoreAgentFetch()`);
  if (!customWhitespaceUi.open) {
    await cdp.evaluate(`[...document.querySelectorAll('.agent-row')].find((row) => row.textContent.includes('Custom UI')).querySelector('.agent-edit').click()`);
    await cdp.wait(`document.querySelector('#agent-dialog').open`);
  }
  await cdp.evaluate(`window.confirm = () => true; document.querySelector('#remove-agent-button').click()`);
  await cdp.wait(`document.querySelectorAll('#agent-list .agent-row').length === 2 && !document.querySelector('#agent-dialog').open`);

  const purposeVisibility = {};
  await cdp.evaluate(`document.querySelector('#add-room-button').click()`);
  await cdp.wait(`document.querySelector('#room-dialog').open`);
  await cdp.evaluate(`(() => {
    document.querySelector('#room-name-input').value = 'Browser Ops';
    document.querySelector('#room-purpose-input').value = 'Mini-only browser acceptance';
    for (const checkbox of document.querySelectorAll('#room-member-options input')) checkbox.checked = checkbox.value === 'mini-fake';
    document.querySelector('#room-form').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('#room-name').textContent === 'Browser Ops' && !document.querySelector('#room-dialog').open`);
  const roomScoped = await cdp.evaluate(`({
    rooms: document.querySelectorAll('#room-list .room-row').length,
    mini: document.querySelector('#mention-row').textContent.includes('@Mini Fake'),
    dellExcluded: !document.querySelector('#mention-row').textContent.includes('@Dell Fake')
  })`);
  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@everyone room browser acceptance';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('#messages').textContent.includes('Received: @everyone room browser acceptance')`);
  const roomReply = await cdp.evaluate(`document.querySelector('#messages').textContent.includes('MAC-MINI') && !document.querySelector('#messages').textContent.includes('DEMO-DELL')`);
  await cdp.screenshot("desktop-room");

  const opsDraftText = "Ops draft line one\nline two\nline three\nline four";
  const opsDraft = await cdp.evaluate(`(() => {
    const input = document.querySelector('#message-input');
    input.value = ${JSON.stringify(opsDraftText)};
    input.dispatchEvent(new Event('input'));
    return { value: input.value, height: input.style.height };
  })()`);
  await cdp.evaluate(`[...document.querySelectorAll('#room-list .room-row')].find((row) => row.textContent.includes('Army')).click()`);
  await cdp.wait(`document.querySelector('#room-name').textContent === 'Army'`);
  const armyDraftIsolated = await cdp.evaluate(`document.querySelector('#message-input').value === '' && !document.querySelector('#messages').textContent.includes('Ops draft line one')`);
  await cdp.evaluate(`(() => {
    const input = document.querySelector('#message-input');
    input.value = 'Army draft only';
    input.dispatchEvent(new Event('input'));
  })()`);
  await cdp.evaluate(`[...document.querySelectorAll('#room-list .room-row')].find((row) => row.textContent.includes('Browser Ops')).click()`);
  await cdp.wait(`document.querySelector('#room-name').textContent === 'Browser Ops'`);
  const opsDraftRestored = await cdp.evaluate(`(() => {
    const input = document.querySelector('#message-input');
    return input.value === ${JSON.stringify(opsDraftText)} && input.style.height === ${JSON.stringify(opsDraft.height)};
  })()`);
  await cdp.evaluate(`[...document.querySelectorAll('#room-list .room-row')].find((row) => row.textContent.includes('Army')).click()`);
  await cdp.wait(`document.querySelector('#room-name').textContent === 'Army'`);
  const armyDraftRestored = await cdp.evaluate(`document.querySelector('#message-input').value === 'Army draft only'`);
  await cdp.evaluate(`[...document.querySelectorAll('#room-list .room-row')].find((row) => row.textContent.includes('Browser Ops')).click()`);
  await cdp.wait(`document.querySelector('#room-name').textContent === 'Browser Ops'`);
  const opsDraftStillThere = await cdp.evaluate(`document.querySelector('#message-input').value === ${JSON.stringify(opsDraftText)}`);
  await cdp.evaluate(`document.querySelector('#composer').requestSubmit()`);
  await cdp.wait(`document.querySelector('#messages').textContent.includes('Ops draft line one')`);
  const sentDraftCleared = await cdp.evaluate(`document.querySelector('#message-input').value === ''`);
  await cdp.evaluate(`[...document.querySelectorAll('#room-list .room-row')].find((row) => row.textContent.includes('Army')).click()`);
  await cdp.wait(`document.querySelector('#room-name').textContent === 'Army'`);
  const noCrossRoomSend = await cdp.evaluate(`document.querySelector('#message-input').value === 'Army draft only' && !document.querySelector('#messages').textContent.includes('Ops draft line one')`);
  await cdp.evaluate(`[...document.querySelectorAll('#room-list .room-row')].find((row) => row.textContent.includes('Browser Ops')).click()`);
  await cdp.wait(`document.querySelector('#room-name').textContent === 'Browser Ops'`);
  await cdp.evaluate(`(() => {
    const input = document.querySelector('#message-input');
    input.value = 'Ops doomed draft';
    input.dispatchEvent(new Event('input'));
  })()`);
  const roomDrafts = {
    isolated: armyDraftIsolated,
    opsRestored: opsDraftRestored,
    armyRestored: armyDraftRestored,
    opsStillThere: opsDraftStillThere,
    clearedAfterSend: sentDraftCleared,
    noCrossRoomSend,
    deletedRestored: false,
  };

  await cdp.evaluate(`document.querySelector('#edit-room-button').click()`);
  await cdp.wait(`document.querySelector('#room-dialog').open`);
  await cdp.evaluate(`(() => {
    document.querySelector('#room-name-input').value = 'Browser Ops Pro';
    document.querySelector('#room-purpose-input').value = 'Edited room lifecycle acceptance';
    for (const checkbox of document.querySelectorAll('#room-member-options input')) checkbox.checked = true;
    document.querySelector('#room-form').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('#room-name').textContent === 'Browser Ops Pro' && !document.querySelector('#room-dialog').open`);
  await cdp.evaluate(`document.querySelector('#edit-room-button').click()`);
  await cdp.wait(`document.querySelector('#room-dialog').open`);
  const roomEdited = await cdp.evaluate(`document.querySelector('#room-name').textContent === 'Browser Ops Pro' && document.querySelector('#room-purpose-input').value === 'Edited room lifecycle acceptance' && document.querySelector('#mention-row').textContent.includes('@Dell Fake')`);
  purposeVisibility.roomEdited = await cdp.evaluate(`document.querySelector('#room-purpose-text')?.textContent === 'Edited room lifecycle acceptance'`);
  await cdp.evaluate(`document.querySelector('#delete-room-button').click()`);
  await cdp.wait(`document.querySelector('#room-name').textContent === 'Army' && document.querySelectorAll('#room-list .room-row').length === 1 && !document.querySelector('#room-dialog').open`);
  const roomDeleted = await cdp.evaluate(`document.querySelectorAll('#room-list .room-row').length === 1 && document.querySelector('#room-name').textContent === 'Army'`);
  roomDrafts.deletedRestored = await cdp.evaluate(`document.querySelector('#message-input').value === 'Army draft only'`);
  await cdp.evaluate(`document.querySelector('#edit-room-button').click()`);
  await cdp.wait(`document.querySelector('#room-dialog').open`);
  const armyProtected = await cdp.evaluate(`document.querySelector('#room-name-input').disabled && document.querySelector('#delete-room-button').hidden && [...document.querySelectorAll('#room-member-options input')].every((input) => input.disabled)`);
  const roomLifecycle = { roomEdited, roomDeleted, armyProtected };
  await cdp.evaluate(`document.querySelector('[data-dialog-close="room-dialog"]').click()`);

  await cdp.evaluate(`document.querySelector('#add-team-button').click()`);
  await cdp.wait(`document.querySelector('#team-dialog').open`);
  await cdp.evaluate(`(() => {
    document.querySelector('#team-name-input').value = 'Browser Team';
    document.querySelector('#team-purpose-input').value = 'Browser team acceptance';
    document.querySelector('#team-lead-select').value = 'mini-fake';
    document.querySelector('#team-lead-select').dispatchEvent(new Event('change'));
    for (const checkbox of document.querySelectorAll('#team-member-options input')) checkbox.checked = checkbox.value === 'mini-fake' || checkbox.value === 'dell-fake';
    document.querySelector('#team-form').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelectorAll('#team-list .team-row').length === 1 && !document.querySelector('#team-dialog').open`);
  const teamCreated = await cdp.evaluate(`({
    count: document.querySelector('#team-count').textContent === '01',
    row: document.querySelector('#team-list').textContent.includes('Browser Team') && document.querySelector('#team-list').textContent.includes('lead Mini Fake'),
    chip: [...document.querySelectorAll('#mention-row .team-chip')].some((chip) => chip.textContent === '@Browser Team')
  })`);
  await cdp.evaluate(`[...document.querySelectorAll('#mention-row .team-chip')].find((chip) => chip.textContent === '@Browser Team').click()`);
  await cdp.wait(`document.querySelector('#message-input').value.startsWith('@Browser Team')`);
  const teamAddressed = await cdp.evaluate(`document.querySelector('#message-input').value.startsWith('@Browser Team')`);
  await cdp.evaluate(`document.querySelector('#message-input').value = ''`);
  await cdp.evaluate(`document.querySelector('#team-list .team-address').click()`);
  await cdp.wait(`document.querySelector('#message-input').value.startsWith('@Browser Team')`);
  const teamRowAddressed = await cdp.evaluate(`document.querySelector('#message-input').value.startsWith('@Browser Team')`);
  await cdp.evaluate(`document.querySelector('#message-input').value = ''`);
  await cdp.evaluate(`document.querySelector('#team-list .team-edit').click()`);
  await cdp.wait(`document.querySelector('#team-dialog').open`);
  await cdp.evaluate(`(() => {
    document.querySelector('#team-name-input').value = 'Browser Team Pro';
    document.querySelector('#team-purpose-input').value = 'Edited team acceptance';
    for (const checkbox of document.querySelectorAll('#team-member-options input')) {
      if (checkbox.value === 'dell-fake') checkbox.checked = false;
    }
    document.querySelector('#team-form').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('#team-list').textContent.includes('Browser Team Pro') && !document.querySelector('#team-dialog').open`);
  const teamEdited = await cdp.evaluate(`({
    renamed: document.querySelector('#team-list').textContent.includes('Browser Team Pro'),
    lead: document.querySelector('#team-list').textContent.includes('lead Mini Fake'),
    members: document.querySelector('#team-list').textContent.includes('1 member'),
    chip: [...document.querySelectorAll('#mention-row .team-chip')].some((chip) => chip.textContent === '@Browser Team Pro')
  })`);
  purposeVisibility.team = await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll('#team-list .team-row')].find((candidate) => candidate.textContent.includes('Browser Team Pro'));
    return row?.querySelector('.team-purpose')?.textContent === 'Edited team acceptance';
  })()`);

  const helperResponse = await fetch(new URL('/api/agents', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Helper Fake',
      nodeId: 'mac-mini',
      transport: 'local-fake',
      workspace: 'runtime/ui-validation/helper-workspace',
      state: 'runtime/ui-validation/helper-state',
      centralWorkspace: 'runtime/ui-validation/helper-central',
      color: 'lavender',
      enabled: true,
    }),
  });
  if (!helperResponse.ok) throw new Error(`Helper agent creation failed: ${helperResponse.status}`);
  const helper = await helperResponse.json();
  await cdp.wait(`document.querySelector('#agent-list').textContent.includes('Helper Fake')`);

  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Browser Team Pro QENBET_DELEGATE: @Helper Fake: delegated browser task|@Ghost: rejected';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('.task-card[data-status="completed"] .task-synthesis-text')`);
  const taskUi = await cdp.evaluate(`(() => {
    const card = document.querySelector('.task-card[data-status="completed"]');
    const rows = [...card.querySelectorAll('.task-root')];
    return {
      team: card.textContent.includes('Browser Team Pro'),
      owner: card.querySelector('.task-meta')?.textContent.includes('OWNER Mini Fake'),
      rows: rows.length === 2,
      rootStatus: rows.every((row) => row.querySelector('.task-root-status')?.textContent === 'COMPLETED'),
      child: card.querySelector('.task-root[data-depth="1"]')?.textContent.includes('Helper Fake'),
      parentLink: Boolean(card.querySelector('.task-root[data-depth="1"] .task-parent-link')),
      replyLinks: card.querySelectorAll('.task-reply-link').length === 2,
      warning: [...document.querySelectorAll('.message-system')].some((node) => node.textContent.includes('Delegation warnings') && node.textContent.includes('@Ghost')),
      nestedExecution: Boolean(document.querySelector('.execution-children .execution-card')),
      synthesis: card.querySelector('.task-synthesis-text')?.textContent.includes('Mini Fake: completed') && card.querySelector('.task-synthesis-text')?.textContent.includes('↳ Helper Fake: completed'),
      budget: card.querySelector('.task-budget-usage')?.textContent === '2/6 TURNS',
      budgetReady: card.dataset.budgetExhausted === 'false' && !card.querySelector('.task-budget-warning'),
      fitsViewport: card.getBoundingClientRect().right <= innerWidth && card.getBoundingClientRect().left >= 0
    };
  })()`);
  await cdp.screenshot("desktop-task");

  // Regression: task-row jumps must target execution cards (a task row is
  // rendered first and previously matched the unscoped selector), every row
  // needs its own Open control, and Copy trace must carry task and execution
  // IDs plus the delegated instructions.
  const observationState = await (await fetch(new URL('/api/state', url))).json();
  const browserTask = observationState.tasks.find((task) => task.teamName === 'Browser Team Pro');
  if (!browserTask) throw new Error('Browser task fixture is missing');
  const browserExecutions = observationState.executions.filter((execution) => execution.taskId === browserTask.id);
  const browserRoot = browserExecutions.find((execution) => !execution.parentExecutionId);
  const browserChild = browserExecutions.find((execution) => execution.parentExecutionId === browserRoot?.id);
  if (!browserRoot || !browserChild) throw new Error('Browser task executions are missing');
  const taskNavigation = {};
  const delegatedInstruction = {};
  const executionHistory = {};
  let patchedScroll = false;
  let patchedClipboard = false;
  try {
    await cdp.evaluate(`(() => {
      window.__qenbetScrollOriginal = Element.prototype.scrollIntoView;
      window.__qenbetJumps = [];
      Element.prototype.scrollIntoView = function(...args) {
        window.__qenbetJumps.push({
          className: typeof this.className === "string" ? this.className : "",
          executionId: this.dataset?.executionId ?? null,
          tag: this.tagName
        });
        return window.__qenbetScrollOriginal.apply(this, args);
      };
    })()`);
    patchedScroll = true;
    const clickAndReadJump = async (selector) => {
      await cdp.evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`);
      return cdp.evaluate(`window.__qenbetJumps.at(-1) ?? null`);
    };
    const parentJump = await clickAndReadJump(`.task-card[data-task-id="${browserTask.id}"] .task-root[data-execution-id="${browserChild.id}"] .task-parent-link`);
    taskNavigation.parentScoped = Boolean(parentJump
      && parentJump.className.includes('execution-card')
      && parentJump.executionId === browserRoot.id);
    taskNavigation.parentDiagnostic = parentJump;
    const rootOpen = await clickAndReadJump(`.task-card[data-task-id="${browserTask.id}"] .task-root[data-execution-id="${browserRoot.id}"] .task-open-link`);
    const childOpen = await clickAndReadJump(`.task-card[data-task-id="${browserTask.id}"] .task-root[data-execution-id="${browserChild.id}"] .task-open-link`);
    taskNavigation.openControls = await cdp.evaluate(`document.querySelectorAll('.task-card[data-task-id="${browserTask.id}"] .task-open-link').length === 2`);
    taskNavigation.rootOpen = Boolean(rootOpen && rootOpen.className.includes('execution-card') && rootOpen.executionId === browserRoot.id);
    taskNavigation.childOpen = Boolean(childOpen && childOpen.className.includes('execution-card') && childOpen.executionId === browserChild.id);
    taskNavigation.openDiagnostic = { rootOpen, childOpen };

    await cdp.evaluate(`(() => {
      window.__qenbetClipboardOriginal = Object.getOwnPropertyDescriptor(navigator, "clipboard") ?? null;
      window.__qenbetClipboard = { mode: "ok", text: null };
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          writeText: async (text) => {
            if (window.__qenbetClipboard.mode === "fail") throw new Error("clipboard permission denied");
            window.__qenbetClipboard.text = text;
          }
        }
      });
    })()`);
    patchedClipboard = true;
    const copySelector = `.task-card[data-task-id="${browserTask.id}"] .task-copy`;
    const copyControl = await cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(copySelector)}))`);
    let copiedText = null;
    if (copyControl) {
      await cdp.evaluate(`document.querySelector('#toast').hidden = true; document.querySelector('#toast').textContent = ''; document.querySelector(${JSON.stringify(copySelector)}).click()`);
      await cdp.wait(`Boolean(window.__qenbetClipboard.text)`);
      copiedText = await cdp.evaluate(`window.__qenbetClipboard.text`);
      await cdp.wait(`!document.querySelector('#toast').hidden && document.querySelector('#toast').textContent.startsWith('Copied the task trace')`);
      const copySuccessToast = await cdp.evaluate(`document.querySelector('#toast').textContent`);
      taskNavigation.copySuccessToast = copySuccessToast.startsWith('Copied the task trace with ');
    }
    let copiedTrace = null;
    try { copiedTrace = copiedText ? JSON.parse(copiedText) : null; } catch {}
    const copiedIds = new Set((copiedTrace?.executions ?? []).map((execution) => execution.id));
    taskNavigation.copyTrace = Boolean(copiedTrace
      && copiedTrace.task?.id === browserTask.id
      && copiedIds.has(browserRoot.id)
      && copiedIds.has(browserChild.id)
      && copiedTrace.executions.length === browserExecutions.length
      && copiedTrace.executions.some((execution) => execution.id === browserChild.id && execution.promptText === 'delegated browser task'));
    taskNavigation.copyDiagnostic = { copyControl, copied: Boolean(copiedText), parsed: Boolean(copiedTrace), task: copiedTrace?.task?.id ?? null, executions: copiedTrace?.executions?.length ?? 0 };
    if (copyControl) {
      await cdp.evaluate(`(() => {
        window.__qenbetExecOriginalFailure = document.execCommand;
        document.execCommand = undefined;
        window.__qenbetClipboard.mode = "fail";
        document.querySelector(${JSON.stringify(copySelector)}).click();
      })()`);
      try {
        await cdp.wait(`(() => {
          const toast = document.querySelector('#toast');
          return Boolean(toast) && !toast.hidden && toast.textContent.includes('Copy failed');
        })()`);
        taskNavigation.copyFailureToast = true;
      } catch {
        taskNavigation.copyFailureToast = false;
      }
      await cdp.evaluate(`document.execCommand = window.__qenbetExecOriginalFailure`);
    } else {
      taskNavigation.copyFailureToast = false;
    }

    // Clipboard fallback: without the Clipboard API the trace must still copy
    // through a temporary textarea and execCommand; when neither exists the
    // toast must say copy is unsupported rather than a generic failure.
    await cdp.evaluate(`(() => {
      window.__qenbetExecOriginal = document.execCommand;
      window.__qenbetExecCommand = null;
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      document.execCommand = (command) => {
        const area = document.querySelector('body > textarea[aria-hidden="true"]')
          ?? (document.activeElement?.tagName === 'TEXTAREA' ? document.activeElement : null);
        window.__qenbetExecCommand = { command, text: area?.value ?? null };
        return true;
      };
      document.querySelector('#toast').hidden = true;
      document.querySelector('#toast').textContent = '';
      document.querySelector(${JSON.stringify(copySelector)}).click();
    })()`);
    try {
      await cdp.wait(`Boolean(window.__qenbetExecCommand) && !document.querySelector('#toast').hidden && document.querySelector('#toast').textContent.startsWith('Copied the task trace')`);
    } catch {}
    const fallbackCopy = await cdp.evaluate(`({
      invocation: window.__qenbetExecCommand,
      toastVisible: !document.querySelector('#toast').hidden,
      toast: document.querySelector('#toast').textContent
    })`);
    taskNavigation.copyFallback = Boolean(fallbackCopy.invocation
      && fallbackCopy.invocation.command === 'copy'
      && fallbackCopy.invocation.text?.includes('"task"')
      && fallbackCopy.invocation.text?.includes(browserTask.id))
      && fallbackCopy.toastVisible
      && fallbackCopy.toast.startsWith('Copied the task trace');
    console.log(`clipboard fallback: ${JSON.stringify(fallbackCopy)}`);

    await cdp.evaluate(`(() => {
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      document.execCommand = undefined;
      document.querySelector('#toast').hidden = true;
      document.querySelector('#toast').textContent = '';
      document.querySelector(${JSON.stringify(copySelector)}).click();
    })()`);
    try {
      await cdp.wait(`!document.querySelector('#toast').hidden && document.querySelector('#toast').textContent.includes('not supported here')`);
    } catch {}
    const unsupportedCopy = await cdp.evaluate(`({
      toastVisible: !document.querySelector('#toast').hidden,
      toast: document.querySelector('#toast').textContent
    })`);
    taskNavigation.copyUnsupported = unsupportedCopy.toastVisible
      && unsupportedCopy.toast.includes('not supported here')
      && !unsupportedCopy.toast.includes('Copy failed');
    console.log(`clipboard unsupported: ${JSON.stringify(unsupportedCopy)}`);
    await cdp.evaluate(`(() => {
      document.execCommand = window.__qenbetExecOriginal;
      if (window.__qenbetClipboardOriginal) Object.defineProperty(navigator, "clipboard", window.__qenbetClipboardOriginal);
      else delete navigator.clipboard;
    })()`);

    // Copy trace must ask the Hub for a fresh snapshot so an execution that
    // landed after this card rendered is included.
    await cdp.evaluate(`(() => {
      window.__qenbetClipboard = { mode: "ok", text: null };
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text) => { window.__qenbetClipboard.text = text; } }
      });
      window.__qenbetStateOriginal = window.fetch;
      window.__qenbetFreshState = null;
      window.fetch = async (input, init) => {
        const raw = typeof input === 'string' ? input : input?.url ?? '';
        const requestUrl = new URL(raw, location.href);
        if (requestUrl.pathname === '/api/state' && (!init?.method || init.method === 'GET')) {
          if (!window.__qenbetFreshState) {
            const response = await window.__qenbetStateOriginal.call(window, '/api/state', { cache: 'no-store' });
            const snapshot = await response.json();
            snapshot.executions.push({
              id: 'fresh-execution-proof',
              taskId: ${JSON.stringify(browserTask.id)},
              agentId: 'mini-fake',
              status: 'completed',
              depth: 0,
              attempt: 1,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
              events: [],
              history: []
            });
            window.__qenbetFreshState = snapshot;
          }
          return new Response(JSON.stringify(window.__qenbetFreshState), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return window.__qenbetStateOriginal.call(window, input, init);
      };
      document.querySelector(${JSON.stringify(copySelector)}).click();
    })()`);
    await cdp.wait(`Boolean(window.__qenbetClipboard.text)`);
    const freshCopiedText = await cdp.evaluate(`window.__qenbetClipboard.text`);
    let freshCopied = null;
    try { freshCopied = JSON.parse(freshCopiedText); } catch {}
    taskNavigation.copyRefreshed = Boolean(freshCopied?.executions?.some((execution) => execution.id === 'fresh-execution-proof'))
      && freshCopied?.executions?.length === browserExecutions.length + 1;
    await cdp.evaluate(`window.fetch = window.__qenbetStateOriginal`);
    console.log(`copy refreshed executions: ${freshCopied?.executions?.length ?? 0}`);

    delegatedInstruction.shortShown = await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.execution-card')].find((candidate) => candidate.dataset.executionId === ${JSON.stringify(browserChild.id)});
      return Boolean(card?.querySelector('.execution-instruction-label')?.textContent === 'DELEGATED INSTRUCTION'
        && card.querySelector('.execution-instruction-text')?.textContent === 'delegated browser task');
    })()`);
    const historyState = await (await fetch(new URL('/api/state', url))).json();
    const retryExecution = [...historyState.executions].reverse().find((execution) => execution.retryOf && execution.status === 'completed');
    const retryOrigin = retryExecution ? historyState.executions.find((execution) => execution.id === retryExecution.retryOf) : null;
    if (!retryExecution || !retryOrigin) throw new Error('Retry fixture is missing');
    const historyCard = await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.execution-card')].find((candidate) => candidate.dataset.executionId === ${JSON.stringify(retryExecution.id)});
      if (!card) return null;
      const chain = card.querySelector('.execution-history');
      return {
        steps: [...(chain?.querySelectorAll('.execution-history-step') ?? [])].map((step) => step.textContent),
        stepTitles: [...(chain?.querySelectorAll('.execution-history-step') ?? [])].map((step) => step.title),
        title: chain?.title ?? '',
        titleLines: (chain?.title ?? '').split('\\n').filter(Boolean),
        visible: Boolean(chain) && getComputedStyle(chain).display !== 'none' && chain.offsetHeight > 0,
        maxHeight: chain ? Number.parseFloat(getComputedStyle(chain).maxHeight) : 0,
        overflowY: chain ? getComputedStyle(chain).overflowY : ''
      };
    })()`);
    executionHistory.heightBound = Boolean(historyCard
      && historyCard.maxHeight > 0
      && historyCard.maxHeight <= 120
      && ['auto', 'scroll'].includes(historyCard.overflowY));
    executionHistory.historyFrom = Boolean(historyCard
      && historyCard.stepTitles.length === retryExecution.history.length
      && retryExecution.history.every((entry, index) => historyCard.stepTitles[index] === `${entry.from ?? 'new'} → ${entry.to} · ${entry.at}`));
    executionHistory.historyChain = Boolean(historyCard
      && historyCard.visible
      && historyCard.steps.join('|') === retryExecution.history.map((entry) => entry.to).join('|')
      && retryExecution.history.every((entry) => historyCard.title.includes(entry.at)));
    executionHistory.historyDiagnostic = historyCard;
    executionHistory.retryProvenance = await cdp.evaluate(`(() => {
      const retryCard = [...document.querySelectorAll('.execution-card')].find((candidate) => candidate.dataset.executionId === ${JSON.stringify(retryExecution.id)});
      const originCard = [...document.querySelectorAll('.execution-card')].find((candidate) => candidate.dataset.executionId === ${JSON.stringify(retryOrigin.id)});
      return Boolean(retryCard?.querySelector('.execution-retry-of')?.textContent.includes(${JSON.stringify(retryExecution.retryOf)})
        && originCard?.querySelector('.execution-retried')?.textContent === 'RETRIED');
    })()`);
    executionHistory.retryAlreadyUsed = await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.execution-card')].find((candidate) => candidate.dataset.executionId === ${JSON.stringify(retryOrigin.id)});
      return Boolean(card?.querySelector('.execution-retry-unavailable')?.textContent === 'Retry already used' && !card.querySelector('.retry-execution'));
    })()`);
    const interruptedExecution = historyState.executions.find((execution) => execution.status === 'interrupted' && execution.error === 'Stopped by Mo.');
    if (!interruptedExecution) throw new Error('Interrupted fixture is missing');
    await cdp.wait(`document.querySelector('.execution-card[data-execution-id="${interruptedExecution.id}"]')`);
    const interruptedErrorEntries = interruptedExecution.history.filter((entry) => entry.error);
    const interruptedUi = await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.execution-card')].find((candidate) => candidate.dataset.executionId === ${JSON.stringify(interruptedExecution.id)});
      const lines = (card?.querySelector('.execution-history')?.title ?? '').split('\\n').filter(Boolean);
      const expected = ${JSON.stringify(interruptedErrorEntries.map((entry) => `${entry.from ?? 'new'} → ${entry.to} · ${entry.at} · ${entry.error}`))};
      return {
        label: Boolean(card?.querySelector('.execution-retry-unavailable')?.textContent === 'Not retryable' && !card.querySelector('.retry-execution')),
        transitionError: expected.every((line) => lines.includes(line))
      };
    })()`);
    executionHistory.interruptedLabel = interruptedUi.label;
    executionHistory.transitionError = interruptedErrorEntries.length > 0 && interruptedUi.transitionError;
    executionHistory.transitionDiagnostic = { entries: interruptedErrorEntries.length, lines: interruptedUi };
  } finally {
    if (patchedScroll) {
      await cdp.evaluate(`(() => { if (window.__qenbetScrollOriginal) Element.prototype.scrollIntoView = window.__qenbetScrollOriginal; })()`).catch(() => {});
    }
    if (patchedClipboard) {
      await cdp.evaluate(`(() => {
        if (!window.__qenbetClipboardOriginal) delete navigator.clipboard;
        else Object.defineProperty(navigator, "clipboard", window.__qenbetClipboardOriginal);
      })()`).catch(() => {});
    }
  }

  const budgetMembers = ["mini-fake", "dell-fake", helper.id];
  for (const [name, id] of [["Dev", "dev"], ["Echo", "echo"], ["Foxtrot", "foxtrot"]]) {
    const created = await fetch(new URL('/api/agents', url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: `${name} Fake`,
        nodeId: 'mac-mini',
        transport: 'local-fake',
        workspace: `runtime/ui-validation/${id}-workspace`,
        state: `runtime/ui-validation/${id}-state`,
        centralWorkspace: `runtime/ui-validation/${id}-central`,
        color: 'yellow',
        enabled: true,
      }),
    });
    if (!created.ok) throw new Error(`Budget agent creation failed: ${created.status}`);
    budgetMembers.push((await created.json()).id);
  }
  const budgetTeamResponse = await fetch(new URL('/api/teams', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Budget Squad',
      purpose: 'Six-turn budget acceptance',
      leadAgentId: 'mini-fake',
      memberIds: budgetMembers,
    }),
  });
  if (!budgetTeamResponse.ok) throw new Error(`Budget team creation failed: ${budgetTeamResponse.status}`);
  await cdp.wait(`document.querySelector('#mention-row').textContent.includes('@Budget Squad')`);
  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Budget Squad six turn budget proof';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('.task-card[data-budget-exhausted="true"] .task-synthesis-text')`);
  const budgetUi = await cdp.evaluate(`(() => {
    const card = document.querySelector('.task-card[data-budget-exhausted="true"]');
    const bounds = card.getBoundingClientRect();
    return {
      usage: card.querySelector('.task-budget-usage')?.textContent === '6/6 TURNS',
      exhausted: card.dataset.turnsUsed === '6' && card.dataset.maxTurns === '6',
      warning: card.querySelector('.task-budget-warning')?.textContent.includes('BUDGET EXHAUSTED'),
      rows: card.querySelectorAll('.task-root').length === 6,
      synthesis: card.querySelector('.task-synthesis-text')?.textContent.includes('Task synthesis'),
      fitsViewport: bounds.left >= 0 && bounds.right <= innerWidth,
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth
    };
  })()`);
  await cdp.evaluate(`document.querySelector('.task-card[data-budget-exhausted="true"]').scrollIntoView({ block: 'center' })`);
  await cdp.screenshot("desktop-budget");

  const roleState = await (await fetch(new URL('/api/state', url))).json();
  const armyRoleRoom = roleState.rooms.find((room) => room.global);
  const expectedSystemMessages = roleState.messages
    .filter((message) => message.roomId === armyRoleRoom?.id && message.authorType === 'system')
    .map((message) => ({
      id: message.id,
      role: message.synthesis === true ? 'synthesis' : message.delegationWarning === true ? 'delegationWarning' : 'system',
      text: message.text,
    }));
  const systemRoles = await cdp.evaluate(`(() => {
    const expected = ${JSON.stringify(expectedSystemMessages)};
    const compactLine = (line) => {
      const match = line.match(/^(\\d+\\.\\s+(?:↳\\s+)?)([^:]+): (queued|running|waiting|completed|failed|interrupted|unknown)(?: — (.*))?$/);
      if (!match) return line;
      const [, prefix, name, status, detail = ''] = match;
      if (!detail) return prefix + name + ': ' + status;
      const compacted = detail.replace(/reply ([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, 'reply $1…');
      return prefix + name + ': ' + status + ' — ' + compacted;
    };
    const expectedRendered = (text) => text.split('\\n').map(compactLine).join('\\n');
    const rendered = [...document.querySelectorAll('#messages .message-system')].map((node) => ({
      id: node.dataset.messageId,
      role: node.dataset.role ?? null,
      label: node.querySelector('.message-role')?.textContent ?? null,
      text: node.querySelector('.message-system-text')?.textContent ?? null,
      total: node.textContent
    }));
    const byId = new Map(rendered.map((item) => [item.id, item]));
    const diffLine = (left, right) => {
      const leftLines = left.split('\\n');
      const rightLines = (right ?? '').split('\\n');
      const total = Math.max(leftLines.length, rightLines.length);
      for (let index = 0; index < total; index += 1) {
        if (leftLines[index] !== rightLines[index]) return { index, expected: leftLines[index] ?? null, actual: rightLines[index] ?? null };
      }
      return null;
    };
    const failing = expected.filter((item) => {
      const node = byId.get(item.id);
      return !node || node.role !== item.role || node.text !== expectedRendered(item.text);
    });
    const labelMatches = (role, label) => expected
      .filter((item) => item.role === role)
      .every((item) => byId.get(item.id)?.label === label);
    return {
      mapped: expected.length > 0 && failing.length === 0,
      ids: rendered.length === expected.length,
      synthesis: expected.some((item) => item.role === 'synthesis') && labelMatches('synthesis', 'SYNTHESIS'),
      delegationWarning: expected.some((item) => item.role === 'delegationWarning') && labelMatches('delegationWarning', 'DELEGATION WARNING'),
      generic: expected.some((item) => item.role === 'system') && labelMatches('system', 'SYSTEM'),
      textPreserved: rendered.every((item) => item.total.includes(item.text)),
      mismatch: failing.length === 0 ? { count: 0, first: null } : {
        count: failing.length,
        first: {
          id: failing[0].id,
          role: failing[0].role,
          renderedRole: byId.get(failing[0].id)?.role ?? null,
          diff: diffLine(expectedRendered(failing[0].text), byId.get(failing[0].id)?.text ?? null)
        }
      }
    };
  })()`);
  systemRoles.noMessageKind = roleState.messages.every((message) => !Object.hasOwn(message, 'kind'));

  const synthesisTexts = roleState.messages
    .filter((message) => message.roomId === armyRoleRoom?.id && message.synthesis === true)
    .map((message) => message.text);
  const synthesisRawIds = new Set();
  for (const text of synthesisTexts) {
    for (const match of text.matchAll(/reply ([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi)) synthesisRawIds.add(match[1].toLowerCase());
  }
  const synthesisIdList = [...synthesisRawIds];
  const synthesisIds = await cdp.evaluate(`(() => {
    const rawIds = ${JSON.stringify(synthesisIdList)};
    const rawSet = new Set(rawIds);
    const uuidPattern = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
    const transcriptChips = [...document.querySelectorAll('#messages .message-system[data-role="synthesis"] .synthesis-reply-link')];
    const cardChips = [...document.querySelectorAll('#messages .task-card .synthesis-reply-link')];
    const allChips = [...new Set([...transcriptChips, ...cardChips])];
    const chipIds = new Set(allChips.map((chip) => chip.dataset.replyId));
    const chipShaped = allChips.every((chip) => {
      const id = chip.dataset.replyId ?? '';
      return /^reply [0-9a-f]{8}…$/.test(chip.textContent ?? '')
        && rawSet.has(id.toLowerCase())
        && uuidPattern.test(id)
        && (chip.title ?? '').includes(id)
        && (chip.getAttribute('aria-label') ?? '').includes(id)
        && chip.tagName === 'BUTTON';
    });
    const transcriptText = [...document.querySelectorAll('#messages .message-system[data-role="synthesis"] .message-system-text')].map((node) => node.textContent).join('\\n');
    const cardText = [...document.querySelectorAll('#messages .task-card .task-synthesis-text')].map((node) => node.textContent).join('\\n');
    const taskCards = [...document.querySelectorAll('#messages .task-card')].filter((card) => card.querySelector('.task-synthesis-text'));
    return {
      chips: rawIds.length > 0 && rawIds.every((id) => chipIds.has(id)) && transcriptChips.length > 0,
      fullReachable: chipShaped,
      noRawUuid: !uuidPattern.test(transcriptText) && !uuidPattern.test(cardText),
      taskCard: taskCards.length > 0 && taskCards.every((card) => {
        const text = card.querySelector('.task-synthesis-text')?.textContent ?? '';
        const raw = /reply [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(text);
        const chip = Boolean(card.querySelector('.synthesis-reply-link'));
        return !raw && (chip || !/reply /i.test(text));
      }),
      labelChip: allChips.every((chip) => chip.dataset.replyId === chip.dataset.replyId?.toLowerCase() && /^reply [0-9a-f]{8}…$/.test(chip.textContent ?? '')),
      jumpTarget: (() => {
        const chip = allChips.find((candidate) => [...document.querySelectorAll('#messages [data-message-id]')].some((node) => node.dataset.messageId === candidate.dataset.replyId));
        return chip?.dataset.replyId ?? null;
      })()
    };
  })()`);
  if (synthesisIds.jumpTarget) {
    const jumpTarget = synthesisIds.jumpTarget;
    await cdp.evaluate(`(() => {
      document.querySelector('#messages').scrollTop = 0;
      const chip = [...document.querySelectorAll('.synthesis-reply-link')].find((candidate) => candidate.dataset.replyId === ${JSON.stringify(jumpTarget)});
      chip.click();
    })()`);
    let jumpOk = false;
    for (let attempt = 0; attempt < 50 && !jumpOk; attempt += 1) {
      if (attempt) await new Promise((resolveWait) => setTimeout(resolveWait, 50));
      jumpOk = await cdp.evaluate(`(() => {
        const list = document.querySelector('#messages');
        const target = [...(list?.querySelectorAll('[data-message-id]') ?? [])].find((node) => node.dataset.messageId === ${JSON.stringify(jumpTarget)});
        if (!list || !target) return false;
        const outer = list.getBoundingClientRect();
        const inner = target.getBoundingClientRect();
        return inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1;
      })()`);
    }
    synthesisIds.jump = jumpOk;
  } else {
    synthesisIds.jump = false;
  }

  const labels = await cdp.evaluate(`(() => ({
    eyebrow: document.querySelector('.inspector-top .eyebrow')?.textContent === 'AGENTS + TEAMS',
    stateLabel: document.querySelector('label[for="agent-state"]')?.textContent === 'Runtime state path',
    stateBrowse: document.querySelector('[data-directory-target="agent-state"]')?.getAttribute('aria-label') === 'Browse for runtime state path'
  }))()`);

  const delegationHint = await cdp.evaluate(`(() => {
    const note = document.querySelector('#delegation-note');
    const text = note?.textContent ?? '';
    const bounds = note?.getBoundingClientRect();
    const depth = note?.querySelector('#delegation-depth')?.textContent ?? null;
    const fanout = note?.querySelector('#delegation-fanout')?.textContent ?? null;
    return {
      note: Boolean(note),
      syntax: text.includes('@delegate') && text.includes('@AgentName: instruction'),
      depth: depth === ${JSON.stringify(String(roleState.limits?.maxDelegationDepth ?? ''))},
      fanout: fanout === ${JSON.stringify(String(roleState.limits?.maxDelegationFanout ?? ''))},
      taskScope: text.includes('Tasks are created only for team-origin requests'),
      fits: Boolean(bounds && bounds.width > 0 && bounds.right <= innerWidth)
    };
  })()`);

  // Seed an explicit Army purpose so the header assertion cannot pass just
  // because the seeded value was an empty string.
  const armyPurposeFixture = 'Army purpose acceptance fixture';
  const armyPurposeResponse = await fetch(new URL(`/api/rooms/${encodeURIComponent(armyRoleRoom.id)}`, url), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ purpose: armyPurposeFixture }),
  });
  if (!armyPurposeResponse.ok) throw new Error(`Army purpose seed failed: ${armyPurposeResponse.status} ${await armyPurposeResponse.text()}`);
  await stateUntil(url, (snapshot) => snapshot.rooms.find((room) => room.global)?.purpose === armyPurposeFixture);
  await cdp.wait(`document.querySelector('#room-purpose-text').textContent === ${JSON.stringify(armyPurposeFixture)}`);
  const purposeState = await (await fetch(new URL('/api/state', url))).json();
  const armyPurpose = purposeState.rooms.find((room) => room.global)?.purpose ?? '';
  purposeVisibility.seeded = armyPurpose === armyPurposeFixture;
  Object.assign(purposeVisibility, await cdp.evaluate(`(() => {
    const line = document.querySelector('#room-purpose-text');
    const header = document.querySelector('.channel-header');
    const title = document.querySelector('.channel-title');
    const lineBox = line?.getBoundingClientRect();
    const headerBox = header.getBoundingClientRect();
    const titleBox = title.getBoundingClientRect();
    const teamRow = [...document.querySelectorAll('#team-list .team-row')].find((row) => row.textContent.includes('Browser Team Pro'));
    return {
      header: line?.textContent === ${JSON.stringify(armyPurpose)},
      team: teamRow?.querySelector('.team-purpose')?.textContent === 'Edited team acceptance',
      placeholder: document.querySelector('#room-purpose-input')?.placeholder === 'What is this room for?' && document.querySelector('#team-purpose-input')?.placeholder === 'What does this team coordinate?',
      headerFits: Boolean(lineBox && lineBox.width > 0 && lineBox.top >= headerBox.top - 0.5 && lineBox.bottom <= headerBox.bottom + 0.5 && titleBox.top >= headerBox.top - 0.5 && titleBox.bottom <= headerBox.bottom + 0.5 && header.scrollHeight <= header.clientHeight + 1)
    };
  })()`));

  const dormantResponse = await fetch(new URL('/api/teams', url), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: 'Dormant Squad',
      purpose: 'Disabled team acceptance',
      leadAgentId: 'mini-fake',
      memberIds: ['mini-fake'],
    }),
  });
  if (!dormantResponse.ok) throw new Error(`Disabled team creation failed: ${dormantResponse.status}`);
  const dormantTeam = await dormantResponse.json();
  const dormantDisableResponse = await fetch(new URL(`/api/teams/${encodeURIComponent(dormantTeam.id)}`, url), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: false }),
  });
  if (!dormantDisableResponse.ok) throw new Error(`Disabled team update failed: ${dormantDisableResponse.status}`);
  await cdp.wait(`document.querySelector('#team-list').textContent.includes('Dormant Squad')`);
  const dormantRow = await cdp.evaluate(`(() => {
    const row = [...document.querySelectorAll('#team-list .team-row')].find((candidate) => candidate.textContent.includes('Dormant Squad'));
    return {
      addressDisabled: row?.querySelector('.team-address')?.disabled === true,
      editEnabled: row?.querySelector('.team-edit')?.disabled === false,
      editOpens: false,
      row: Boolean(row),
      noChip: ![...document.querySelectorAll('#mention-row .team-chip')].some((chip) => chip.textContent === '@Dormant Squad'),
      addressLabel: row?.querySelector('.team-address')?.getAttribute('aria-label') ?? '',
      purpose: row?.querySelector('.team-purpose')?.textContent ?? ''
    };
  })()`);
  await cdp.evaluate(`[...document.querySelectorAll('#team-list .team-row')].find((row) => row.textContent.includes('Dormant Squad')).querySelector('.team-edit').click()`);
  await cdp.wait(`document.querySelector('#team-dialog').open`);
  dormantRow.editOpens = await cdp.evaluate(`document.querySelector('#team-name-input').value === 'Dormant Squad'`);
  await cdp.evaluate(`document.querySelector('[data-dialog-close="team-dialog"]').click()`);
  await cdp.wait(`!document.querySelector('#team-dialog').open`);
  const beforeDormant = await (await fetch(new URL('/api/state', url))).json();
  const dormantToastCopy = 'Message posted. No execution started: no enabled room member was addressed.';
  const duplicateToastCopy = 'Message already posted. No new execution started.';
  const disabledTeam = {
    addressDisabled: dormantRow.addressDisabled,
    editEnabled: dormantRow.editEnabled,
    editOpens: dormantRow.editOpens,
    row: dormantRow.row,
    noChip: dormantRow.noChip,
    addressLabel: dormantRow.addressLabel.includes('disabled'),
    purpose: dormantRow.purpose === 'Disabled team acceptance',
  };
  let dormantUuidPatched = false;
  let dormantFailure = null;
  try {
    await cdp.evaluate(`(() => {
      window.__dormantUuidOriginal = crypto.randomUUID;
      Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: () => 'dormant-team-duplicate-proof' });
      document.querySelector('#toast').hidden = true;
      document.querySelector('#toast').textContent = '';
    })()`);
    dormantUuidPatched = true;
    await cdp.evaluate(`(() => {
      document.querySelector('#message-input').value = '@Dormant Squad disabled acceptance';
      document.querySelector('#composer').requestSubmit();
    })()`);
    await cdp.wait(`document.querySelector('#messages').textContent.includes('@Dormant Squad disabled acceptance')`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 350));
    const firstDormantToast = await cdp.evaluate(`({ hidden: document.querySelector('#toast').hidden, text: document.querySelector('#toast').textContent })`);
    const afterFirstDormant = await (await fetch(new URL('/api/state', url))).json();
    await cdp.evaluate(`(() => {
      document.querySelector('#message-input').value = '@Dormant Squad disabled acceptance';
      document.querySelector('#composer').requestSubmit();
    })()`);
    const duplicateToastText = await cdp.evaluate(`(async () => {
      const initial = document.querySelector('#toast').textContent;
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        const toast = document.querySelector('#toast');
        if (!toast.hidden && toast.textContent !== initial) return toast.textContent;
        await new Promise((resolveWait) => setTimeout(resolveWait, 60));
      }
      return document.querySelector('#toast').textContent;
    })()`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    const afterDuplicateDormant = await (await fetch(new URL('/api/state', url))).json();
    disabledTeam.messageAdded = afterFirstDormant.messages.length === beforeDormant.messages.length + 1;
    disabledTeam.noExecution = afterFirstDormant.executions.length === beforeDormant.executions.length && afterFirstDormant.tasks.length === beforeDormant.tasks.length;
    disabledTeam.toast = !firstDormantToast.hidden && firstDormantToast.text === dormantToastCopy;
    disabledTeam.duplicate = duplicateToastText === duplicateToastCopy;
    disabledTeam.duplicateNoMessage = afterDuplicateDormant.messages.length === afterFirstDormant.messages.length;
    disabledTeam.duplicateNoExecution = afterDuplicateDormant.executions.length === beforeDormant.executions.length && afterDuplicateDormant.tasks.length === beforeDormant.tasks.length;
  } catch (error) {
    dormantFailure = error;
  }
  await cleanupAfter(dormantFailure, async () => {
    if (dormantUuidPatched) {
      await cdp.evaluate(`Object.defineProperty(crypto, 'randomUUID', { configurable: true, value: window.__dormantUuidOriginal })`);
    }
    const dormantDelete = await fetch(new URL(`/api/teams/${encodeURIComponent(dormantTeam.id)}`, url), { method: 'DELETE' });
    if (!dormantDelete.ok && dormantDelete.status !== 404) throw new Error(`Disabled team cleanup failed: ${dormantDelete.status} ${await dormantDelete.text()}`);
    await cdp.wait(`!document.querySelector('#team-list').textContent.includes('Dormant Squad')`);
  });

  let healthProbe = null;
  const healthDetail = {};
  let healthFailure = null;
  try {
    const healthResponse = await fetch(new URL('/api/agents', url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Health Probe',
        nodeId: 'mac-mini',
        transport: 'local-acp',
        command: '/nonexistent/qenbet-health-probe',
        args: ['acp'],
        env: {},
        centralWorkspace: 'runtime/ui-validation/health-probe-central',
        color: 'pink',
        enabled: true,
      }),
    });
    if (!healthResponse.ok) throw new Error(`Health probe creation failed: ${healthResponse.status}`);
    healthProbe = await healthResponse.json();
    await cdp.wait(`document.querySelector('#agent-list').textContent.includes('Health Probe')`);
    await cdp.evaluate(`[...document.querySelectorAll('#agent-list .agent-row')].find((row) => row.textContent.includes('Health Probe')).querySelector('.agent-test').click()`);
    const healthState = await stateUntil(url, (snapshot) => {
      const agent = snapshot.agents.find((candidate) => candidate.name === 'Health Probe');
      return Boolean(agent?.health?.checkedAt && agent.health.error && !['unknown', 'checking'].includes(agent.health.status));
    });
    const healthAgentState = healthState.agents.find((candidate) => candidate.name === 'Health Probe');
    const miniState = healthState.agents.find((candidate) => candidate.name === 'Mini Fake');
    await new Promise((resolveWait) => setTimeout(resolveWait, 300));
    const healthUi = await cdp.evaluate(`(() => {
      const findRow = (name) => [...document.querySelectorAll('#agent-list .agent-row')].find((row) => row.textContent.includes(name));
      const mini = findRow('Mini Fake');
      const probe = findRow('Health Probe');
      const miniNode = mini?.querySelector('.agent-node');
      const error = probe?.querySelector('.agent-health-error');
      const probeChecked = probe?.querySelector('.agent-health-checked');
      const miniChecked = mini?.querySelector('.agent-health-checked');
      return {
        sessionText: miniNode?.textContent ?? '',
        sessionTitle: miniNode?.title ?? '',
        sessionAria: miniNode?.getAttribute('aria-label') ?? '',
        errorVisible: Boolean(error),
        errorText: error?.textContent ?? '',
        errorTitle: error?.title ?? '',
        errorAria: error?.getAttribute('aria-label') ?? '',
        errorChecked: probeChecked?.textContent ?? '',
        miniChecked: miniChecked?.textContent ?? ''
      };
    })()`);
    healthDetail.sessionSaved = healthUi.sessionText.includes('session saved') && healthUi.sessionTitle.includes('Session saved') && healthUi.sessionAria.includes('Session saved');
    healthDetail.miniChecked = Boolean(miniState?.health?.checkedAt) && healthUi.miniChecked.startsWith('LAST CHECK · ');
    healthDetail.errorVisible = healthUi.errorVisible && healthUi.errorText.startsWith('Why: ') && healthUi.errorTitle.length > 0 && healthUi.errorAria.startsWith('Health error: ');
    healthDetail.errorChecked = Boolean(healthAgentState?.health?.checkedAt) && healthUi.errorChecked.startsWith('LAST CHECK · ');
    healthDetail.errorStatus = ['misconfigured', 'unavailable'].includes(healthAgentState?.health?.status);
  } catch (error) {
    healthFailure = error;
  }
  await cleanupAfter(healthFailure, async () => {
    if (healthProbe?.id) {
      const healthDelete = await fetch(new URL(`/api/agents/${encodeURIComponent(healthProbe.id)}`, url), { method: 'DELETE' });
      if (!healthDelete.ok && healthDelete.status !== 404) throw new Error(`Health probe cleanup failed: ${healthDelete.status} ${await healthDelete.text()}`);
      await cdp.wait(`!document.querySelector('#agent-list').textContent.includes('Health Probe')`);
    }
  });

  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Mini Fake approval mobile decision';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('.execution-card[data-status="waiting"] .approval-option[data-option-id="reject_once"]')`);
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await cdp.wait(`innerWidth === 390`);
  await cdp.evaluate(`document.querySelector('#rooms-button').click()`);
  await cdp.wait(`document.querySelector('#rail').classList.contains('open')`);
  await cdp.screenshot("mobile-rooms");
  await cdp.evaluate(`[...document.querySelectorAll('#room-list .room-row')].find((row) => row.textContent.includes('Army')).click()`);
  await cdp.wait(`document.querySelector('#room-name').textContent === 'Army' && !document.querySelector('#rail').classList.contains('open')`);
  await cdp.evaluate(`document.querySelector('#agents-button').click()`);
  await cdp.wait(`document.querySelector('#inspector').classList.contains('open')`);
  const drawer = await cdp.evaluate(`({
    inspectorOpen: document.querySelector('#inspector').classList.contains('open'),
    backdropVisible: !document.querySelector('#backdrop').hidden,
    horizontalOverflow: document.documentElement.scrollWidth > innerWidth
  })`);
  await cdp.screenshot("mobile-agents");
  await cdp.evaluate(`document.querySelector('#add-team-button').click()`);
  await cdp.wait(`document.querySelector('#team-dialog').open`);
  const mobileTeam = await cdp.evaluate(`({
    fitsViewport: document.querySelector('#team-dialog').getBoundingClientRect().width <= innerWidth,
    optionsFit: [...document.querySelectorAll('#team-member-options .member-option')].every((option) => option.getBoundingClientRect().right <= innerWidth),
    chip: [...document.querySelectorAll('#mention-row .team-chip')].some((chip) => chip.textContent === '@Browser Team Pro'),
    horizontalOverflow: document.documentElement.scrollWidth > innerWidth
  })`);
  await cdp.screenshot("mobile-team-dialog");
  await cdp.evaluate(`document.querySelector('[data-dialog-close="team-dialog"]').click(); document.querySelector('[data-close="inspector"]').click()`);
  await cdp.screenshot("mobile-approval");
  await cdp.evaluate(`document.querySelector('.execution-card[data-status="waiting"] .approval-option[data-option-id="reject_once"]').click()`);
  await cdp.wait(`document.querySelector('.approval-card[data-status="rejected"]') && document.querySelector('#messages').textContent.includes('The proposed step was rejected')`);
  const mobileApproval = await cdp.evaluate(`Boolean(document.querySelector('.approval-card[data-status="rejected"]')) && !document.querySelector('.execution-card[data-status="waiting"]') && document.documentElement.scrollWidth <= innerWidth`);
  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Mini Fake question mobile structured response';
    document.querySelector('#composer').requestSubmit();
  })()`);
  await cdp.wait(`document.querySelector('.approval-card[data-kind="question"][data-status="pending"] .question-decline')`);
  await cdp.screenshot("mobile-question");
  const mobileQuestionFits = await cdp.evaluate(`document.documentElement.scrollWidth <= innerWidth && Boolean(document.querySelector('.approval-question [name="pm"]'))`);
  await cdp.evaluate(`document.querySelector('.approval-card[data-kind="question"][data-status="pending"] .question-decline').click()`);
  await cdp.wait(`document.querySelector('.approval-card[data-status="declined"]') && document.querySelector('#messages').textContent.includes('The question was decline')`);
  const mobileQuestion = await cdp.evaluate(`Boolean(document.querySelector('.approval-card[data-status="declined"]')) && document.documentElement.scrollWidth <= innerWidth`) && mobileQuestionFits;
  await cdp.evaluate(`document.querySelector('.execution-event[data-kind="tool"][data-status="completed"]').scrollIntoView({ block: 'center' })`);
  const mobileProgress = await cdp.evaluate(`document.documentElement.scrollWidth <= innerWidth && document.querySelector('.execution-event[data-kind="tool"][data-status="completed"]').closest('.execution-card').textContent.includes('"stdout": "progress complete')`);
  await cdp.screenshot("mobile-progress");
  await cdp.evaluate(`document.querySelector('.message-attachment').scrollIntoView({ block: 'center' })`);
  const mobileAttachment = await cdp.evaluate(`document.documentElement.scrollWidth <= innerWidth && document.querySelector('.message-attachment').textContent.includes('browser attachment.txt')`);
  await cdp.screenshot("mobile-attachment");
  await cdp.evaluate(`document.querySelector('.generated-attachment')?.scrollIntoView({ block: 'center' })`);
  const mobileGenerated = await cdp.evaluate(`(() => {
    const cards = [...document.querySelectorAll('.generated-attachment')];
    return cards.length === 2 && cards.every((card) => card.getBoundingClientRect().right <= innerWidth) && document.documentElement.scrollWidth <= innerWidth;
  })()`);
  await cdp.screenshot("mobile-generated");
  const mobileTask = await cdp.evaluate(`(() => {
    const card = document.querySelector('.task-card');
    card.scrollIntoView({ block: 'center' });
    const bounds = card.getBoundingClientRect();
    const exhausted = document.querySelector('.task-card[data-budget-exhausted="true"]');
    const exhaustedBounds = exhausted.getBoundingClientRect();
    return {
      fits: bounds.left >= 0 && bounds.right <= innerWidth,
      rows: card.querySelectorAll('.task-root').length === 2,
      child: Boolean(card.querySelector('.task-root[data-depth="1"]')),
      synthesis: card.querySelector('.task-synthesis-text')?.textContent.includes('↳ Helper Fake: completed'),
      budget: card.querySelector('.task-budget-usage')?.textContent === '2/6 TURNS',
      exhaustedBudget: exhaustedBounds.left >= 0 && exhaustedBounds.right <= innerWidth && exhausted.querySelector('.task-budget-usage')?.textContent === '6/6 TURNS' && exhausted.querySelector('.task-budget-warning')?.textContent.includes('BUDGET EXHAUSTED'),
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth
    };
  })()`);
  await cdp.screenshot("mobile-task");
  await cdp.evaluate(`document.querySelector('.task-card[data-budget-exhausted="true"]').scrollIntoView({ block: 'center' })`);
  await cdp.screenshot("mobile-budget");
  await cdp.evaluate(`[...document.querySelectorAll('.mention-chip')].find((button) => button.textContent === '@Dell Fake').click()`);
  const mobile = await cdp.evaluate(`({
    width: innerWidth,
    railHidden: getComputedStyle(document.querySelector('#rail')).display === 'none',
    inspectorClosed: !document.querySelector('#inspector').classList.contains('open'),
    armySelected: document.querySelector('#room-name').textContent === 'Army',
    addressed: document.querySelector('#message-input').value.startsWith('@Dell Fake'),
    horizontalOverflow: document.documentElement.scrollWidth > innerWidth
  })`);
  await cdp.evaluate(`document.querySelector('#message-input').value = ''`);
  await cdp.screenshot("mobile");
  await cdp.evaluate(`document.querySelector('#agents-button').click(); document.querySelector('#add-agent-button').click()`);
  await cdp.wait(`document.querySelector('#agent-dialog').open`);
  const mobileLocalFields = await cdp.evaluate(`!document.querySelector('#local-agent-fields').hidden`);
  await cdp.evaluate(`document.querySelector('#agent-central-workspace').value = ${JSON.stringify(pickerBases.central)}; document.querySelector('[data-directory-target="agent-central-workspace"]').click()`);
  await cdp.wait(`document.querySelector('#directory-dialog').open && document.querySelector('#directory-path').value === ${JSON.stringify(pickerBases.central)}`);
  const mobilePicker = await cdp.evaluate(`(() => {
    const bounds = document.querySelector('#directory-dialog').getBoundingClientRect();
    return {
      fitsViewport: bounds.left >= 0 && bounds.right <= innerWidth,
      listFits: document.querySelector('#directory-list').getBoundingClientRect().right <= innerWidth,
      footerFits: [...document.querySelectorAll('#directory-dialog .dialog-actions button')].every((button) => {
        const buttonBounds = button.getBoundingClientRect();
        return buttonBounds.left >= 0 && buttonBounds.right <= innerWidth;
      }),
      horizontalOverflow: document.documentElement.scrollWidth > innerWidth
    };
  })()`);
  pickerOpen.mobileFit = mobilePicker.footerFits;
  purposeVisibility.headerMobile = await cdp.evaluate(`(() => {
    const header = document.querySelector('.channel-header');
    const title = document.querySelector('.channel-title');
    const line = document.querySelector('#room-purpose-text');
    const headerBox = header.getBoundingClientRect();
    const titleBox = title.getBoundingClientRect();
    const lineBox = line?.getBoundingClientRect();
    return Boolean(line && line.textContent === ${JSON.stringify(armyPurpose)} && lineBox.width > 0 && lineBox.top >= headerBox.top - 0.5 && lineBox.bottom <= headerBox.bottom + 0.5 && titleBox.top >= headerBox.top - 0.5 && titleBox.bottom <= headerBox.bottom + 0.5 && header.scrollHeight <= header.clientHeight + 1);
  })()`);
  await cdp.screenshot("mobile-directory-picker");
  await cdp.evaluate(`document.querySelector('[data-directory-cancel]:not(.icon-button)').click()`);
  await cdp.wait(`!document.querySelector('#directory-dialog').open`);
  await cdp.evaluate(`(() => {
    document.querySelector('#agent-transport').value = 'local-acp';
    document.querySelector('#agent-transport').dispatchEvent(new Event('change'));
    document.querySelector('#acp-env-add').click();
  })()`);
  const mobileCustom = await cdp.evaluate(`({
    fitsViewport: document.querySelector('#agent-dialog').getBoundingClientRect().width <= innerWidth,
    singleColumn: getComputedStyle(document.querySelector('#agent-form .form-grid')).gridTemplateColumns.split(' ').length === 1,
    customFieldsVisible: !document.querySelector('#acp-env-fields').hidden,
    customFits: document.querySelector('#acp-env-fields').getBoundingClientRect().right <= innerWidth && document.documentElement.scrollWidth <= innerWidth
  })`);
  const mobileForm = { ...mobileCustom, localFieldsVisible: mobileLocalFields };
  await cdp.screenshot("mobile-agent-dialog");
  await cdp.evaluate(`document.querySelector('[data-dialog-close="agent-dialog"]').click(); document.querySelector('[data-close="inspector"]').click()`);
  const inputFont = await cdp.evaluate(`({
    composer: parseFloat(getComputedStyle(document.querySelector('#message-input')).fontSize),
    field: parseFloat(getComputedStyle(document.querySelector('#agent-name-input')).fontSize)
  })`);

  // Final fixture block: long-instruction and terminal-unknown cards are
  // created last so they cannot leak into earlier sections or screenshots.
  delegatedInstruction.longViewport = await cdp.evaluate(`innerWidth === 390`);
  const longInstruction = `bounded instruction ${'detail '.repeat(260)}`.trim();
  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = ${JSON.stringify(`@Browser Team Pro QENBET_DELEGATE: @Helper Fake: ${longInstruction}`)};
    document.querySelector('#composer').requestSubmit();
  })()`);
  const longState = await stateUntil(url, (snapshot) => snapshot.executions.some((execution) => execution.promptText === longInstruction && execution.status === 'completed'));
  const longExecution = longState.executions.find((execution) => execution.promptText === longInstruction);
  const longTask = longState.tasks.find((task) => task.id === longExecution.taskId);
  if (!longTask) throw new Error('Long-instruction task is missing');
  await cdp.wait(`document.querySelector('.task-card[data-task-id="${longTask.id}"]')`);
  delegatedInstruction.longBounded = await cdp.evaluate(`(() => {
    const element = [...document.querySelectorAll('.execution-instruction-text')].find((node) => node.textContent === ${JSON.stringify(longInstruction)});
    if (!element) return false;
    const card = element.closest('.execution-card');
    const style = getComputedStyle(element);
    return Boolean(card?.classList.contains('execution-child-card'))
      && Boolean(element.closest('.execution-children'))
      && parseFloat(style.maxHeight) > 0
      && ['auto', 'scroll'].includes(style.overflowY)
      && element.scrollHeight > element.clientHeight
      && element.getBoundingClientRect().right <= innerWidth
      && document.documentElement.scrollWidth <= innerWidth;
  })()`);
  delegatedInstruction.longDiagnostic = await cdp.evaluate(`(() => {
    const element = [...document.querySelectorAll('.execution-instruction-text')].find((node) => node.textContent === ${JSON.stringify(longInstruction)});
    if (!element) return { found: false, instructionCount: document.querySelectorAll('.execution-instruction-text').length };
    const style = getComputedStyle(element);
    return { found: true, maxHeight: style.maxHeight, overflowY: style.overflowY, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, width: innerWidth };
  })()`);

  await cdp.evaluate(`(() => {
    document.querySelector('#message-input').value = '@Mini Fake garble observation probe';
    document.querySelector('#composer').requestSubmit();
  })()`);
  const terminalState = await stateUntil(url, (snapshot) => snapshot.executions.some((execution) => execution.status === 'unknown' && execution.error?.includes('malformed JSON')));
  const terminalExecution = terminalState.executions.find((execution) => execution.status === 'unknown' && execution.error?.includes('malformed JSON'));
  await cdp.wait(`document.querySelector('.execution-card[data-execution-id="${terminalExecution.id}"]')`);
  executionHistory.notRetryable = await cdp.evaluate(`(() => {
    const card = [...document.querySelectorAll('.execution-card')].find((candidate) => candidate.dataset.executionId === ${JSON.stringify(terminalExecution.id)});
    return Boolean(card?.querySelector('.execution-retry-unavailable')?.textContent === 'Not retryable'
      && !card.querySelector('.retry-execution')
      && card.querySelector('.execution-error')?.textContent.includes('malformed JSON'));
  })()`);

  // A pre-dispatch failure is retrySafe:false. The card must say Not
  // retryable rather than offering a retry that the Hub would reject.
  const deadProbeName = 'Dead Probe';
  let deadProbe = null;
  let deadProbeFailure = null;
  try {
    const deadResponse = await fetch(new URL('/api/agents', url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: deadProbeName,
        nodeId: 'mac-mini',
        transport: 'local-acp',
        command: '/nonexistent/qenbet-dead-probe',
        args: ['acp'],
        env: {},
        centralWorkspace: 'runtime/ui-validation/dead-probe-central',
        color: 'lavender',
        enabled: true,
      }),
    });
    if (!deadResponse.ok) throw new Error(`Failed-execution fixture creation failed: ${deadResponse.status} ${await deadResponse.text()}`);
    deadProbe = await deadResponse.json();
    await cdp.wait(`document.querySelector('#agent-list').textContent.includes(${JSON.stringify(deadProbeName)})`);
    await cdp.evaluate(`(() => {
      document.querySelector('#message-input').value = ${JSON.stringify(`@${deadProbeName} pre-dispatch failure acceptance`)};
      document.querySelector('#composer').requestSubmit();
    })()`);
    const deadState = await stateUntil(url, (snapshot) => snapshot.executions.some((execution) => execution.agentId === deadProbe.id && execution.status === 'failed' && execution.retrySafe === false));
    const deadExecution = deadState.executions.find((execution) => execution.agentId === deadProbe.id && execution.status === 'failed');
    await cdp.wait(`document.querySelector('.execution-card[data-execution-id="${deadExecution.id}"]')`);
    executionHistory.failedNotRetryable = await cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.execution-card')].find((candidate) => candidate.dataset.executionId === ${JSON.stringify(deadExecution.id)});
      return Boolean(card?.querySelector('.execution-retry-unavailable')?.textContent === 'Not retryable'
        && !card.querySelector('.retry-execution')
        && card.querySelector('.execution-error')?.textContent.includes('Execution failed'));
    })()`);
  } catch (error) {
    deadProbeFailure = error;
  }
  await cleanupAfter(deadProbeFailure, async () => {
    if (deadProbe?.id) {
      const deadDelete = await fetch(new URL(`/api/agents/${encodeURIComponent(deadProbe.id)}`, url), { method: 'DELETE' });
      if (!deadDelete.ok && deadDelete.status !== 404) throw new Error(`Failed-execution fixture cleanup failed: ${deadDelete.status} ${await deadDelete.text()}`);
      await cdp.wait(`!document.querySelector('#agent-list').textContent.includes(${JSON.stringify(deadProbeName)})`);
    }
  });

  const report = { url, desktop, attachmentUi, generated, thumbnailStability, supervision, directoryPicker, acpWorkspace, rootLookup, centralValidation, presetConversion, localFakeCentral, approvalDrafts, registered, disabled, removed, customAgent, roomScoped, roomReply, roomDrafts, roomLifecycle, teamCreated, teamAddressed, teamRowAddressed, teamEdited, taskUi, taskNavigation, delegatedInstruction, executionHistory, systemRoles, synthesisIds, labels, delegationHint, disabledTeam, disabledHealth, healthDetail, purposeVisibility, pickerOpen, budgetUi, links, drawer, mobile, mobileApproval, mobileQuestion, mobileProgress, mobileAttachment, mobileGenerated, mobileTask, mobileTeam, mobileForm, mobilePicker, inputFont, runtimeExceptions: failures };
  await writeFile(join(artifacts, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify(report, null, 2));
  const gateKeys = {
    systemRoles: ["mapped", "ids", "synthesis", "delegationWarning", "generic", "textPreserved", "noMessageKind"],
    synthesisIds: ["chips", "fullReachable", "noRawUuid", "taskCard", "labelChip", "jump"],
    labels: ["eyebrow", "stateLabel", "stateBrowse"],
    thumbnailStability: ["rendered", "sameUrl", "noRefetch", "noRevoke"],
    delegationHint: ["note", "syntax", "depth", "fanout", "taskScope", "fits"],
    disabledTeam: ["addressDisabled", "editEnabled", "editOpens", "row", "noChip", "addressLabel", "purpose", "messageAdded", "noExecution", "toast", "duplicate", "duplicateNoMessage", "duplicateNoExecution"],
    disabledHealth: ["hidden", "enabledShown"],
    healthDetail: ["sessionSaved", "miniChecked", "errorVisible", "errorChecked", "errorStatus"],
    purposeVisibility: ["seeded", "roomEdited", "team", "header", "placeholder", "headerFits", "headerMobile"],
    pickerOpen: ["openControl", "disabledUntilSelection", "selectionPreserved", "descends", "notNested", "useStillWorks", "mobileFit"],
    taskNavigation: ["parentScoped", "parentDiagnostic", "openControls", "rootOpen", "childOpen", "openDiagnostic", "copySuccessToast", "copyTrace", "copyDiagnostic", "copyFailureToast", "copyFallback", "copyUnsupported", "copyRefreshed"],
    executionHistory: ["heightBound", "historyFrom", "historyChain", "historyDiagnostic", "retryProvenance", "retryAlreadyUsed", "interruptedLabel", "transitionError", "transitionDiagnostic", "notRetryable", "failedNotRetryable"],
  };
  const gateGroups = { systemRoles, synthesisIds, labels, thumbnailStability, delegationHint, disabledTeam, disabledHealth, healthDetail, purposeVisibility, pickerOpen, taskNavigation, executionHistory };
  for (const [name, keys] of Object.entries(gateKeys)) {
    const missing = keys.filter((key) => !Object.hasOwn(gateGroups[name], key));
    if (missing.length > 0) throw new Error(`Acceptance group ${name} is incomplete: missing ${missing.join(", ")}`);
  }
  if (desktop.rooms !== 1 || desktop.agents !== 2 || !desktop.railVisible || !desktop.inspectorVisible || desktop.horizontalOverflow || !desktop.replyVisible) throw new Error("Desktop acceptance failed");
  if (!Object.values(attachmentUi).every(Boolean)) throw new Error("Browser attachment acceptance failed");
  if (!Object.values(supervision).every(Boolean)) throw new Error("Browser supervision acceptance failed");
  if (!Object.values(acpWorkspace).every(Boolean)) throw new Error(`ACP workspace acceptance failed: ${JSON.stringify(acpWorkspace)}`);
  if (!Object.values(rootLookup).every(Boolean)) throw new Error(`Root lookup acceptance failed: ${JSON.stringify(rootLookup)}`);
  if (!Object.values(centralValidation).every(Boolean)) throw new Error(`Central workspace validation acceptance failed: ${JSON.stringify(centralValidation)}`);
  if (!Object.values(presetConversion).every(Boolean)) throw new Error(`ACP conversion acceptance failed: ${JSON.stringify(presetConversion)}`);
  if (!Object.values(localFakeCentral).every(Boolean)) throw new Error(`Local fake central workspace acceptance failed: ${JSON.stringify(localFakeCentral)}`);
  if (!Object.values(approvalDrafts).every(Boolean)) throw new Error(`Approval draft acceptance failed: ${JSON.stringify(approvalDrafts)}`);
  if (!Object.values(links).every(Boolean)) throw new Error(`Field guide link acceptance failed: ${JSON.stringify(links)}`);
  if (!registered || !disabled || !removed || !customAgent) throw new Error("Agent management acceptance failed");
  if (!Object.values(directoryPicker).every(Boolean)) throw new Error(`Directory picker acceptance failed: ${JSON.stringify(directoryPicker)}`);
  if (roomScoped.rooms !== 2 || !roomScoped.mini || !roomScoped.dellExcluded || !roomReply || !Object.values(roomDrafts).every(Boolean) || !Object.values(roomLifecycle).every(Boolean)) throw new Error(`Room management acceptance failed: ${JSON.stringify({ roomScoped, roomReply, roomDrafts, roomLifecycle })}`);
  if (!Object.values(teamCreated).every(Boolean) || !teamAddressed || !teamRowAddressed || !Object.values(teamEdited).every(Boolean)) throw new Error("Team management acceptance failed");
  if (!Object.values(taskUi).every(Boolean)) throw new Error("Task card acceptance failed");
  if (!Object.values(taskNavigation).every(Boolean)) throw new Error(`Task navigation acceptance failed: ${JSON.stringify(taskNavigation)}`);
  if (!Object.values(delegatedInstruction).every(Boolean)) throw new Error(`Delegated instruction acceptance failed: ${JSON.stringify(delegatedInstruction)}`);
  if (!Object.values(executionHistory).every(Boolean)) throw new Error(`Execution history acceptance failed: ${JSON.stringify(executionHistory)}`);
  if (!Object.values(systemRoles).every(Boolean)) throw new Error(`System role acceptance failed: ${JSON.stringify(systemRoles)}`);
  if (!Object.values(synthesisIds).every(Boolean)) throw new Error(`Synthesis identifier acceptance failed: ${JSON.stringify(synthesisIds)}`);
  if (!Object.values(labels).every(Boolean)) throw new Error(`Label acceptance failed: ${JSON.stringify(labels)}`);
  if (!Object.values(thumbnailStability).every(Boolean)) throw new Error(`Thumbnail stability acceptance failed: ${JSON.stringify(thumbnailStability)}`);
  if (!Object.values(delegationHint).every(Boolean)) throw new Error(`Delegation hint acceptance failed: ${JSON.stringify(delegationHint)}`);
  if (!Object.values(disabledTeam).every(Boolean)) throw new Error(`Disabled team acceptance failed: ${JSON.stringify(disabledTeam)}`);
  if (!Object.values(disabledHealth).every(Boolean)) throw new Error(`Disabled agent health acceptance failed: ${JSON.stringify(disabledHealth)}`);
  if (!Object.values(healthDetail).every(Boolean)) throw new Error(`Health detail acceptance failed: ${JSON.stringify(healthDetail)}`);
  if (!Object.values(purposeVisibility).every(Boolean)) throw new Error(`Purpose visibility acceptance failed: ${JSON.stringify(purposeVisibility)}`);
  if (!Object.values(pickerOpen).every(Boolean)) throw new Error(`Directory open acceptance failed: ${JSON.stringify(pickerOpen)}`);
  if (!budgetUi.usage || !budgetUi.exhausted || !budgetUi.warning || !budgetUi.rows || !budgetUi.synthesis || !budgetUi.fitsViewport || budgetUi.horizontalOverflow) throw new Error("Task budget acceptance failed");
  if (!drawer.inspectorOpen || !drawer.backdropVisible || drawer.horizontalOverflow) throw new Error("Mobile drawer acceptance failed");
  if (!mobile.railHidden || !mobile.inspectorClosed || !mobile.armySelected || !mobile.addressed || mobile.horizontalOverflow) throw new Error("Mobile acceptance failed");
  if (!mobileApproval || !mobileQuestion || !mobileProgress || !mobileAttachment || !mobileGenerated) throw new Error("Mobile interaction acceptance failed");
  if (!mobileTask.fits || !mobileTask.rows || !mobileTask.child || !mobileTask.synthesis || !mobileTask.budget || !mobileTask.exhaustedBudget || mobileTask.horizontalOverflow) throw new Error("Mobile task acceptance failed");
  if (!mobileTeam.fitsViewport || !mobileTeam.optionsFit || !mobileTeam.chip || mobileTeam.horizontalOverflow) throw new Error("Mobile team acceptance failed");
  if (!mobileForm.fitsViewport || !mobileForm.singleColumn || !mobileForm.localFieldsVisible || !mobileForm.customFieldsVisible || !mobileForm.customFits) throw new Error("Mobile form acceptance failed");
  if (!mobilePicker.fitsViewport || !mobilePicker.listFits || mobilePicker.horizontalOverflow) throw new Error("Mobile directory picker acceptance failed");
  if (inputFont.composer < 16 || inputFont.field < 16) throw new Error("Form controls must use at least 16px text");
  if (failures.length) throw new Error("Browser runtime exceptions occurred");
} finally {
  if (socket?.readyState === WebSocket.OPEN) socket.close();
  await stop(chrome).catch((error) => console.error(error.message));
  await stop(dev).catch((error) => console.error(error.message));
  await rm(profile, { recursive: true, force: true });
}
