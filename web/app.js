import { formatArguments, parseArguments } from "./args.mjs";
import { contentEntries, displayName, hasDetail } from "./presentation.mjs";

const messagesElement = document.querySelector("#messages");
const input = document.querySelector("#message-input");
const composer = document.querySelector("#composer");
const sendButton = document.querySelector("#send-button");
const attachmentInput = document.querySelector("#attachment-input");
const attachmentButton = document.querySelector("#attachment-button");
const attachmentList = document.querySelector("#attachment-list");
const agentList = document.querySelector("#agent-list");
const roomList = document.querySelector("#room-list");
const mentionRow = document.querySelector("#mention-row");
const mentionSuggestions = document.querySelector("#mention-suggestions");
const connectionState = document.querySelector("#connection-state");
const toast = document.querySelector("#toast");
let state = { rooms: [], agents: [], nodes: null, teams: [], tasks: [], messages: [], executions: [], approvals: [] };
let nodesError = null;
let editingNodeId = null;
let registeringNodeId = null;
let nodeAgentListing = null;
let currentRoomId = "army";
try { currentRoomId = localStorage.getItem("qenbet.room") || "army"; } catch {}
let toastTimer;
let firstRender = true;
let selectedAttachments = [];
let sending = false;
let centralWorkspaceAuthored = false;
const roomDrafts = new Map();
const questionDrafts = new Map();
let mentionChoices = [];
let mentionChoiceIndex = 0;
let mentionTokenStart = -1;

function showToast(text) {
  toast.textContent = text;
  toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.hidden = true; }, 5000);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const SYSTEM_ROLE_LABELS = { system: "SYSTEM", synthesis: "SYNTHESIS", delegationWarning: "DELEGATION WARNING" };

function systemRole(message) {
  if (message.synthesis === true) return "synthesis";
  if (message.delegationWarning === true) return "delegationWarning";
  return "system";
}

async function api(path, options = {}) {
  const response = await fetch(path, { cache: "no-store", ...options });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error ?? `Request failed (${response.status})`);
    error.status = response.status;
    error.code = result.code;
    error.details = result;
    throw error;
  }
  return result;
}

function formatBytes(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KiB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MiB`;
}

function fileMediaType(file) {
  const extension = file.name.toLowerCase().match(/\.[^.]+$/)?.[0];
  return ({
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".json": "application/json",
    ".pdf": "application/pdf",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
  })[extension] ?? null;
}

function updateComposerState() {
  sendButton.disabled = sending || selectedAttachments.some((attachment) => attachment.status !== "ready");
  attachmentButton.disabled = sending || selectedAttachments.length >= (state.limits?.maxAttachmentsPerMessage ?? 4);
}

function renderAttachments() {
  attachmentList.replaceChildren();
  attachmentList.hidden = selectedAttachments.length === 0;
  for (const item of selectedAttachments) {
    const chip = element("div", "attachment-chip");
    chip.dataset.status = item.status;
    chip.dataset.clientAttachmentId = item.clientId;
    chip.append(element("span", "attachment-chip-name", item.file.name));
    const status = item.status === "ready"
      ? `${formatBytes(item.file.size)} · READY · SHA-256 ${item.attachment.sha256.slice(0, 12)}…`
      : item.status === "error" ? `${formatBytes(item.file.size)} · ${item.error}` : `${formatBytes(item.file.size)} · UPLOADING`;
    chip.append(element("span", "attachment-chip-meta", status));
    const remove = element("button", "attachment-remove", "×");
    remove.type = "button";
    remove.disabled = sending;
    remove.setAttribute("aria-label", `Remove ${item.file.name}`);
    remove.addEventListener("click", async () => {
      if (item.status === "uploading") item.controller?.abort();
      else if (item.status === "ready" && item.attachment) {
        try {
          await api(`/api/attachments/${encodeURIComponent(item.attachment.id)}`, { method: "DELETE" });
        } catch (error) {
          if (error.status !== 404) {
            showToast(error.message);
            return;
          }
        }
      }
      selectedAttachments = selectedAttachments.filter((candidate) => candidate.clientId !== item.clientId);
      renderAttachments();
      renderRooms();
      renderHeader();
    });
    chip.append(remove);
    attachmentList.append(chip);
  }
  updateComposerState();
}

async function uploadSelectedAttachment(item) {
  try {
    const response = await fetch(`/api/rooms/${encodeURIComponent(item.roomId)}/attachments`, {
      method: "POST",
      cache: "no-store",
      headers: {
        "Content-Type": "application/octet-stream",
        "X-Attachment-Name": encodeURIComponent(item.file.name),
        "X-Attachment-Media-Type": item.mediaType,
        "X-Client-Attachment-Id": item.clientId,
      },
      body: item.file,
      signal: item.controller.signal,
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error ?? `Upload failed (${response.status})`);
    item.attachment = result.attachment;
    item.status = "ready";
  } catch (error) {
    if (error.name === "AbortError") return;
    item.status = "error";
    item.error = error.message;
  }
  renderAttachments();
}

function selectAttachments(files) {
  const maximum = state.limits?.maxAttachmentsPerMessage ?? 4;
  const maximumBytes = state.limits?.maxAttachmentBytes ?? 8 * 1024 * 1024;
  for (const file of files) {
    if (selectedAttachments.length >= maximum) {
      showToast(`A message can carry at most ${maximum} attachments.`);
      break;
    }
    const mediaType = fileMediaType(file);
    if (!mediaType) {
      showToast(`${file.name}: use TXT, MD, CSV, JSON, PDF, PNG, or JPEG.`);
      continue;
    }
    if (!file.size || file.size > maximumBytes) {
      showToast(`${file.name}: files must be between 1 byte and ${formatBytes(maximumBytes)}.`);
      continue;
    }
    const item = { clientId: crypto.randomUUID(), roomId: currentRoomId, file, mediaType, status: "uploading", attachment: null, error: null, controller: new AbortController() };
    selectedAttachments.push(item);
    void uploadSelectedAttachment(item);
  }
  renderAttachments();
  renderRooms();
  renderHeader();
}

function currentRoom() {
  return state.rooms.find((room) => room.id === currentRoomId) ?? state.rooms[0];
}

function members(room = currentRoom()) {
  if (!room) return [];
  return state.agents.filter((agent) => agent.enabled && (room.global || room.agentIds.includes(agent.id)));
}

function roomTeams(room = currentRoom()) {
  if (!room) return [];
  const enabled = new Set(members(room).map((agent) => agent.id));
  return (state.teams ?? []).filter((team) => team.enabled && team.memberIds.some((id) => enabled.has(id)));
}

function teamLeadName(team) {
  return state.agents.find((agent) => agent.id === team.leadAgentId)?.name ?? "No lead";
}

function time(value) {
  return new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(new Date(value));
}

function initials(name) {
  return name.split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase();
}

function saveComposerDraft() {
  if (input.value) roomDrafts.set(currentRoomId, input.value);
  else roomDrafts.delete(currentRoomId);
}

function restoreComposerDraft() {
  input.value = roomDrafts.get(currentRoomId) ?? "";
  input.style.height = "auto";
  if (input.value) input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
}

function switchRoom(roomId) {
  if (roomId !== currentRoomId) {
    saveComposerDraft();
    currentRoomId = roomId;
    try { localStorage.setItem("qenbet.room", roomId); } catch {}
    restoreComposerDraft();
  }
  firstRender = true;
  renderAll();
  closeDrawers();
}

function renderRooms() {
  document.querySelector("#room-count").textContent = String(state.rooms.length).padStart(2, "0");
  roomList.replaceChildren();
  for (const room of state.rooms) {
    const row = element("button", `room-row${room.id === currentRoomId ? " active" : ""}`);
    row.type = "button";
    row.disabled = selectedAttachments.length > 0;
    row.setAttribute("aria-label", `Open ${room.name} room`);
    if (room.id === currentRoomId) row.setAttribute("aria-current", "page");
    row.append(element("span", "room-mark", room.name.slice(0, 1).toUpperCase()));
    const identity = element("span");
    identity.append(element("strong", "", room.name), element("small", "", room.global ? "All machines. One thread." : `${room.agentIds.length} selected members`));
    row.append(identity);
    const pending = state.approvals.filter((approval) => approval.status === "pending" && approval.roomId === room.id).length;
    if (pending) {
      row.append(element("span", "room-badge", String(pending)));
      row.setAttribute("aria-label", `Open ${room.name} room, ${pending} pending decision${pending === 1 ? "" : "s"}`);
    }
    row.addEventListener("click", () => switchRoom(room.id));
    roomList.append(row);
  }
}

function renderHeader() {
  const room = currentRoom();
  if (!room) return;
  document.querySelector("#room-name").textContent = room.name;
  document.querySelector("#room-eyebrow").textContent = room.global ? "GLOBAL ARMY ROOM" : "PROJECT ROOM";
  document.querySelector("#room-membership").textContent = room.global ? "/ all agents" : `/ ${members(room).length} active members`;
  const purposeText = document.querySelector("#room-purpose-text");
  purposeText.textContent = room.purpose?.trim() || "No purpose set";
  purposeText.title = room.purpose?.trim() || "";
  document.querySelector("#add-room-button").disabled = selectedAttachments.length > 0;
  document.querySelector("#edit-room-button").disabled = selectedAttachments.length > 0;
  const pending = state.approvals.filter((approval) => approval.status === "pending").length;
  document.title = `${pending ? `(${pending}) ` : ""}Qenbet — ${room.name}`;
}

function operationDetail(container, label, value) {
  if (!hasDetail(value)) return;
  container.append(element("span", "approval-detail-label", label), element("pre", "approval-operation", value));
}

function renderOperation(decision, operation) {
  if (!operation) return;
  const raw = operation.rawInput;
  if (typeof raw?.command === "string") operationDetail(decision, "Command", raw.command);
  if (Array.isArray(raw?.command)) operationDetail(decision, "Command (argv)", raw.command.join("\n"));
  if (hasDetail(raw)) operationDetail(decision, "Complete operation input", JSON.stringify(raw, null, 2));
  if (hasDetail(operation.locations)) {
    if (Array.isArray(operation.locations)) {
      const paths = operation.locations.map((location) => `${location.path ?? "(no path)"}${location.line !== undefined ? `:${location.line}` : ""}`).join("\n");
      operationDetail(decision, "Paths and locations", paths);
    }
    operationDetail(decision, "Complete location data", JSON.stringify(operation.locations, null, 2));
  }
  for (const entry of contentEntries(operation.content)) {
    if (entry.kind === "diff") {
      operationDetail(decision, `Diff · ${entry.path}`, `--- old text\n${entry.oldText}\n+++ new text\n${entry.newText}`);
    } else if (entry.kind === "text") {
      operationDetail(decision, "Operation details", entry.text);
    } else {
      operationDetail(decision, "Content item", JSON.stringify(entry.data, null, 2));
    }
  }
  if (hasDetail(operation.rawOutput)) operationDetail(decision, "Complete operation output", JSON.stringify(operation.rawOutput, null, 2));
}

function questionChoices(schema, multiple = false) {
  if (schema.enum) return schema.enum.map((value) => ({ const: value, title: value }));
  return schema[multiple ? "anyOf" : "oneOf"] ?? null;
}

function questionField(key, schema, required) {
  const wrapper = element("label", "field question-field");
  wrapper.append(element("span", "", `${schema.title || key}${required ? " *" : ""}`));
  if (schema.description) wrapper.append(element("small", "question-description", schema.description));
  const choices = schema.type === "array" ? questionChoices(schema.items, true) : questionChoices(schema);
  let control;
  if (choices) {
    control = element("select");
    control.multiple = schema.type === "array";
    if (!control.multiple && !required) control.append(element("option", "", "No answer"));
    for (const choice of choices) {
      const option = element("option", "", choice.title);
      option.value = choice.const;
      control.append(option);
    }
    if (schema.default !== undefined) {
      if (control.multiple) {
        for (const option of control.options) option.selected = schema.default.includes?.(option.value) ?? false;
      } else control.value = schema.default;
    }
  } else if (schema.type === "boolean") {
    control = element("input");
    control.type = "checkbox";
    control.checked = schema.default === true;
  } else {
    control = element("input");
    control.type = schema.type === "number" || schema.type === "integer" ? "number" : "text";
    if (schema.type === "integer") control.step = "1";
    if (schema.type === "number") control.step = "any";
    if (schema.minimum !== undefined) control.min = String(schema.minimum);
    if (schema.maximum !== undefined) control.max = String(schema.maximum);
    if (schema.minLength !== undefined) control.minLength = schema.minLength;
    if (schema.maxLength !== undefined) control.maxLength = schema.maxLength;
    if (schema.pattern !== undefined) control.pattern = schema.pattern;
    if (schema.default !== undefined) control.value = String(schema.default);
  }
  control.name = key;
  control.dataset.questionField = key;
  control.dataset.questionType = schema.type;
  if (required && schema.type !== "boolean" && !control.multiple) control.required = true;
  wrapper.append(control);
  if (schema.pattern) wrapper.append(element("small", "question-description", `Expected pattern: ${schema.pattern}`));
  return wrapper;
}

function questionAnswers(form) {
  const content = {};
  for (const control of form.querySelectorAll("[data-question-field]")) {
    const key = control.dataset.questionField;
    if (control.multiple) content[key] = [...control.selectedOptions].map((option) => option.value);
    else if (control.type === "checkbox") content[key] = control.checked;
    else if (control.type === "number") {
      if (control.value !== "") content[key] = Number(control.value);
    } else if (control.value !== "") content[key] = control.value;
  }
  return content;
}

function executionEvent(event) {
  const card = element("section", "execution-event");
  card.dataset.eventId = event.id;
  card.dataset.kind = event.kind;
  card.dataset.status = event.status;
  const header = element("div", "execution-event-header");
  const label = event.kind === "plan" ? "Plan" : event.kind === "warning" ? "Notice" : "Tool";
  header.append(
    element("strong", "", `${label} · ${event.title}`),
    element("span", `execution-event-status status-${event.status}`, event.status.toUpperCase()),
  );
  card.append(header, element("span", "execution-meta", `${event.nodeId} · ${time(event.updatedAt)}`));
  if (event.kind === "plan") {
    const entries = element("ol", "execution-plan");
    for (const entry of event.entries ?? []) {
      const item = element("li", "execution-plan-entry");
      item.dataset.status = entry.status;
      item.append(element("span", "", entry.content), element("small", "execution-meta", `${entry.status}${entry.priority ? ` · ${entry.priority}` : ""}`));
      entries.append(item);
    }
    card.append(entries);
  } else if (event.kind === "warning") {
    const list = element("ul", "execution-warning");
    for (const entry of event.entries ?? []) list.append(element("li", "", entry));
    card.append(list);
  } else renderOperation(card, event.operation);
  return card;
}

function executionNodeLabel(execution, agent) {
  const message = execution.resultMessageId
    ? state.messages.find((candidate) => candidate.id === execution.resultMessageId)
    : null;
  const event = (execution.events ?? []).find((candidate) => candidate.nodeId);
  return message?.nodeId ?? event?.nodeId ?? agent?.nodeId ?? "unknown node";
}

function executionCard(execution) {
  const agent = state.agents.find((candidate) => candidate.id === execution.agentId);
  const card = element("article", `execution-card${execution.parentExecutionId ? " execution-child-card" : ""}`);
  card.dataset.executionId = execution.id;
  card.dataset.status = execution.status;
  card.dataset.depth = String(execution.depth ?? 0);
  const history = Array.isArray(execution.history) ? execution.history : [];
  card.title = history.map((entry) => `${entry.to} · ${entry.at}`).join("\n");
  const identity = element("div", "execution-identity");
  const agentName = displayName(agent, execution.agentName);
  const parentExecution = execution.parentExecutionId
    ? state.executions.find((candidate) => candidate.id === execution.parentExecutionId)
    : null;
  const parentAgent = execution.delegatedBy ? state.agents.find((candidate) => candidate.id === execution.delegatedBy) : null;
  const delegation = execution.parentExecutionId
    ? ` · delegated by ${displayName(parentAgent, parentExecution?.agentName)} · depth ${execution.depth ?? 1}`
    : "";
  identity.append(
    element("strong", "", agentName),
    element("span", "execution-meta", `${executionNodeLabel(execution, agent)} · attempt ${execution.attempt} · ${time(execution.updatedAt)}${delegation}`),
  );
  const status = element("span", `execution-status status-${execution.status}`, execution.status.toUpperCase());
  const controls = element("div", "execution-controls");
  if (["queued", "running", "waiting"].includes(execution.status)) {
    const stop = element("button", "execution-action stop-execution", "Stop");
    stop.type = "button";
    stop.addEventListener("click", async () => {
      stop.disabled = true;
      try {
        await api(`/api/executions/${encodeURIComponent(execution.id)}/stop`, { method: "POST" });
        await refresh();
        showToast("Execution stopped without retrying it.");
      } catch (error) { showToast(error.message); stop.disabled = false; }
    });
    controls.append(stop);
  }
  const alreadyRetried = state.executions.some((candidate) => candidate.retryOf === execution.id);
  if (execution.status === "failed" && execution.retrySafe && !alreadyRetried) {
    const retry = element("button", "execution-action retry-execution", "Safe retry");
    retry.type = "button";
    retry.addEventListener("click", async () => {
      retry.disabled = true;
      try {
        await api(`/api/executions/${encodeURIComponent(execution.id)}/retry`, { method: "POST" });
        await refresh();
        showToast("Safe retry started as a new execution attempt.");
      } catch (error) { showToast(error.message); retry.disabled = false; }
    });
    controls.append(retry);
  } else if (["failed", "interrupted", "unknown"].includes(execution.status)) {
    controls.append(element("span", "execution-retry-unavailable", alreadyRetried ? "Retry already used" : "Not retryable"));
  }
  card.append(identity, status, controls);
  if (execution.retryOf || alreadyRetried) {
    const provenance = element("div", "execution-retry-meta");
    if (execution.retryOf) provenance.append(element("span", "execution-retry-of", `retry of ${execution.retryOf}`));
    if (alreadyRetried) provenance.append(element("span", "execution-retried", "RETRIED"));
    card.append(provenance);
  }
  if (history.length) {
    const chain = element("div", "execution-history");
    chain.title = history
      .map((entry) => `${entry.from ?? "new"} → ${entry.to} · ${entry.at}${entry.error ? ` · ${entry.error}` : ""}`)
      .join("\n");
    for (const [index, entry] of history.entries()) {
      if (index) chain.append(element("span", "execution-history-arrow", "→"));
      const step = element("span", "execution-history-step", entry.to);
      step.title = `${entry.from ?? "new"} → ${entry.to} · ${entry.at}`;
      chain.append(step);
    }
    card.append(chain);
  }
  if (execution.parentExecutionId && typeof execution.promptText === "string" && execution.promptText.trim()) {
    const instruction = element("div", "execution-instruction");
    instruction.append(element("span", "execution-instruction-label", "DELEGATED INSTRUCTION"));
    instruction.append(element("blockquote", "execution-instruction-text", execution.promptText));
    card.append(instruction);
  }
  if (execution.error) card.append(element("div", "execution-error", execution.error));
  if (execution.events?.length) {
    const events = element("div", "execution-events");
    for (const event of execution.events) events.append(executionEvent(event));
    card.append(events);
  }
  for (const approval of state.approvals.filter((candidate) => candidate.executionId === execution.id)) {
    const decision = element("div", "approval-card");
    decision.dataset.approvalId = approval.id;
    decision.dataset.status = approval.status;
    decision.dataset.kind = approval.kind ?? "permission";
    decision.append(element("strong", "", approval.title));
    const selected = (approval.options ?? []).find((option) => option.id === approval.selectedOptionId);
    const detail = approval.status === "pending"
      ? approval.kind === "question" ? "Waiting for Mo · answer, decline, or cancel" : "Waiting for Mo · no further action until you decide"
      : `${approval.status.toUpperCase()}${selected ? ` · ${selected.label}` : ""}`;
    decision.append(element("span", "approval-meta", detail));
    if (approval.status === "pending") {
      const countdown = element("span", "approval-countdown");
      countdown.dataset.expiresAt = approval.expiresAt;
      decision.append(countdown);
    }
    renderOperation(decision, approval.operation);
    if (approval.form?.description) decision.append(element("span", "question-description", approval.form.description));
    const respond = async (payload) => {
      for (const candidate of decision.querySelectorAll("button")) candidate.disabled = true;
      try {
        await api(`/api/approvals/${encodeURIComponent(approval.id)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        await refresh();
        showToast("Response returned to the same agent session.");
      } catch (error) {
        showToast(error.message);
        for (const candidate of decision.querySelectorAll("button")) candidate.disabled = false;
      }
    };
    if (approval.status === "pending" && approval.kind === "question") {
      const form = element("form", "approval-question");
      for (const [key, schema] of Object.entries(approval.form.properties)) {
        form.append(questionField(key, schema, approval.form.required.includes(key)));
      }
      const actions = element("div", "approval-options");
      const submit = element("button", "execution-action approval-option question-submit", "Send answers");
      submit.type = "submit";
      const decline = element("button", "execution-action approval-option question-decline", "Decline");
      decline.type = "button";
      decline.dataset.questionAction = "decline";
      decline.addEventListener("click", () => respond({ action: "decline" }));
      const cancel = element("button", "execution-action approval-option question-cancel", "Cancel");
      cancel.type = "button";
      cancel.dataset.questionAction = "cancel";
      cancel.addEventListener("click", () => respond({ action: "cancel" }));
      actions.append(submit, decline, cancel);
      form.append(actions);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        if (!form.reportValidity()) return;
        void respond({ action: "accept", content: questionAnswers(form) });
      });
      decision.append(form);
    } else if (approval.status === "pending") {
      const options = element("div", "approval-options");
      for (const option of approval.options) {
        const button = element("button", "execution-action approval-option", option.label);
        button.type = "button";
        button.dataset.optionId = option.id;
        button.addEventListener("click", () => respond({ optionId: option.id }));
        options.append(button);
      }
      decision.append(options);
    } else {
      if (approval.responseContent) operationDetail(decision, "Submitted answers", JSON.stringify(approval.responseContent, null, 2));
      if (approval.error) decision.append(element("span", "approval-meta", approval.error));
    }
    card.append(decision);
  }
  const children = state.executions
    .filter((candidate) => candidate.parentExecutionId === execution.id)
    .sort((left, right) => (left.createdAt ?? "").localeCompare(right.createdAt ?? ""));
  if (children.length) {
    const nested = element("div", "execution-children");
    for (const child of children) nested.append(executionCard(child));
    card.append(nested);
  }
  return card;
}

const generatedObjectUrls = new Set();
function revokeGeneratedObjectUrls() {
  for (const url of generatedObjectUrls) URL.revokeObjectURL(url);
  generatedObjectUrls.clear();
}

function lazyGeneratedImage(image, attachment) {
  const load = () => {
    if (image.dataset.loaded || !image.isConnected) return;
    image.dataset.loaded = "true";
    fetch(`/api/attachments/${encodeURIComponent(attachment.id)}/content`)
      .then(async (response) => {
        if (!response.ok) throw new Error("Thumbnail unavailable.");
        const url = URL.createObjectURL(await response.blob());
        generatedObjectUrls.add(url);
        image.src = url;
      })
      .catch(() => { image.alt = `${attachment.name} (thumbnail unavailable)`; });
  };
  if ("IntersectionObserver" in window) {
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        load();
      }
    });
    observer.observe(image);
  } else load();
}

function generatedAttachmentCard(attachment, message) {
  const card = element("div", "message-attachment generated-attachment");
  card.dataset.attachmentId = attachment.id;
  card.dataset.origin = "generated";
  const header = element("div", "generated-header");
  header.append(element("span", "generated-badge", "GENERATED"), element("strong", "generated-name", attachment.name));
  const meta = element("small", "generated-meta", `${formatBytes(attachment.size)} · ${attachment.mediaType} · SHA-256 ${attachment.sha256.slice(0, 12)}…${message.nodeId ? ` · ${message.nodeId.toUpperCase()}` : ""}`);
  const link = element("a", "generated-download", "Download");
  link.href = `/api/attachments/${encodeURIComponent(attachment.id)}/content`;
  link.download = attachment.name;
  link.dataset.attachmentId = attachment.id;
  card.append(header, meta, link);
  if (["image/png", "image/jpeg"].includes(attachment.mediaType)) {
    const image = document.createElement("img");
    image.className = "generated-thumbnail";
    image.alt = attachment.name;
    image.loading = "lazy";
    card.append(image);
    lazyGeneratedImage(image, attachment);
  } else if (["text/plain", "text/markdown", "text/csv", "application/json"].includes(attachment.mediaType)) {
    const details = element("details", "generated-preview");
    const body = element("pre", "generated-preview-body");
    details.append(element("summary", "", "Preview"), body);
    details.addEventListener("toggle", () => {
      if (!details.open || details.dataset.loaded) return;
      details.dataset.loaded = "true";
      fetch(`/api/attachments/${encodeURIComponent(attachment.id)}/preview`)
        .then(async (response) => {
          if (!response.ok) {
            const value = await response.json().catch(() => ({}));
            throw new Error(value.error ?? "Preview unavailable.");
          }
          body.textContent = await response.text();
        })
        .catch((error) => { body.textContent = error.message; });
    });
    card.append(details);
  }
  return card;
}

function appendMessageAttachments(container, message) {
  if (!message.attachments?.length) return;
  const list = element("div", "message-attachments");
  for (const attachment of message.attachments) {
    if (attachment.origin === "generated") {
      list.append(generatedAttachmentCard(attachment, message));
      continue;
    }
    const link = element("a", "message-attachment", attachment.name);
    link.href = `/api/attachments/${encodeURIComponent(attachment.id)}/content`;
    link.download = attachment.name;
    link.dataset.attachmentId = attachment.id;
    link.append(element("small", "", `${formatBytes(attachment.size)} · ${attachment.mediaType} · SHA-256 ${attachment.sha256.slice(0, 12)}…`));
    list.append(link);
  }
  container.append(list);
}

function executionCardElement(executionId) {
  return [...messagesElement.querySelectorAll(".execution-card")].find((card) => card.dataset.executionId === executionId) ?? null;
}

function taskExecutionRow(executionId) {
  const execution = state.executions.find((candidate) => candidate.id === executionId);
  const agent = state.agents.find((candidate) => candidate.id === execution?.agentId);
  const status = execution?.status ?? "unknown";
  const depth = execution?.depth ?? 0;
  const agentName = execution ? displayName(agent, execution.agentName) : "Unknown agent";
  const row = element("li", `task-root${depth > 0 ? " task-root-child" : ""}`);
  row.dataset.executionId = executionId;
  row.dataset.status = status;
  row.dataset.depth = String(depth);
  row.append(element("span", "task-root-agent", `${depth > 0 ? "↳ " : ""}${agentName}`));
  row.append(element("span", `task-root-status status-${status}`, status.toUpperCase()));
  const open = element("button", "task-open-link", "Open");
  open.type = "button";
  open.setAttribute("aria-label", `Open the execution for ${agentName}`);
  open.addEventListener("click", () => {
    executionCardElement(executionId)?.scrollIntoView({ block: "center" });
  });
  row.append(open);
  if (execution?.parentExecutionId) {
    const parent = element("button", "task-parent-link", "Parent");
    parent.type = "button";
    parent.setAttribute("aria-label", `Jump to the parent execution of ${agentName}`);
    parent.addEventListener("click", () => {
      executionCardElement(execution.parentExecutionId)?.scrollIntoView({ block: "center" });
    });
    row.append(parent);
  }
  if (execution?.resultMessageId && state.messages.some((message) => message.id === execution.resultMessageId)) {
    const link = element("button", "task-reply-link", "Reply");
    link.type = "button";
    link.setAttribute("aria-label", `Jump to ${agentName} reply`);
    link.addEventListener("click", () => {
      const target = [...messagesElement.querySelectorAll("[data-message-id]")].find((node) => node.dataset.messageId === execution.resultMessageId);
      target?.scrollIntoView({ block: "center" });
    });
    row.append(link);
  } else if (execution?.error) {
    row.append(element("span", "task-root-error", execution.error.slice(0, 180)));
  }
  return row;
}

function taskCard(task) {
  const card = element("section", "task-card");
  card.dataset.taskId = task.id;
  card.dataset.status = task.status;
  card.setAttribute("aria-label", `Task ${task.teamName || "team"} ${task.status}`);
  const header = element("div", "task-header");
  header.append(
    element("span", "task-badge", "TASK"),
    element("strong", "task-team", task.teamName || "Team"),
    element("span", `execution-status status-${task.status}`, task.status.toUpperCase()),
  );
  card.append(header);
  const owner = state.agents.find((candidate) => candidate.id === task.ownerAgentId);
  const rootIds = new Set(task.rootExecutionIds ?? []);
  const executions = state.executions
    .filter((execution) => execution.taskId === task.id || rootIds.has(execution.id))
    .sort((left, right) => (left.depth ?? 0) - (right.depth ?? 0) || (left.createdAt ?? "").localeCompare(right.createdAt ?? ""));
  const count = executions.length;
  const copy = element("button", "task-copy", "Copy trace");
  copy.type = "button";
  copy.setAttribute("aria-label", `Copy the task trace and ${count} execution${count === 1 ? "" : "s"}`);
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(JSON.stringify({ task, executions }, null, 2));
      showToast(`Copied the task trace with ${count} execution${count === 1 ? "" : "s"}.`);
    } catch (error) {
      showToast(`Copy failed: ${error?.message ?? "clipboard unavailable"}.`);
    }
  });
  header.append(copy);
  const ownerName = task.ownerAgentId || task.ownerAgentName ? displayName(owner, task.ownerAgentName) : "UNASSIGNED";
  card.append(element("div", "task-meta", `OWNER ${ownerName} · ${count} EXECUTION${count === 1 ? "" : "S"}`));
  const turnsUsed = Number.isInteger(task.turnsUsed) ? task.turnsUsed : count;
  const maxTurns = Number.isInteger(task.maxTurns) && task.maxTurns > 0 ? task.maxTurns : 6;
  const exhausted = turnsUsed >= maxTurns;
  card.dataset.turnsUsed = String(turnsUsed);
  card.dataset.maxTurns = String(maxTurns);
  card.dataset.budgetExhausted = String(exhausted);
  const budget = element("div", `task-budget${exhausted ? " task-budget-exhausted" : ""}`);
  budget.setAttribute("aria-label", `Task budget ${turnsUsed} of ${maxTurns} turns used${exhausted ? ", exhausted" : ""}`);
  budget.append(
    element("span", "task-budget-label", "BUDGET"),
    element("span", "task-budget-usage", `${turnsUsed}/${maxTurns} TURNS`),
  );
  if (exhausted) budget.append(element("span", "task-budget-warning", "BUDGET EXHAUSTED · further delegation is blocked"));
  card.append(budget);
  const roots = element("ul", "task-roots");
  for (const execution of executions) roots.append(taskExecutionRow(execution.id));
  card.append(roots);
  const synthesis = state.messages.find((message) => message.id === task.synthesisMessageId);
  if (synthesis) {
    const block = element("div", "task-synthesis");
    block.append(element("div", "task-synthesis-label", "SYNTHESIS"), element("pre", "task-synthesis-text", synthesis.text));
    card.append(block);
  }
  return card;
}

function harvestQuestionDrafts() {
  for (const card of messagesElement.querySelectorAll('.approval-card[data-kind="question"][data-status="pending"]')) {
    const form = card.querySelector(".approval-question");
    if (!form) continue;
    const draft = { values: {}, focus: null, selectionStart: null, selectionEnd: null };
    for (const control of form.querySelectorAll("[data-question-field]")) {
      const key = control.dataset.questionField;
      if (!key) continue;
      if (control.multiple) draft.values[key] = [...control.selectedOptions].map((option) => option.value);
      else if (control.type === "checkbox") draft.values[key] = control.checked;
      else draft.values[key] = control.value;
      if (document.activeElement === control) {
        draft.focus = key;
        if (typeof control.selectionStart === "number") {
          draft.selectionStart = control.selectionStart;
          draft.selectionEnd = control.selectionEnd;
        }
      }
    }
    questionDrafts.set(card.dataset.approvalId, draft);
  }
  const pending = new Set(state.approvals
    .filter((approval) => approval.status === "pending" && approval.kind === "question")
    .map((approval) => approval.id));
  for (const id of questionDrafts.keys()) if (!pending.has(id)) questionDrafts.delete(id);
}

function restoreQuestionDrafts() {
  let focusTarget = null;
  for (const card of messagesElement.querySelectorAll('.approval-card[data-kind="question"][data-status="pending"]')) {
    const draft = questionDrafts.get(card.dataset.approvalId);
    const form = card.querySelector(".approval-question");
    if (!draft || !form) continue;
    for (const control of form.querySelectorAll("[data-question-field]")) {
      const key = control.dataset.questionField;
      if (!Object.hasOwn(draft.values, key)) continue;
      const value = draft.values[key];
      if (control.multiple) {
        const selected = new Set(Array.isArray(value) ? value : []);
        for (const option of control.options) option.selected = selected.has(option.value);
      } else if (control.type === "checkbox") control.checked = Boolean(value);
      else control.value = value;
      if (draft.focus === key) focusTarget = { control, start: draft.selectionStart, end: draft.selectionEnd };
    }
  }
  if (focusTarget) {
    focusTarget.control.focus({ preventScroll: true });
    if (focusTarget.start !== null) {
      try { focusTarget.control.setSelectionRange(focusTarget.start, focusTarget.end); } catch {}
    }
  }
}

function renderMessages() {
  const nearBottom = messagesElement.scrollHeight - messagesElement.scrollTop - messagesElement.clientHeight < 160;
  harvestQuestionDrafts();
  revokeGeneratedObjectUrls();
  messagesElement.replaceChildren();
  const visible = state.messages.filter((message) => message.roomId === currentRoomId);
  for (const message of visible) {
    if (message.authorType === "system") {
      const role = systemRole(message);
      const system = element("div", "message message-system");
      system.dataset.messageId = message.id;
      system.dataset.role = role;
      system.append(
        element("span", "message-role", SYSTEM_ROLE_LABELS[role]),
        element("span", "message-role-separator", "·"),
        element("span", "message-system-text", message.text),
      );
      messagesElement.append(system);
      continue;
    }
    if (message.authorType === "user") {
      const row = element("article", "message message-user");
      row.dataset.messageId = message.id;
      const bubble = element("div", "message-bubble");
      bubble.append(element("div", "message-text", message.text));
      appendMessageAttachments(bubble, message);
      bubble.append(element("div", "message-meta", `MO · ${time(message.createdAt)}`));
      row.append(bubble);
      messagesElement.append(row);
      const task = (state.tasks ?? []).find((candidate) => candidate.originId === message.id);
      if (task) messagesElement.append(taskCard(task));
      const related = state.executions.filter((execution) => execution.originId === message.id && !execution.parentExecutionId);
      if (related.length) {
        const list = element("div", "message execution-list");
        for (const execution of related) list.append(executionCard(execution));
        messagesElement.append(list);
      }
      continue;
    }
    const agent = state.agents.find((candidate) => candidate.id === message.authorId);
    const authorName = displayName(agent, message.authorName);
    const row = element("article", `message message-agent${message.authorType === "error" ? " message-error" : ""}`);
    row.dataset.messageId = message.id;
    row.append(element("div", `agent-avatar ${agent?.color ?? ""}`, initials(authorName)));
    const content = element("div");
    const heading = element("div", "message-heading");
    heading.append(element("span", "message-author", authorName));
    if (message.nodeId) heading.append(element("span", "node-tag", message.nodeId.toUpperCase()));
    heading.append(element("span", "message-meta", time(message.createdAt)));
    content.append(heading, element("div", "message-text", message.text));
    appendMessageAttachments(content, message);
    row.append(content);
    messagesElement.append(row);
  }
  restoreQuestionDrafts();
  if (firstRender || nearBottom) messagesElement.scrollTop = messagesElement.scrollHeight;
  firstRender = false;
}

function address(agentName) {
  const mention = `@${agentName}`;
  const existing = input.value.trimStart();
  input.value = existing.toLowerCase().startsWith(mention.toLowerCase()) ? input.value : `${mention} ${existing}`;
  input.focus();
  closeDrawers();
  updateMentionSuggestions();
}

// Names the mention parser knows about, including disabled or out-of-room
// agents: the parser consumes them even though they produce no recipients, so
// the suggestion scanner must agree on where a leading mention run ends.
function mentionNames() {
  return [
    ...(state.teams ?? []).map((team) => team.name.toLowerCase()),
    ...state.agents.map((agent) => agent.name.toLowerCase()),
  ];
}

function consumedMentionPrefix(text) {
  const names = mentionNames();
  let rest = text.toLowerCase();
  const lead = rest.length - rest.trimStart().length;
  let index = lead;
  rest = rest.slice(lead);
  if (!rest.startsWith("@")) return null;
  while (rest.startsWith("@")) {
    const match = names
      .filter((name) => rest.startsWith(`@${name}`))
      .map((name) => ({ name, end: 1 + name.length }))
      .filter(({ end }) => !/^[\p{L}\p{N}_@]/u.test(rest.slice(end)))
      .sort((left, right) => right.end - left.end)[0];
    const everyoneEnd = 9;
    if (/^@everyone(?![\p{L}\p{N}_@])/u.test(rest) && (!match || match.end <= everyoneEnd)) {
      index += everyoneEnd;
      rest = rest.slice(everyoneEnd);
    } else if (match) {
      index += match.end;
      rest = rest.slice(match.end);
    } else break;
    const separator = rest.match(/^[\s,;:.!?]+/u);
    if (separator) {
      index += separator[0].length;
      rest = rest.slice(separator[0].length);
    }
  }
  return index;
}

function hideMentionSuggestions() {
  mentionChoices = [];
  mentionChoiceIndex = 0;
  mentionTokenStart = -1;
  mentionSuggestions.hidden = true;
  mentionSuggestions.replaceChildren();
  input.setAttribute("aria-expanded", "false");
  input.removeAttribute("aria-activedescendant");
}

function renderMentionChoices() {
  mentionSuggestions.replaceChildren();
  mentionChoices.forEach((choice, index) => {
    const option = element("div", "mention-suggestion");
    option.setAttribute("role", "option");
    option.id = `mention-suggestion-${index}`;
    option.setAttribute("aria-selected", index === mentionChoiceIndex ? "true" : "false");
    option.append(
      element("span", "mention-suggestion-name", `@${choice.name}`),
      element("span", "mention-suggestion-kind", choice.kind),
    );
    option.addEventListener("mousedown", (event) => event.preventDefault());
    option.addEventListener("click", () => chooseMention(index));
    mentionSuggestions.append(option);
  });
  mentionSuggestions.hidden = false;
  input.setAttribute("aria-expanded", "true");
  input.setAttribute("aria-activedescendant", `mention-suggestion-${mentionChoiceIndex}`);
  mentionSuggestions.children[mentionChoiceIndex]?.scrollIntoView({ block: "nearest" });
}

function updateMentionSuggestions() {
  const value = input.value;
  const caret = input.selectionStart ?? value.length;
  const at = value.lastIndexOf("@", caret - 1);
  if (at < 0 || value.slice(at, caret).includes("\n")) {
    hideMentionSuggestions();
    return;
  }
  const before = value.slice(0, at);
  const consumed = before.trim() === "" ? before.length : consumedMentionPrefix(before);
  if (consumed !== before.length) {
    hideMentionSuggestions();
    return;
  }
  const query = value.slice(at + 1, caret);
  const roomMembers = members();
  const choices = [
    ...roomTeams().map((team) => ({ name: team.name, kind: "TEAM" })),
    ...roomMembers.map((agent) => ({ name: agent.name, kind: "AGENT" })),
    ...(roomMembers.length ? [{ name: "everyone", kind: "ROOM" }] : []),
  ].filter((choice) => choice.name.toLowerCase().startsWith(query.toLowerCase()));
  const finished = choices.length === 1 && choices[0].name.toLowerCase() === query.trimEnd().toLowerCase();
  if (!choices.length || finished) {
    hideMentionSuggestions();
    return;
  }
  const wasHidden = mentionSuggestions.hidden;
  mentionChoices = choices;
  if (wasHidden) mentionChoiceIndex = 0;
  else mentionChoiceIndex = Math.min(mentionChoiceIndex, choices.length - 1);
  mentionTokenStart = at;
  renderMentionChoices();
}

function moveMentionChoice(step) {
  if (!mentionChoices.length) return;
  mentionChoiceIndex = (mentionChoiceIndex + step + mentionChoices.length) % mentionChoices.length;
  for (const [index, option] of [...mentionSuggestions.children].entries()) {
    option.setAttribute("aria-selected", index === mentionChoiceIndex ? "true" : "false");
  }
  input.setAttribute("aria-activedescendant", `mention-suggestion-${mentionChoiceIndex}`);
  mentionSuggestions.children[mentionChoiceIndex]?.scrollIntoView({ block: "nearest" });
}

function chooseMention(index = mentionChoiceIndex) {
  const choice = mentionChoices[index];
  if (!choice || mentionTokenStart < 0) return;
  const caret = input.selectionEnd ?? input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, mentionTokenStart);
  const after = input.value.slice(caret);
  const insertion = `@${choice.name} `;
  input.value = `${before}${insertion}${after}`;
  const position = before.length + insertion.length;
  input.setSelectionRange(position, position);
  hideMentionSuggestions();
  input.focus();
}

function environmentRow(name = "", value = "") {
  const row = element("div", "env-row");
  const key = document.createElement("input");
  key.placeholder = "NAME";
  key.value = name;
  key.maxLength = 64;
  key.setAttribute("aria-label", "Environment name");
  const val = document.createElement("input");
  val.placeholder = "value";
  val.value = value;
  val.setAttribute("aria-label", name ? `Value for ${name}` : "Environment value");
  const remove = element("button", "icon-button");
  remove.type = "button";
  remove.textContent = "×";
  remove.setAttribute("aria-label", "Remove variable");
  remove.addEventListener("click", () => row.remove());
  row.append(key, val, remove);
  return row;
}

function renderEnvironment(env = {}) {
  document.querySelector("#acp-env-rows").replaceChildren(...Object.entries(env).map(([name, value]) => environmentRow(name, value)));
}

function addEnvironmentRow() {
  document.querySelector("#acp-env-rows").append(environmentRow());
}

function collectEnvironment() {
  const env = {};
  for (const row of document.querySelectorAll("#acp-env-rows .env-row")) {
    const [nameInput, valueInput] = row.querySelectorAll("input");
    const name = nameInput.value.trim();
    const value = valueInput.value;
    if (!name && !value) continue;
    if (!name) throw new Error("Environment variables need a name.");
    if (env[name] !== undefined) throw new Error(`Duplicate environment variable: ${name}.`);
    env[name] = value;
  }
  return env;
}

const TRANSPORT_LABELS = { "local-fake": "local-fake", "local-acp": "custom-acp", "remote-acp": "remote-acp" };
const CENTRAL_WORKSPACE_FALLBACK = "runtime/hub/central";
const DSH_PRESET = {
  command: "/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness",
  args: [
    "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js",
    "--profile",
    "acp",
  ],
  env: { ELECTRON_RUN_AS_NODE: "1" },
};

let directoryTargetId = null;
let directorySelectedPath = null;
let directoryParentPath = null;
let directoryLoadSerial = 0;
let directoryOpenSerial = 0;

function setDirectoryStatus(text, tone = "info") {
  const status = document.querySelector("#directory-status");
  status.textContent = text;
  status.dataset.tone = tone;
}

function closeDirectoryPicker() {
  const dialog = document.querySelector("#directory-dialog");
  if (dialog.open) dialog.close();
}

function selectDirectoryEntry(button, path) {
  directorySelectedPath = path;
  for (const row of document.querySelectorAll("#directory-list .directory-entry")) {
    row.setAttribute("aria-pressed", String(row === button));
  }
  const open = document.querySelector("#directory-open");
  if (open) open.disabled = false;
  setDirectoryStatus(`Selected ${button.querySelector(".directory-entry-name").textContent}.`);
}

function renderDirectory(data) {
  const list = document.querySelector("#directory-list");
  list.replaceChildren();
  if (data.entries.length === 0) {
    list.append(element("li", "directory-empty", "No subfolders here."));
  } else {
    for (const entry of data.entries) {
      const item = element("li");
      const button = element("button", "directory-entry");
      button.type = "button";
      button.dataset.path = entry.path;
      button.setAttribute("aria-pressed", "false");
      button.append(element("span", "directory-entry-mark", "DIR"));
      button.append(element("span", "directory-entry-name", entry.name));
      if (entry.symlink) button.append(element("span", "directory-entry-link", "LINK"));
      button.addEventListener("click", () => selectDirectoryEntry(button, entry.path));
      button.addEventListener("dblclick", () => { void loadDirectory(entry.path); });
      button.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        void loadDirectory(entry.path);
      });
      item.append(button);
      list.append(item);
    }
  }
  const count = data.entries.length;
  setDirectoryStatus(data.truncated ? `Showing the first ${count} folders; more are available.` : `${count} folder${count === 1 ? "" : "s"}.`);
}

async function loadDirectory(pathValue, { quiet = false } = {}) {
  const token = ++directoryLoadSerial;
  const list = document.querySelector("#directory-list");
  const use = document.querySelector("#directory-use");
  const up = document.querySelector("#directory-up");
  const open = document.querySelector("#directory-open");
  directorySelectedPath = null;
  directoryParentPath = null;
  use.disabled = true;
  up.disabled = true;
  if (open) open.disabled = true;
  list.replaceChildren();
  setDirectoryStatus("Loading folders…");
  try {
    const data = await api(`/api/fs/dirs?path=${encodeURIComponent(pathValue)}`);
    if (token !== directoryLoadSerial) return "superseded";
    const pathInput = document.querySelector("#directory-path");
    pathInput.value = data.path;
    pathInput.setSelectionRange(0, 0);
    pathInput.scrollLeft = 0;
    directoryParentPath = data.parent;
    up.disabled = !data.parent;
    directorySelectedPath = data.path;
    use.disabled = false;
    renderDirectory(data);
    return "loaded";
  } catch (error) {
    if (token !== directoryLoadSerial) return "superseded";
    use.disabled = true;
    if (!quiet) setDirectoryStatus(error.message, "error");
    return "failed";
  }
}

async function openDirectoryPicker(targetId) {
  const target = document.querySelector(`#${targetId}`);
  const dialog = document.querySelector("#directory-dialog");
  if (!target || !dialog) return;
  const openToken = ++directoryOpenSerial;
  directoryTargetId = targetId;
  const pathInput = document.querySelector("#directory-path");
  pathInput.value = target.value;
  dialog.showModal();
  pathInput.focus();
  pathInput.setSelectionRange(0, 0);
  const requested = target.value.trim();
  const loaded = await loadDirectory(requested, { quiet: Boolean(requested) });
  // A newer open, a later navigation, or a close supersedes this fallback.
  if (openToken !== directoryOpenSerial || !dialog.open) return;
  if (loaded !== "failed" || !requested) return;
  const fallback = await loadDirectory("");
  if (fallback !== "loaded" || openToken !== directoryOpenSerial || !dialog.open) return;
  setDirectoryStatus("Saved folder is unavailable; showing the repo root.", "notice");
}

function goDirectory() {
  void loadDirectory(document.querySelector("#directory-path").value);
}

// One non-recursive directory creation inside the folder currently shown.
// Success refreshes the listing and selects the new folder so the normal
// "Use this folder" action fills it; a refusal only updates the status line,
// keeping the previous selection intact.
let directoryCreateBusy = false;

async function createDirectoryEntry() {
  const input = document.querySelector("#directory-new-name");
  const button = document.querySelector("#directory-create");
  const name = input.value.trim();
  if (!name || directoryCreateBusy) return;
  const parent = document.querySelector("#directory-path").value;
  if (!parent) return;
  directoryCreateBusy = true;
  button.disabled = true;
  input.disabled = true;
  setDirectoryStatus(`Creating ${name}…`);
  try {
    const created = await api("/api/fs/dirs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parent, name }),
    });
    input.value = "";
    const loaded = await loadDirectory(parent);
    if (loaded !== "loaded") return;
    directorySelectedPath = created.path;
    const row = [...document.querySelectorAll("#directory-list .directory-entry")]
      .find((entry) => entry.dataset.path === created.path);
    if (row) {
      selectDirectoryEntry(row, created.path);
    } else {
      const use = document.querySelector("#directory-use");
      if (use) use.disabled = false;
      setDirectoryStatus(`Selected ${name}.`);
    }
  } catch (error) {
    // Keep the previous selection; only the status line changes.
    setDirectoryStatus(error.message, "error");
  } finally {
    directoryCreateBusy = false;
    button.disabled = false;
    input.disabled = false;
  }
}

document.querySelector("#directory-create").addEventListener("click", () => { void createDirectoryEntry(); });
document.querySelector("#directory-new-name").addEventListener("keydown", (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  void createDirectoryEntry();
});

document.querySelectorAll("[data-directory-target]").forEach((button) => {
  button.addEventListener("click", () => { void openDirectoryPicker(button.dataset.directoryTarget); });
});
document.querySelectorAll("[data-directory-cancel]").forEach((button) => {
  button.addEventListener("click", closeDirectoryPicker);
});
document.querySelector("#directory-form").addEventListener("submit", (event) => {
  event.preventDefault();
  goDirectory();
});
document.querySelector("#directory-go").addEventListener("click", goDirectory);
document.querySelector("#directory-up").addEventListener("click", () => {
  if (directoryParentPath) void loadDirectory(directoryParentPath);
});
document.querySelector("#directory-open").addEventListener("click", () => {
  if (directorySelectedPath) void loadDirectory(directorySelectedPath);
});
document.querySelectorAll("[data-directory-shortcut]").forEach((button) => {
  const shortcuts = { repo: "", home: "~", runtime: "runtime" };
  button.addEventListener("click", () => { void loadDirectory(shortcuts[button.dataset.directoryShortcut]); });
});
document.querySelector("#directory-use").addEventListener("click", () => {
  if (!directoryTargetId || !directorySelectedPath) return;
  const target = document.querySelector(`#${directoryTargetId}`);
  target.value = directorySelectedPath;
  if (directoryTargetId === "agent-central-workspace") {
    centralWorkspaceAuthored = true;
    target.setCustomValidity("");
  }
  closeDirectoryPicker();
});
document.querySelector("#directory-dialog").addEventListener("close", () => {
  const dialog = document.querySelector("#directory-dialog");
  // A close event can land after the picker is reopened; keep the new target.
  if (dialog.open) return;
  directoryLoadSerial += 1;
  const target = directoryTargetId ? document.querySelector(`#${directoryTargetId}`) : null;
  directoryTargetId = null;
  directorySelectedPath = null;
  directoryParentPath = null;
  document.querySelector("#directory-new-name").value = "";
  if (target) target.focus();
});

function openAgentDialog(agent = null) {
  const dialog = document.querySelector("#agent-dialog");
  const form = document.querySelector("#agent-form");
  form.reset();
  document.querySelector("#agent-dialog-title").textContent = agent ? `Edit ${agent.name}` : "Add an agent";
  document.querySelector("#agent-id").value = agent?.id ?? "";
  document.querySelector("#agent-name-input").value = agent?.name ?? "";
  populateAgentNodeSelect(agent?.nodeId ?? null);
  document.querySelector("#agent-transport").value = agent?.transport ?? "local-fake";
  document.querySelector("#agent-workspace").value = agent?.workspace ?? "";
  document.querySelector("#agent-state").value = agent?.state ?? "";
  document.querySelector("#agent-config").value = agent?.config ?? "";
  document.querySelector("#agent-command").value = agent?.command ?? "";
  document.querySelector("#agent-acp-args").value = formatArguments(agent?.args ?? []);
  renderEnvironment(agent?.env ?? {});
  document.querySelector("#agent-central-workspace").value = agent?.centralWorkspace ?? "";
  centralWorkspaceAuthored = false;
  document.querySelector("#agent-central-workspace").setCustomValidity("");
  document.querySelector("#agent-color").value = agent?.color ?? "yellow";
  document.querySelector("#agent-enabled").checked = agent?.enabled ?? true;
  document.querySelector("#remove-agent-button").hidden = !agent;
  updateTransportFields();
  dialog.showModal();
}

function openTeamDialog(team = null) {
  closeDrawers();
  const form = document.querySelector("#team-form");
  form.reset();
  document.querySelector("#team-id").value = team?.id ?? "";
  document.querySelector("#team-dialog-title").textContent = team ? `Edit ${team.name}` : "Create a team";
  document.querySelector("#save-team-button").textContent = team ? "Save team" : "Create team";
  document.querySelector("#team-name-input").value = team?.name ?? "";
  document.querySelector("#team-purpose-input").value = team?.purpose ?? "";
  document.querySelector("#team-enabled").checked = team?.enabled ?? true;
  const lead = document.querySelector("#team-lead-select");
  lead.replaceChildren(...state.agents.map((agent) => {
    const option = document.createElement("option");
    option.value = agent.id;
    option.textContent = `${agent.name}${agent.enabled ? "" : " (disabled)"}`;
    return option;
  }));
  lead.value = team?.leadAgentId ?? state.agents.find((agent) => agent.enabled)?.id ?? state.agents[0]?.id ?? "";
  const options = document.querySelector("#team-member-options");
  options.replaceChildren();
  for (const agent of state.agents) {
    const label = element("label", "member-option");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = agent.id;
    checkbox.checked = team ? team.memberIds.includes(agent.id) : agent.enabled;
    const identity = element("span");
    identity.append(element("strong", "", agent.name), element("small", "", `${agent.nodeId} · ${agent.enabled ? "enabled" : "disabled"}`));
    label.append(checkbox, identity);
    options.append(label);
  }
  lead.onchange = () => {
    for (const input of options.querySelectorAll("input")) {
      if (input.value === lead.value) input.checked = true;
    }
  };
  document.querySelector("#delete-team-button").hidden = !team;
  document.querySelector("#team-dialog").showModal();
}

const NODE_VERIFICATION_STALE_MS = 7 * 24 * 60 * 60 * 1_000;

function nodeVerification(node) {
  if (!node.lastVerifiedAt || !node.lastVerifiedHostname) {
    return { text: "NEVER VERIFIED · no authenticated handshake recorded", stale: false, observed: false };
  }
  const verifiedAt = new Date(node.lastVerifiedAt).getTime();
  const stale = Number.isFinite(verifiedAt) && Date.now() - verifiedAt > NODE_VERIFICATION_STALE_MS;
  const label = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(node.lastVerifiedAt));
  return {
    text: `${stale ? "STALE · " : "VERIFIED · "}${label} · ${node.lastVerifiedHostname}`,
    stale,
    observed: true,
  };
}

function nodeAgents(nodeId) {
  return (state.agents ?? []).filter((agent) => agent.nodeId === nodeId);
}

function openNodeDialog(node = null) {
  closeDrawers();
  const dialog = document.querySelector("#node-dialog");
  const form = document.querySelector("#node-form");
  form.reset();
  editingNodeId = node?.nodeId ?? null;
  const idField = document.querySelector("#node-id-input");
  idField.value = node?.nodeId ?? "";
  idField.disabled = Boolean(node);
  document.querySelector("#node-id-hint").textContent = node
    ? "Node IDs are immutable. Only the display name can change."
    : "Exact label used by agents and evidence. Immutable once created.";
  document.querySelector("#node-name-input").value = node?.name ?? "";
  document.querySelector("#node-dialog-title").textContent = node ? `Edit ${node.name}` : "Add a node";
  document.querySelector("#save-node-button").textContent = node ? "Save name" : "Add node";
  document.querySelector("#remove-node-button").hidden = !node;
  const error = document.querySelector("#node-dialog-error");
  error.hidden = true;
  error.textContent = "";
  const referenced = node ? nodeAgents(node.nodeId) : [];
  const inUse = document.querySelector("#node-in-use-note");
  inUse.hidden = referenced.length === 0;
  inUse.textContent = referenced.length
    ? `In use by ${referenced.length} agent${referenced.length === 1 ? "" : "s"}: ${referenced.map((agent) => `${agent.name} (${agent.id})`).join(", ")}. Removal is blocked until ${referenced.length === 1 ? "that agent is" : "those agents are"} reassigned or removed.`
    : "";
  const observer = document.querySelector("#node-observer");
  observer.hidden = !node;
  if (node) {
    const verification = nodeVerification(node);
    document.querySelector("#node-verified-text").textContent = verification.observed
      ? `${verification.stale ? "This handshake is stale." : "Clean authenticated handshake."} Last observed ${new Date(node.lastVerifiedAt).toLocaleString()} from ${node.lastVerifiedHostname}.`
      : "Never verified. A timestamp appears only after a clean authenticated handshake; none has been observed for this node.";
  }
  dialog.showModal();
}

// Self-service node agents. The dialog asks only for a name: the node resolves
// the approved program from its own configured source agent, and the Hub never
// sends a command, argument list, environment, workspace, or state path.
function setNodeAgentStatus(text, tone = "") {
  const status = document.querySelector("#node-agent-status");
  status.textContent = text;
  status.classList.toggle("node-dialog-error", tone === "error");
}

function nodeAgentErrorText(error, name = "this agent") {
  switch (error.code) {
    case "AGENT_NAME_TAKEN":
      return `An agent named "${name}" already exists. Choose a different name.`;
    case "NODE_FEATURE_UNSUPPORTED":
      return "This node's software does not support self-service registration yet. Upgrade the node, or add the agent manually with ADD AN AGENT.";
    case "REGISTRATION_DISABLED":
      return "Agent registration is turned off in this node's configuration. Enable its registration block and restart the node, then retry.";
    case "NODE_UNREACHABLE":
      return "The node is unreachable. Check that it is running and its connector is listening, then retry.";
    case "SOURCE_UNAVAILABLE":
      return "The node has no available source agent to copy. Enable one of its static agents, then retry.";
    case "REGISTRATION_ROLLED_BACK":
    case "ROLLBACK_FAILED":
    case "BOOTSTRAP_UNAVAILABLE":
    case "BOOTSTRAP_INVALID":
    default:
      return error.message;
  }
}

async function loadNodeAgentCapability() {
  const name = document.querySelector("#node-agent-name");
  const retry = document.querySelector("#node-agent-retry");
  const submit = document.querySelector("#node-agent-submit");
  retry.hidden = true;
  submit.disabled = true;
  name.disabled = true;
  nodeAgentListing = null;
  setNodeAgentStatus("Checking node capability…");
  let listing;
  try {
    listing = await api(`/api/nodes/${encodeURIComponent(registeringNodeId)}/agents`);
  } catch (error) {
    setNodeAgentStatus(nodeAgentErrorText(error), "error");
    retry.hidden = false;
    return;
  }
  if (!listing.supported) {
    const error = listing.error ?? { code: "NODE_FEATURE_UNSUPPORTED", message: "This node does not support self-service registration." };
    setNodeAgentStatus(nodeAgentErrorText(error), "error");
    retry.hidden = false;
    return;
  }
  nodeAgentListing = listing;
  const sources = Array.isArray(listing.sources) ? listing.sources : [];
  const capacity = Number.isInteger(listing.maxAgents) ? ` The node allows up to ${listing.maxAgents} registered agents.` : "";
  setNodeAgentStatus(`Ready. The node runs its approved program from ${sources.length ? sources.join(", ") : "its source agent"}.${capacity}`);
  name.disabled = false;
  submit.disabled = false;
  name.focus();
}

function openNodeAgentDialog(nodeId) {
  closeDrawers();
  registeringNodeId = nodeId;
  nodeAgentListing = null;
  const node = (state.nodes ?? []).find((candidate) => candidate.nodeId === nodeId);
  document.querySelector("#node-agent-node").textContent = node ? `${node.name} · ${node.nodeId}` : nodeId;
  document.querySelector("#node-agent-form").reset();
  document.querySelector("#node-agent-name").disabled = true;
  document.querySelector("#node-agent-submit").disabled = true;
  document.querySelector("#node-agent-retry").hidden = true;
  setNodeAgentStatus("Checking node capability…");
  document.querySelector("#node-agent-dialog").showModal();
  void loadNodeAgentCapability();
}

function updateAgentNodeHint() {  const select = document.querySelector("#agent-node-input");
  const hint = document.querySelector("#agent-node-hint");
  const selected = select.selectedOptions[0];
  const unregistered = selected?.dataset.unregistered === "true";
  select.setCustomValidity(unregistered ? "Choose a registered node. Agents on an unregistered node fail closed." : "");
  if (!(state.nodes ?? []).length) {
    hint.textContent = "No nodes are registered. Add one in the NODES panel before registering an agent.";
  } else if (unregistered) {
    hint.textContent = "This node is not registered. Choose a registered node; unregistered agents fail closed.";
  } else {
    hint.textContent = "Agents execute only on a registered node. Node IDs are immutable.";
  }
}

function populateAgentNodeSelect(currentNodeId = null) {
  const select = document.querySelector("#agent-node-input");
  select.replaceChildren();
  const nodes = state.nodes ?? [];
  const missing = Boolean(currentNodeId) && !nodes.some((node) => node.nodeId === currentNodeId);
  if (missing) {
    const option = document.createElement("option");
    option.value = currentNodeId;
    option.textContent = `${currentNodeId} · NOT REGISTERED`;
    option.dataset.unregistered = "true";
    select.append(option);
  }
  for (const node of nodes) {
    const option = document.createElement("option");
    option.value = node.nodeId;
    option.textContent = `${node.name} · ${node.nodeId}`;
    select.append(option);
  }
  if (!nodes.length && !missing) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "No registered nodes — add one first";
    select.append(option);
  }
  select.value = currentNodeId && [...select.options].some((option) => option.value === currentNodeId)
    ? currentNodeId
    : nodes[0]?.nodeId ?? "";
  updateAgentNodeHint();
}

function renderAgents() {
  document.querySelector("#army-count").textContent = String(state.agents.length).padStart(2, "0");
  agentList.replaceChildren();
  for (const agent of state.agents) {
    const row = element("div", "agent-row");
    const addressButton = element("button", "agent-address");
    addressButton.type = "button";
    addressButton.disabled = !agent.enabled;
    addressButton.setAttribute("aria-label", agent.enabled ? `Mention ${agent.name} on ${agent.nodeId}` : `${agent.name} is disabled`);
    addressButton.append(element("span", `agent-presence ${agent.color}`));
    const identity = element("span");
    const name = element("span", "agent-name", agent.name);
    const health = agent.enabled ? agent.health?.status ?? "unknown" : "disabled";
    const labels = { unknown: "UNTESTED", checking: "CHECKING", available: "AVAILABLE", unavailable: "OFFLINE", misconfigured: "CONFIG", disabled: "DISABLED" };
    const badge = element("span", `agent-status health-${health}`, labels[health] ?? health.toUpperCase());
    const healthError = typeof agent.health?.error === "string" ? agent.health.error.trim() : "";
    if (healthError) badge.title = healthError;
    name.append(badge);
    const unregistered = agent.nodeRegistered === false;
    const nodeLine = `${agent.nodeId}${agent.sessionReady ? " · session saved" : ""}${unregistered ? " · NODE NOT REGISTERED" : ""}`;
    const node = element("span", `agent-node${unregistered ? " agent-node-unregistered" : ""}`, nodeLine);
    if (unregistered) {
      node.title = "This node is not registered; the agent fails closed with a configuration error.";
      node.setAttribute("aria-label", `${nodeLine}. This node is not registered; the agent fails closed.`);
    } else if (agent.sessionReady) {
      node.title = "Session saved: this agent can resume its stored ACP session.";
      node.setAttribute("aria-label", `${nodeLine}. Session saved; this agent can resume its stored ACP session.`);
    }
    identity.append(name, node);
    if (healthError) {
      const detail = element("span", "agent-health-error", `Why: ${healthError}`);
      detail.title = healthError;
      detail.setAttribute("aria-label", `Health error: ${healthError}`);
      identity.append(detail);
    }
    const healthChecked = agent.health?.checkedAt;
    if (healthChecked && agent.enabled) {
      const checkedLabel = `LAST CHECK · ${time(healthChecked)}`;
      const checked = element("span", "agent-health-checked", checkedLabel);
      checked.title = `Last checked ${new Date(healthChecked).toLocaleString()}`;
      identity.append(checked);
    }
    addressButton.append(identity, element("span", "agent-transport", TRANSPORT_LABELS[agent.transport] ?? agent.transport));
    addressButton.addEventListener("click", () => address(agent.name));
    const actions = element("div", "agent-actions");
    const test = element("button", "agent-test", health === "checking" ? "…" : "TEST");
    test.type = "button";
    test.disabled = !agent.enabled || health === "checking";
    test.setAttribute("aria-label", `Test ${agent.name} connectivity`);
    test.addEventListener("click", async () => {
      test.disabled = true;
      try {
        const result = await api(`/api/agents/${encodeURIComponent(agent.id)}/test`, { method: "POST" });
        await refresh();
        showToast(result.status === "available" ? `${agent.name} is available.` : `${agent.name}: ${result.error ?? result.status}`);
      } catch (error) { showToast(error.message); test.disabled = false; }
    });
    const edit = element("button", "agent-edit");
    edit.type = "button";
    edit.setAttribute("aria-label", `Edit ${agent.name}`);
    edit.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16-1 5 5-1L19 9l-4-4L4 16ZM13.5 6.5l4 4"/></svg>';
    edit.addEventListener("click", () => openAgentDialog(agent));
    actions.append(test, edit);
    row.append(addressButton, actions);
    agentList.append(row);
  }
}

function renderTeams() {
  document.querySelector("#team-count").textContent = String((state.teams ?? []).length).padStart(2, "0");
  const list = document.querySelector("#team-list");
  list.replaceChildren();
  for (const team of state.teams ?? []) {
    const row = element("div", "team-row");
    const addressButton = element("button", "team-address");
    addressButton.type = "button";
    addressButton.disabled = !team.enabled;
    addressButton.setAttribute("aria-label", team.enabled ? `Mention team ${team.name}` : `${team.name} is disabled and cannot be addressed`);
    const teamPurpose = element("span", "team-purpose", team.purpose?.trim() || "No purpose set");
    if (team.purpose?.trim()) teamPurpose.title = team.purpose.trim();
    addressButton.append(
      element("span", "team-name", team.name),
      teamPurpose,
      element("span", "team-meta", `${team.memberIds.length} member${team.memberIds.length === 1 ? "" : "s"} · lead ${teamLeadName(team)}${team.enabled ? "" : " · disabled"}`),
    );
    addressButton.addEventListener("click", () => address(team.name));
    const edit = element("button", "team-edit");
    edit.type = "button";
    edit.setAttribute("aria-label", `Edit team ${team.name}`);
    edit.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16-1 5 5-1L19 9l-4-4L4 16ZM13.5 6.5l4 4"/></svg>';
    edit.addEventListener("click", () => openTeamDialog(team));
    row.append(addressButton, edit);
    list.append(row);
  }
  const depth = state.limits?.maxDelegationDepth;
  const fanout = state.limits?.maxDelegationFanout;
  document.querySelector("#delegation-depth").textContent = Number.isFinite(depth) ? String(depth) : "—";
  document.querySelector("#delegation-fanout").textContent = Number.isFinite(fanout) ? String(fanout) : "—";
}

function renderNodes() {
  const list = document.querySelector("#node-list");
  const count = document.querySelector("#node-count");
  const warning = document.querySelector("#unregistered-node-warning");
  list.replaceChildren();
  const nodes = state.nodes;
  const unregistered = (state.agents ?? []).filter((agent) => agent.nodeRegistered === false);
  warning.hidden = unregistered.length === 0;
  if (unregistered.length) {
    warning.textContent = `${unregistered.length} agent${unregistered.length === 1 ? "" : "s"} reference${unregistered.length === 1 ? "s" : ""} an unregistered node: ${unregistered.map((agent) => `${agent.name} (${agent.id})`).join(", ")}. They fail closed with a configuration error until the node is added or the agent is reassigned.`;
  }
  if (nodesError) {
    const permission = nodesError.status === 403;
    count.textContent = "!";
    list.dataset.nodeState = permission ? "permission" : "error";
    const block = element("div", "node-error");
    block.append(element("strong", "", permission ? "PERMISSION REJECTED" : "NODES UNAVAILABLE"));
    block.append(element("span", "", permission
      ? `The local origin guard refused this request. ${nodesError.message}`
      : nodesError.message || "The node list could not be loaded."));
    const retry = element("button", "text-button", "RETRY");
    retry.type = "button";
    retry.addEventListener("click", () => { nodesError = null; renderNodes(); refresh(); });
    block.append(retry);
    list.append(block);
    return;
  }
  if (nodes === null || nodes === undefined) {
    count.textContent = "—";
    list.dataset.nodeState = "loading";
    list.append(element("div", "node-empty", "Loading nodes…"));
    return;
  }
  count.textContent = String(nodes.length).padStart(2, "0");
  if (!nodes.length) {
    list.dataset.nodeState = "empty";
    const block = element("div", "node-empty");
    block.append(element("span", "", "No nodes registered. Agents cannot run until their node is added."));
    const add = element("button", "text-button", "ADD A NODE");
    add.type = "button";
    add.addEventListener("click", () => openNodeDialog());
    block.append(add);
    list.append(block);
    return;
  }
  list.dataset.nodeState = "ready";
  for (const node of nodes) {
    const agents = nodeAgents(node.nodeId);
    const transports = [...new Set(agents.map((agent) => agent.transport))].map((transport) => TRANSPORT_LABELS[transport] ?? transport);
    const row = element("div", "node-row");
    row.dataset.nodeId = node.nodeId;
    const identity = element("button", "node-identity");
    identity.type = "button";
    identity.setAttribute("aria-label", `Edit node ${node.name}`);
    identity.append(element("span", "node-name", node.name));
    identity.append(element("span", "node-meta", `${node.nodeId} · ${agents.length} agent${agents.length === 1 ? "" : "s"}${transports.length ? ` · ${transports.join(", ")}` : ""}`));
    const verification = nodeVerification(node);
    identity.append(element("span", `node-verified${verification.stale ? " is-stale" : ""}`, verification.text));
    identity.addEventListener("click", () => openNodeDialog(node));
    const edit = element("button", "node-edit");
    edit.type = "button";
    edit.setAttribute("aria-label", `Edit node ${node.name}`);
    edit.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16-1 5 5-1L19 9l-4-4L4 16ZM13.5 6.5l4 4"/></svg>';
    edit.addEventListener("click", () => openNodeDialog(node));
    const addAgent = element("button", "node-add");
    addAgent.type = "button";
    addAgent.setAttribute("aria-label", `New agent on node ${node.name}`);
    addAgent.title = "New agent on this node";
    addAgent.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
    addAgent.addEventListener("click", () => openNodeAgentDialog(node.nodeId));
    // Self-service registration goes through a remote connector. The machine
    // running the Hub has none to describe, so its row offers no such action.
    if (node.nodeId === state.localNodeId) row.append(identity, edit);
    else row.append(identity, addAgent, edit);
    list.append(row);
  }
}

function renderMentions() {
  mentionRow.replaceChildren();
  for (const team of roomTeams()) {
    const chip = element("button", "mention-chip team-chip", `@${team.name}`);
    chip.type = "button";
    chip.title = `Team · ${team.memberIds.length} member${team.memberIds.length === 1 ? "" : "s"}`;
    chip.addEventListener("click", () => address(team.name));
    mentionRow.append(chip);
  }
  for (const agent of members()) {
    const chip = element("button", "mention-chip", `@${agent.name}`);
    chip.type = "button";
    chip.addEventListener("click", () => address(agent.name));
    mentionRow.append(chip);
  }
  if (members().length) {
    const everyone = element("button", "mention-chip", "@everyone");
    everyone.type = "button";
    everyone.addEventListener("click", () => address("everyone"));
    mentionRow.append(everyone);
  }
}

function renderAll() {
  renderRooms();
  renderHeader();
  renderAgents();
  renderNodes();
  renderTeams();
  renderMentions();
  renderMessages();
  renderAttachments();
  if (document.activeElement === input) updateMentionSuggestions();
  else hideMentionSuggestions();
}

function updateCountdowns() {
  for (const node of document.querySelectorAll("[data-expires-at]")) {
    const remaining = new Date(node.dataset.expiresAt).getTime() - Date.now();
    if (!Number.isFinite(remaining)) continue;
    if (remaining <= 0) {
      node.textContent = "DECISION DEADLINE PASSED · AWAITING HUB";
      const card = node.closest(".approval-card");
      if (card) {
        card.dataset.deadline = "passed";
        for (const control of card.querySelectorAll(".approval-question [data-question-field], .approval-options button")) control.disabled = true;
      }
      continue;
    }
    const minutes = Math.floor(remaining / 60_000);
    const seconds = String(Math.floor((remaining % 60_000) / 1_000)).padStart(2, "0");
    node.textContent = `DECISION DEADLINE ${minutes}:${seconds}`;
  }
}
setInterval(updateCountdowns, 1_000);

async function refresh() {
  try {
    state = await api("/api/state");
    nodesError = null;
    const roomIds = new Set(state.rooms.map((room) => room.id));
    for (const id of roomDrafts.keys()) if (!roomIds.has(id)) roomDrafts.delete(id);
    if (!state.rooms.some((room) => room.id === currentRoomId)) {
      currentRoomId = state.rooms[0]?.id ?? "army";
      selectedAttachments = [];
      restoreComposerDraft();
    }
    renderAll();
    updateCountdowns();
  } catch (error) {
    nodesError = error;
    renderNodes();
    showToast(error.message);
  }
}

composer.addEventListener("submit", async (event) => {
  event.preventDefault();
  hideMentionSuggestions();
  const text = input.value.trim();
  if (!text || sending) return;
  if (selectedAttachments.some((attachment) => attachment.status !== "ready")) {
    showToast("Wait for every attachment to upload successfully, or remove the failed file.");
    return;
  }
  const roomId = currentRoomId;
  sending = true;
  updateComposerState();
  try {
    const result = await api("/api/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        roomId,
        clientMessageId: crypto.randomUUID(),
        attachmentIds: selectedAttachments.map((attachment) => attachment.attachment.id),
      }),
    });
    roomDrafts.delete(roomId);
    if (currentRoomId === roomId) {
      input.value = "";
      input.style.height = "auto";
    }
    selectedAttachments = [];
    await refresh();
    if (result.duplicate) showToast("Message already posted. No new execution started.");
    else if (result.recipients.length === 0) showToast("Message posted. No execution started: no enabled room member was addressed.");
  } catch (error) {
    showToast(error.message);
  } finally {
    sending = false;
    renderAttachments();
    renderRooms();
    renderHeader();
    input.focus();
  }
});

attachmentButton.addEventListener("click", () => attachmentInput.click());
attachmentInput.addEventListener("change", () => {
  selectAttachments([...attachmentInput.files]);
  attachmentInput.value = "";
});

input.addEventListener("keydown", (event) => {
  if (!mentionSuggestions.hidden && mentionChoices.length) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      moveMentionChoice(event.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (event.key === "Enter" || event.key === "Tab") {
      event.preventDefault();
      chooseMention();
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      hideMentionSuggestions();
      return;
    }
  }
  if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    composer.requestSubmit();
  }
});
input.addEventListener("input", () => {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  updateMentionSuggestions();
});
input.addEventListener("click", () => updateMentionSuggestions());

const backdrop = document.querySelector("#backdrop");
function closeDrawers() {
  document.querySelector("#rail").classList.remove("open");
  document.querySelector("#inspector").classList.remove("open");
  backdrop.hidden = true;
}
function openDrawer(id) {
  closeDrawers();
  document.querySelector(`#${id}`).classList.add("open");
  backdrop.hidden = false;
}
document.querySelector("#rooms-button").addEventListener("click", () => openDrawer("rail"));
document.querySelector("#agents-button").addEventListener("click", () => openDrawer("inspector"));
document.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", closeDrawers));
backdrop.addEventListener("click", closeDrawers);
document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeDrawers(); });

function openRoomDialog(room = null) {
  closeDrawers();
  const form = document.querySelector("#room-form");
  form.reset();
  document.querySelector("#room-id").value = room?.id ?? "";
  document.querySelector("#room-dialog-title").textContent = room ? `Edit ${room.name}` : "Create a room";
  document.querySelector("#save-room-button").textContent = room ? "Save room" : "Create room";
  document.querySelector("#room-name-input").value = room?.name ?? "";
  document.querySelector("#room-name-input").disabled = Boolean(room?.global);
  document.querySelector("#room-purpose-input").value = room?.purpose ?? "";
  document.querySelector("#delete-room-button").hidden = !room || room.global;
  const options = document.querySelector("#room-member-options");
  options.replaceChildren();
  for (const agent of state.agents) {
    const label = element("label", "member-option");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = agent.id;
    checkbox.checked = room ? room.global || room.agentIds.includes(agent.id) : agent.enabled;
    checkbox.disabled = Boolean(room?.global);
    const identity = element("span");
    identity.append(element("strong", "", agent.name), element("small", "", `${agent.nodeId} · ${agent.enabled ? "enabled" : "disabled"}`));
    label.append(checkbox, identity);
    options.append(label);
  }
  document.querySelector("#room-dialog").showModal();
}

document.querySelector("#add-room-button").addEventListener("click", () => openRoomDialog());
document.querySelector("#edit-room-button").addEventListener("click", () => openRoomDialog(currentRoom()));

document.querySelector("#room-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const id = document.querySelector("#room-id").value;
  const room = state.rooms.find((candidate) => candidate.id === id);
  const save = document.querySelector("#save-room-button");
  save.disabled = true;
  try {
    const payload = room?.global ? {
      purpose: document.querySelector("#room-purpose-input").value,
    } : {
      name: document.querySelector("#room-name-input").value,
      purpose: document.querySelector("#room-purpose-input").value,
      agentIds: [...document.querySelectorAll("#room-member-options input:checked")].map((checkbox) => checkbox.value),
    };
    const updated = await api(id ? `/api/rooms/${encodeURIComponent(id)}` : "/api/rooms", {
      method: id ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    document.querySelector("#room-dialog").close();
    saveComposerDraft();
    currentRoomId = updated.id;
    try { localStorage.setItem("qenbet.room", updated.id); } catch {}
    restoreComposerDraft();
    firstRender = true;
    await refresh();
    showToast(id ? "Room updated." : "Room created.");
  } catch (error) { showToast(error.message); }
  finally { save.disabled = false; }
});

document.querySelector("#delete-room-button").addEventListener("click", async () => {
  const id = document.querySelector("#room-id").value;
  const room = state.rooms.find((candidate) => candidate.id === id);
  if (!room || room.global || !confirm(`Delete ${room.name} and its entire message and execution history? This cannot be undone.`)) return;
  try {
    await api(`/api/rooms/${encodeURIComponent(id)}?confirm=delete-history`, { method: "DELETE" });
    document.querySelector("#room-dialog").close();
    roomDrafts.delete(id);
    currentRoomId = "army";
    try { localStorage.setItem("qenbet.room", "army"); } catch {}
    restoreComposerDraft();
    firstRender = true;
    await refresh();
    showToast("Room and its history deleted.");
  } catch (error) { showToast(error.message); }
});

document.querySelector("#add-team-button").addEventListener("click", () => openTeamDialog());
document.querySelector("#team-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const id = document.querySelector("#team-id").value;
  const save = document.querySelector("#save-team-button");
  const leadAgentId = document.querySelector("#team-lead-select").value;
  const memberIds = [...document.querySelectorAll("#team-member-options input:checked")].map((checkbox) => checkbox.value);
  if (!memberIds.includes(leadAgentId)) {
    showToast("The team lead must be a member of the team.");
    return;
  }
  save.disabled = true;
  try {
    await api(id ? `/api/teams/${encodeURIComponent(id)}` : "/api/teams", {
      method: id ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: document.querySelector("#team-name-input").value,
        purpose: document.querySelector("#team-purpose-input").value,
        leadAgentId,
        memberIds,
        enabled: document.querySelector("#team-enabled").checked,
      }),
    });
    document.querySelector("#team-dialog").close();
    await refresh();
    showToast(id ? "Team updated." : "Team created.");
  } catch (error) { showToast(error.message); }
  finally { save.disabled = false; }
});

document.querySelector("#delete-team-button").addEventListener("click", async () => {
  const id = document.querySelector("#team-id").value;
  const team = (state.teams ?? []).find((candidate) => candidate.id === id);
  if (!team || !confirm(`Delete the ${team.name} team? Agents and message history are not removed.`)) return;
  try {
    await api(`/api/teams/${encodeURIComponent(id)}`, { method: "DELETE" });
    document.querySelector("#team-dialog").close();
    await refresh();
    showToast("Team deleted.");
  } catch (error) { showToast(error.message); }
});

function showNodeDialogError(error) {
  const target = document.querySelector("#node-dialog-error");
  const prefix = error.status === 403 ? "Permission rejected: " : error.status === 409 ? "Blocked: " : "";
  target.textContent = `${prefix}${error.message}`;
  target.hidden = false;
}

document.querySelector("#add-node-button").addEventListener("click", () => openNodeDialog());

document.querySelector("#node-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const nodeId = document.querySelector("#node-id-input").value;
  const name = document.querySelector("#node-name-input").value;
  const save = document.querySelector("#save-node-button");
  save.disabled = true;
  document.querySelector("#node-dialog-error").hidden = true;
  try {
    if (editingNodeId) {
      await api(`/api/nodes/${encodeURIComponent(editingNodeId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
    } else {
      await api("/api/nodes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nodeId, name }),
      });
    }
    const wasEditing = Boolean(editingNodeId);
    document.querySelector("#node-dialog").close();
    await refresh();
    showToast(wasEditing ? "Node name updated." : "Node added.");
  } catch (error) {
    showNodeDialogError(error);
  } finally {
    save.disabled = false;
  }
});

document.querySelector("#remove-node-button").addEventListener("click", async () => {
  const node = (state.nodes ?? []).find((candidate) => candidate.nodeId === editingNodeId);
  if (!node || !confirm(`Remove the node record ${node.name} (${node.nodeId})? Its token, server, workspace, and agents are not changed. Removing this node does not rewrite message history. If you reuse the Node ID later, old and new history will show the same label.`)) return;
  const remove = document.querySelector("#remove-node-button");
  remove.disabled = true;
  document.querySelector("#node-dialog-error").hidden = true;
  try {
    await api(`/api/nodes/${encodeURIComponent(node.nodeId)}`, { method: "DELETE" });
    document.querySelector("#node-dialog").close();
    await refresh();
    showToast("Node removed. Credentials and workspaces are unchanged.");
  } catch (error) {
    showNodeDialogError(error);
  } finally {
    remove.disabled = false;
  }
});

document.querySelector("#node-agent-retry").addEventListener("click", () => {
  if (registeringNodeId) void loadNodeAgentCapability();
});

document.querySelector("#node-agent-dialog").addEventListener("close", () => {
  registeringNodeId = null;
  nodeAgentListing = null;
});

document.querySelector("#node-agent-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!registeringNodeId || !nodeAgentListing) return;
  const nameInput = document.querySelector("#node-agent-name");
  const submit = document.querySelector("#node-agent-submit");
  const name = nameInput.value.trim();
  if (!name) {
    setNodeAgentStatus("Enter a name for the new agent.", "error");
    return;
  }
  submit.disabled = true;
  nameInput.disabled = true;
  setNodeAgentStatus(`Registering ${name} on the node…`);
  try {
    await api(`/api/nodes/${encodeURIComponent(registeringNodeId)}/agents`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    document.querySelector("#node-agent-dialog").close();
    await refresh();
    showToast(`${name} is registered. Test it from the agent panel.`);
  } catch (error) {
    setNodeAgentStatus(nodeAgentErrorText(error, name), "error");
    submit.disabled = false;
    nameInput.disabled = false;
    nameInput.focus();
  }
});

function updateTransportFields() {
  const transport = document.querySelector("#agent-transport").value;
  const centralField = document.querySelector("#agent-central-workspace");
  centralField.setCustomValidity("");
  const local = transport === "local-fake";
  const acp = transport === "local-acp";
  const remote = transport === "remote-acp";
  const acpWorkspace = acp;
  const command = acp;
  document.querySelector("#local-agent-fields").hidden = !local;
  document.querySelector("#harness-command-fields").hidden = !command;
  document.querySelector("#acp-preset-fields").hidden = !acp;
  document.querySelector("#acp-args-fields").hidden = !acp;
  document.querySelector("#acp-env-fields").hidden = !acp;
  document.querySelector("#remote-agent-fields").hidden = !remote;
  document.querySelector("#remote-workspace-note").hidden = !remote;
  document.querySelector("#agent-workspace").required = local;
  document.querySelector("#agent-state").required = local;
  document.querySelector("#agent-command").required = command;
  document.querySelector("#agent-config").required = remote;
  document.querySelector("#central-workspace-fields").hidden = !acpWorkspace;
  document.querySelector("#agent-central-workspace").required = acpWorkspace;
  document.querySelector("#command-label").textContent = "Command";
  document.querySelector("#agent-command").placeholder = "/path/to/harness or name on PATH";
  document.querySelector("#central-workspace-label").textContent = acpWorkspace ? "ACP workspace" : "Central workspace";
  document.querySelector('#central-workspace-fields [data-directory-target="agent-central-workspace"]')
    .setAttribute("aria-label", acpWorkspace ? "Browse for ACP workspace" : "Browse for central workspace");
  if (!document.querySelector("#agent-id").value && local && !document.querySelector("#agent-workspace").value) {
    const suffix = crypto.randomUUID().slice(0, 8);
    document.querySelector("#agent-workspace").value = `runtime/hub/agents/${suffix}-workspace`;
    document.querySelector("#agent-state").value = `runtime/hub/agents/${suffix}-state`;
  }
  updateArgumentsPreview();
}
let workspaceRoot = null;
const ROOT_LOOKUP_WARNING = "Workspace uniqueness check unavailable; the Hub will reject a duplicate.";
async function workspaceRootPath() {
  if (workspaceRoot) return workspaceRoot;
  try {
    const listing = await api("/api/fs/dirs?path=");
    if (typeof listing.path === "string" && listing.path.startsWith("/")) {
      workspaceRoot = listing.path;
      return workspaceRoot;
    }
  } catch {}
  showToast(ROOT_LOOKUP_WARNING);
  return null;
}
function normalizeWorkspacePath(value, rootPath) {
  let path = typeof value === "string" ? value.trim() : "";
  if (!path) return "";
  let absolute = path.startsWith("/");
  if (!absolute && rootPath) {
    path = `${rootPath.replace(/\/+$/, "")}/${path}`;
    absolute = true;
  }
  const parts = [];
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (parts.length) parts.pop();
      continue;
    }
    parts.push(segment);
  }
  return `${absolute ? "/" : ""}${parts.join("/")}`;
}
function generatedAcpWorkspace(rootPath = null) {
  const slug = document.querySelector("#agent-name-input").value.trim().toLowerCase()
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "agent";
  const id = document.querySelector("#agent-id").value;
  const used = new Set((state.agents ?? [])
    .filter((agent) => agent.id !== id)
    .map((agent) => normalizeWorkspacePath(agent.centralWorkspace, rootPath))
    .filter(Boolean));
  let candidate = `runtime/hub/agents/${slug}-acp`;
  for (let suffix = 2; used.has(normalizeWorkspacePath(candidate, rootPath)); suffix += 1) {
    candidate = `runtime/hub/agents/${slug}-${suffix}-acp`;
  }
  return candidate;
}
async function applyDshPreset() {
  document.querySelector("#agent-transport").value = "local-acp";
  document.querySelector("#agent-transport").dispatchEvent(new Event("change"));
  document.querySelector("#agent-command").value = DSH_PRESET.command;
  const argsField = document.querySelector("#agent-acp-args");
  argsField.value = formatArguments(DSH_PRESET.args);
  argsField.dispatchEvent(new Event("input"));
  const rows = [...document.querySelectorAll("#acp-env-rows .env-row")];
  const known = new Set(rows.map((row) => row.querySelector("input").value.trim()));
  const missing = Object.entries(DSH_PRESET.env).filter(([name]) => !known.has(name));
  if (missing.length) {
    document.querySelector("#acp-env-rows").prepend(...missing.map(([name, value]) => environmentRow(name, value)));
  }
  if (!document.querySelector("#agent-name-input").value.trim()) document.querySelector("#agent-name-input").value = "DeepSeek Harness";
  const nodeSelect = document.querySelector("#agent-node-input");
  if (!nodeSelect.value && (state.nodes ?? []).some((node) => node.nodeId === "mac-mini")) nodeSelect.value = "mac-mini";
  const centralField = document.querySelector("#agent-central-workspace");
  const editedId = document.querySelector("#agent-id").value;
  const editedAgent = editedId ? (state.agents ?? []).find((agent) => agent.id === editedId) : null;
  const fallbackDefault = editedAgent?.transport === "local-fake"
    && editedAgent.centralWorkspace === CENTRAL_WORKSPACE_FALLBACK;
  const needsWorkspace = !centralField.value.trim()
    || (!centralWorkspaceAuthored && fallbackDefault && centralField.value.trim() === CENTRAL_WORKSPACE_FALLBACK);
  if (needsWorkspace) {
    const rootPath = await workspaceRootPath();
    const stillFallback = fallbackDefault && !centralWorkspaceAuthored
      && centralField.value.trim() === CENTRAL_WORKSPACE_FALLBACK;
    if (document.querySelector("#agent-dialog").open
      && document.querySelector("#agent-transport").value === "local-acp"
      && (!centralField.value.trim() || stillFallback)) {
      centralField.value = generatedAcpWorkspace(rootPath);
      centralField.setCustomValidity("");
    }
  }
  updateArgumentsPreview();
}
document.querySelector("#agent-transport").addEventListener("change", () => updateTransportFields());
document.querySelector("#agent-node-input").addEventListener("change", () => updateAgentNodeHint());
function updateArgumentsPreview() {
  const field = document.querySelector("#agent-acp-args");
  const preview = document.querySelector("#acp-args-preview");
  if (document.querySelector("#agent-transport").value !== "local-acp") {
    field.setCustomValidity("");
    preview.textContent = "Space-separated; quote paths with spaces.";
    return;
  }
  try {
    const args = parseArguments(field.value);
    field.setCustomValidity("");
    preview.textContent = `${args.length} argument${args.length === 1 ? "" : "s"}`;
  } catch (error) {
    field.setCustomValidity(error.message);
    preview.textContent = error.message;
  }
}
document.querySelector("#agent-acp-args").addEventListener("input", updateArgumentsPreview);
document.querySelector("#agent-central-workspace").addEventListener("input", () => {
  centralWorkspaceAuthored = true;
  document.querySelector("#agent-central-workspace").setCustomValidity("");
});
document.querySelector("#dsh-preset-button").addEventListener("click", () => {
  applyDshPreset().catch((error) => showToast(error.message));
});
document.querySelector("#acp-env-add").addEventListener("click", addEnvironmentRow);
document.querySelector("#add-agent-button").addEventListener("click", () => openAgentDialog());

document.querySelector("#agent-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const id = document.querySelector("#agent-id").value;
  const save = document.querySelector("#save-agent-button");
  save.disabled = true;
  try {
    const transport = document.querySelector("#agent-transport").value;
    const args = transport === "local-acp" ? parseArguments(document.querySelector("#agent-acp-args").value) : [];
    const env = transport === "local-acp" ? collectEnvironment() : {};
    const centralField = document.querySelector("#agent-central-workspace");
    const trimmedCentral = centralField.value.trim();
    centralField.setCustomValidity("");
    let centralWorkspace;
    if (transport === "remote-acp") {
      // The remote node owns its workspace path. Send the field only when it
      // holds a value so an existing stored value is preserved, and never
      // block submission on it.
      centralWorkspace = trimmedCentral || undefined;
    } else if (transport === "local-fake") {
      centralWorkspace = trimmedCentral || CENTRAL_WORKSPACE_FALLBACK;
    } else if (!trimmedCentral) {
      const message = "ACP workspace cannot be blank.";
      centralField.setCustomValidity(message);
      centralField.reportValidity();
      showToast(message);
      return;
    } else {
      centralWorkspace = trimmedCentral;
    }
    await api(id ? `/api/agents/${encodeURIComponent(id)}` : "/api/agents", {
      method: id ? "PATCH" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        name: document.querySelector("#agent-name-input").value,
        nodeId: document.querySelector("#agent-node-input").value,
        transport: document.querySelector("#agent-transport").value,
        workspace: document.querySelector("#agent-workspace").value,
        state: document.querySelector("#agent-state").value,
        config: document.querySelector("#agent-config").value,
        command: document.querySelector("#agent-command").value,
        args,
        env,
        centralWorkspace,
        color: document.querySelector("#agent-color").value,
        enabled: document.querySelector("#agent-enabled").checked,
      }),
    });
    document.querySelector("#agent-dialog").close();
    await refresh();
    showToast(id ? "Agent updated." : "Agent registered.");
  } catch (error) {
    showToast(error.message);
  } finally {
    save.disabled = false;
  }
});

document.querySelector("#remove-agent-button").addEventListener("click", async () => {
  const id = document.querySelector("#agent-id").value;
  const agent = state.agents.find((candidate) => candidate.id === id);
  if (!agent || !confirm(`Remove ${agent.name} from the registry? Its message history will remain.`)) return;
  try {
    const result = await api(`/api/agents/${encodeURIComponent(id)}`, { method: "DELETE" });
    document.querySelector("#agent-dialog").close();
    await refresh();
    showToast(result.revocation === "unconfirmed"
      ? "Agent removed from the Hub. Its node registration is still active; remove it on the node manually."
      : "Agent removed. Message history preserved.");
  } catch (error) {
    if (error.code !== "REVOCATION_UNCONFIRMED") {
      showToast(error.message);
      return;
    }
    // The node refused or could not be reached, so the registration is still
    // live. Removal is never claimed as complete unless the node confirms it.
    if (!confirm(`${error.message}\n\nRemove the Hub agent anyway and leave the node registration active?`)) return;
    try {
      const forced = await api(`/api/agents/${encodeURIComponent(id)}?force=1`, { method: "DELETE" });
      document.querySelector("#agent-dialog").close();
      await refresh();
      showToast(forced.revocation === "unconfirmed"
        ? "Agent removed from the Hub. Its node registration is still active; remove it on the node manually."
        : "Agent removed. Message history preserved.");
    } catch (forceError) {
      showToast(forceError.message);
    }
  }
});

document.querySelectorAll("[data-dialog-close]").forEach((button) => {
  button.addEventListener("click", () => document.querySelector(`#${button.dataset.dialogClose}`).close());
});
for (const dialog of document.querySelectorAll("dialog")) {
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) {
      const bounds = dialog.getBoundingClientRect();
      if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) dialog.close();
    }
  });
}

let refreshTimer;
const events = new EventSource("/api/events");
events.addEventListener("change", () => {
  connectionState.classList.remove("offline");
  connectionState.lastElementChild.textContent = "LIVE";
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(refresh, 60);
});
events.onerror = () => {
  connectionState.classList.add("offline");
  connectionState.lastElementChild.textContent = "RECONNECTING";
};
renderNodes();
refresh();
