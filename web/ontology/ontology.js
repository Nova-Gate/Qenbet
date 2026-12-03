(() => {
  "use strict";

  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const elements = {
    toast: $("#toast"),
    copyCurrent: $("#copy-current"),
    glossarySearch: $("#glossary-search"),
    glossaryCount: $("#glossary-count"),
    glossaryResult: $("#glossary-result"),
    glossaryEmpty: $("#glossary-empty"),
    glossaryList: $("#glossary-list"),
    entityExpand: $("#entity-expand"),
    entityResult: $("#entity-result"),
    flowPanel: $("#flow-panel"),
    flowTitle: $("#flow-title"),
    flowSub: $("#flow-sub"),
    flowStatus: $("#flow-status"),
    flowRail: $("#flow-rail"),
    flowPrev: $("#flow-prev"),
    flowNext: $("#flow-next"),
    flowProgress: $("#flow-progress"),
    flowCounter: $("#flow-counter"),
    flowSteps: $("#flow-steps"),
    flowGuardrail: $("#flow-guardrail"),
    stateDetail: $("#state-detail"),
    budgetTree: $("#budget-tree"),
    budgetLabel: $("#budget-label"),
    budgetNote: $("#budget-note"),
    budgetDemo: $("#budget-demo"),
    lightbox: $("#lightbox"),
    lightboxImg: $("#lightbox-img"),
    lightboxTitle: $("#lightbox-title"),
    lightboxCaption: $("#lightbox-caption"),
    lightboxSource: $("#lightbox-source"),
    lightboxHeading: $("#lightbox-heading"),
    ambiguityTable: $("#ambiguity-table"),
    mapReadoutTitle: $("#map-readout-title"),
    mapReadoutBody: $("#map-readout-body"),
  };

  let toastTimer = null;
  function toast(message) {
    if (!elements.toast) return;
    elements.toast.textContent = message;
    elements.toast.classList.add("is-visible");
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => elements.toast.classList.remove("is-visible"), 2600);
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fall through to the selection-based fallback.
    }
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.setAttribute("aria-hidden", "true");
    area.className = "copy-fallback";
    document.body.append(area);
    area.select();
    let copied = false;
    try {
      copied = document.execCommand("copy");
    } catch {
      copied = false;
    }
    area.remove();
    return copied;
  }

  function pageUrl(anchor) {
    const base = window.location.href.split("#")[0];
    return anchor ? `${base}#${anchor}` : base;
  }

  async function copyAnchor(anchor, label) {
    const copied = await copyText(pageUrl(anchor));
    toast(copied ? `${label} copied` : "Copy failed — select the address bar instead.");
  }

  if (elements.copyCurrent) {
    elements.copyCurrent.addEventListener("click", () => {
      const hash = window.location.hash.replace(/^#/, "");
      copyAnchor(hash || null, hash ? `#${hash}` : "Page link");
    });
  }

  $$(".section[id]").forEach((section) => {
    const kicker = $(".section-kicker", section);
    if (!kicker) return;
    const button = document.createElement("button");
    button.type = "button";
    button.className = "anchor-copy";
    button.textContent = "#";
    button.title = `Copy link to ${section.id}`;
    button.setAttribute("aria-label", `Copy link to section ${section.id}`);
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      copyAnchor(section.id, `#${section.id}`);
    });
    kicker.append(button);
  });

  // Scrollspy for the masthead navigation.
  const navLinks = new Map($$(".section-nav a").map((link) => [link.getAttribute("href").slice(1), link]));
  const sectionIds = Array.from(navLinks.keys());
  let navTicking = false;

  function updateNav() {
    let current = null;
    for (const id of sectionIds) {
      const section = document.getElementById(id);
      if (!section) continue;
      if (section.getBoundingClientRect().top <= 130) current = id;
    }
    const atBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4;
    if (atBottom) current = sectionIds[sectionIds.length - 1];
    for (const [id, link] of navLinks) {
      if (id === current) link.setAttribute("aria-current", "true");
      else link.removeAttribute("aria-current");
    }
  }

  function requestNavUpdate() {
    if (navTicking) return;
    navTicking = true;
    window.requestAnimationFrame(() => {
      navTicking = false;
      updateNav();
    });
  }

  window.addEventListener("scroll", requestNavUpdate, { passive: true });
  window.addEventListener("resize", requestNavUpdate);
  updateNav();

  // Glossary: text search plus one domain filter over the same list.
  const terms = $$(".term", elements.glossaryList || document);
  const termGroups = $$(".glossary-group", elements.glossaryList || document);
  let glossaryDomain = "all";

  function filterGlossary() {
    if (!elements.glossaryList) return;
    const query = (elements.glossarySearch?.value || "").trim().toLowerCase();
    let visible = 0;
    for (const term of terms) {
      const domainMatch = glossaryDomain === "all" || term.dataset.domain === glossaryDomain;
      const haystack = `${term.dataset.search || ""} ${term.textContent}`.toLowerCase();
      const queryMatch = !query || haystack.includes(query);
      const show = domainMatch && queryMatch;
      term.classList.toggle("is-hidden", !show);
      if (show) visible += 1;
    }
    for (const group of termGroups) {
      const hasVisible = $$(".term", group).some((term) => !term.classList.contains("is-hidden"));
      group.classList.toggle("is-hidden", !hasVisible);
    }
    if (elements.glossaryCount) {
      elements.glossaryCount.textContent = `${visible} of ${terms.length} terms`;
    }
    if (elements.glossaryEmpty) elements.glossaryEmpty.hidden = visible !== 0;
    if (elements.glossaryResult) {
      if (visible === 0) {
        elements.glossaryResult.textContent = "No term matches this search and domain.";
      } else if (query || glossaryDomain !== "all") {
        const domainLabel = glossaryDomain === "all" ? "all domains" : glossaryDomain;
        elements.glossaryResult.textContent = query
          ? `Showing ${visible} term${visible === 1 ? "" : "s"} matching “${elements.glossarySearch.value.trim()}” in ${domainLabel}.`
          : `Showing ${visible} term${visible === 1 ? "" : "s"} in ${domainLabel}.`;
      } else {
        elements.glossaryResult.textContent = "";
      }
    }
  }

  function setGlossaryDomain(domain) {
    glossaryDomain = domain;
    for (const button of $$("[data-glossary-filter]")) {
      button.setAttribute("aria-pressed", String(button.dataset.glossaryFilter === domain));
    }
    filterGlossary();
  }

  if (elements.glossarySearch) {
    elements.glossarySearch.addEventListener("input", filterGlossary);
    elements.glossarySearch.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && elements.glossarySearch.value) {
        elements.glossarySearch.value = "";
        filterGlossary();
      }
    });
  }

  for (const button of $$("[data-glossary-filter]")) {
    button.addEventListener("click", () => setGlossaryDomain(button.dataset.glossaryFilter));
  }

  for (const card of $$("[data-domain-jump]")) {
    card.addEventListener("click", (event) => {
      event.preventDefault();
      setGlossaryDomain(card.dataset.domainJump);
      document.getElementById("glossary")?.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
    });
  }

  // Entity status filters, expand-all, and map selection.
  const entityCards = $$(".entity-card");
  let entityFilter = "all";

  function setEntityFilter(filter) {
    entityFilter = filter;
    let visible = 0;
    for (const card of entityCards) {
      const show = filter === "all" || card.dataset.status === filter;
      card.classList.toggle("is-filtered", !show);
      if (show) visible += 1;
    }
    for (const button of $$("[data-entity-filter]")) {
      button.setAttribute("aria-pressed", String(button.dataset.entityFilter === filter));
    }
    if (elements.entityResult) {
      const status = filter === "all" ? "all statuses" : filter;
      elements.entityResult.textContent = `Showing ${visible} of ${entityCards.length} concepts · ${status}.`;
    }
  }

  for (const button of $$("[data-entity-filter]")) {
    button.addEventListener("click", () => setEntityFilter(button.dataset.entityFilter));
  }
  setEntityFilter("all");

  if (elements.entityExpand) {
    elements.entityExpand.addEventListener("click", () => {
      const shouldOpen = elements.entityExpand.getAttribute("aria-expanded") !== "true";
      for (const card of entityCards) card.open = shouldOpen;
      elements.entityExpand.setAttribute("aria-expanded", String(shouldOpen));
      elements.entityExpand.textContent = shouldOpen ? "Collapse all" : "Expand all";
    });
  }

  const mapReadouts = {
    hub: ["Hub", "the process and state owner. It hosts rooms, registers agents, manages teams, and schedules executions."],
    room: ["Room", "a conversation container and audience boundary. Rooms contain messages, executions, and tasks; rooms have members, not owners."],
    agent: ["Agent", "a persistent definition plus embedded runtime state. Executions are tied to the agent, not to a separate node record."],
    team: ["Team", "a reusable, addressable group of agents with one lead. A team mention expands to enabled room members."],
    node: ["Node", "a label on an Agent (`agent.nodeId`), not a stored entity. Connectivity is per-agent health; physical enrollment is partial/planned."],
    message: ["Message", "one transcript entry. Its role is derived from `authorType` and flags; there is no stored message `kind`."],
    execution: ["Execution", "one supervised agent turn, including delegated children. Its result is zero or one reply message."],
    approval: ["Approval", "the umbrella record for a permission request or structured question. It binds to one execution and the current session."],
    attachment: ["Attachment", "one stored file, uploaded or generated. Only collected outbox/remote-pull files become generated attachments."],
    task: ["Task", "a per-request coordination record created only by a team mention. It owns a budget, task executions, and one synthesis."],
    workflow: ["Workflow / Run / Step", "planned only. No schema, state machine, or execution linkage exists at d26fa08."],
  };

  function mapLabel(node, entity) {
    if (entity !== "workflow") return mapReadouts[entity]?.[0] || entity;
    const label = node.getAttribute("aria-label") || "";
    const name = label.split(" ")[0] || "Workflow";
    return name;
  }

  for (const node of $$(".map-node")) {
    node.addEventListener("click", (event) => {
      event.preventDefault();
      const entity = node.dataset.entity;
      if (!entity) return;
      for (const other of $$(".map-node")) other.classList.toggle("is-active", other === node);
      const readout = mapReadouts[entity] || [entity, "Open the entity card for fields and evidence."];
      if (elements.mapReadoutTitle) elements.mapReadoutTitle.textContent = mapLabel(node, entity);
      if (elements.mapReadoutBody) elements.mapReadoutBody.textContent = readout[1];
      const card = document.getElementById(`entity-${entity}`);
      if (!card) return;
      setEntityFilter("all");
      card.open = true;
      card.classList.add("is-picked");
      window.setTimeout(() => card.classList.remove("is-picked"), 2400);
      card.scrollIntoView({ behavior: reducedMotion ? "auto" : "smooth", block: "center" });
    });
  }

  function openHashEntity() {
    const id = window.location.hash.replace(/^#/, "");
    if (!id.startsWith("entity-")) return;
    const card = document.getElementById(id);
    if (!card) return;
    setEntityFilter("all");
    card.open = true;
    card.classList.add("is-picked");
    window.setTimeout(() => card.classList.remove("is-picked"), 2400);
    card.scrollIntoView({ behavior: "auto", block: "center" });
  }

  window.addEventListener("hashchange", openHashEntity);
  if (window.location.hash.startsWith("#entity-")) openHashEntity();

  // Flows A–H: tabs, stage rail, step-through, and guardrail.
  const flows = {
    a: {
      title: "Mention → recipients → executions → task",
      sub: "The spine of V1: a leading mention becomes one execution per recipient, and only a team mention creates a Task.",
      status: "implemented",
      guardrail: "<b>Six is two different things.</b> The six-recipient request cap rejects a seventh root with a 409. The six-turn task budget counts roots and delegated children. Neither is a room-wide or machine-wide budget. A known disabled or out-of-room name is consumed with zero recipients and never falls back to <code>@everyone</code>.",
      steps: [
        { actor: "Hub", title: "Post guard", effect: "Reject while the Hub is stopping; trim text; require non-empty text of at most 16,000 characters; resolve the room.", ref: "server/hub.mjs:1302-1310", short: "Post guard" },
        { actor: "Hub", title: "Idempotency", effect: "Key on <code>roomId:clientMessageId</code>. A duplicate returns the original message with no new recipients or executions and <code>duplicate: true</code>.", ref: "server/hub.mjs:1308-1313", short: "Idempotency" },
        { actor: "Hub", title: "Bind attachments", effect: "Validate at most four unique, existing, same-room attachments that are not already bound; bind them to the new message.", ref: "server/hub.mjs:1314-1324, :1344-1346", short: "Attachments" },
        { actor: "Hub", title: "Resolve mentions", effect: "Consume only leading mentions. Match the longest known name at a word boundary. Teams expand to enabled room members; standalone <code>@everyone</code> selects all effective members.", ref: "server/hub.mjs:426-479", short: "Mentions" },
        { actor: "Hub", title: "Apply recipient cap", effect: "Deduplicate recipients. More than six returns the six-recipient request cap error; no execution is created. This is <em>not</em> the task budget.", ref: "server/hub.mjs:12, :1325-1329", short: "Recipient cap" },
        { actor: "Hub", title: "Store the message", effect: "Store the user message even when it has zero recipients; it simply starts no work.", ref: "server/hub.mjs:1337-1348", short: "Store message" },
        { actor: "Hub", title: "Create root executions", effect: "Create one queued execution per recipient with root provenance: <code>originId</code>, <code>rootOriginId</code>, depth 0, no parent, no task yet.", ref: "server/hub.mjs:1349-1377", short: "Root executions" },
        { actor: "Hub", title: "Attribute teams", effect: "Attach the first mentioned team that contains each recipient. The first team in mention order wins per agent.", ref: "server/hub.mjs:1330-1336", short: "Team attribution" },
        { actor: "Hub", title: "Create the Task", effect: "If a mentioned team contributes at least one recipient, create exactly one Task for the first such team. Choose the owner, charge the roots against <code>turnsUsed</code>, and assign <code>taskId</code>.", ref: "server/hub.mjs:671-704, :1378-1379", short: "Task" },
        { actor: "Hub", title: "Persist and dispatch", effect: "Save once, then dispatch each execution asynchronously and return the message plus execution records.", ref: "server/hub.mjs:1384-1396", short: "Dispatch" },
      ],
    },
    b: {
      title: "Execution lifecycle, stop, retry, restart",
      sub: "One queued execution becomes one supervised agent turn. Recovery never reruns work automatically.",
      status: "implemented",
      guardrail: "<b>A retry is a new Execution, not a rewind.</b> Only <code>failed &amp;&amp; retrySafe</code> may retry; it copies provenance, sets <code>attempt + 1</code> and <code>retryOf</code>, and does not charge a task turn. <code>unknown</code>, <code>interrupted</code>, and <code>completed</code> are terminal.",
      steps: [
        { actor: "Agent runtime", title: "Queue", effect: "Each agent has a serial queue. A follow-up waits for the previous turn and its delivery/cleanup.", ref: "server/agent-runtime.mjs:97-150", short: "Queue" },
        { actor: "Hub", title: "Start", effect: "The runtime start callback transitions <code>queued → running</code> and saves the execution.", ref: "server/hub.mjs:1988-1994", short: "Start" },
        { actor: "Hub", title: "Prepare the turn", effect: "Inside the queue: prepare or quarantine the outbox, read attachments, choose delivery, save <code>attachmentDelivery</code>, and re-check stop/shutdown.", ref: "server/hub.mjs:1995-2022", short: "Prepare" },
        { actor: "Agent runtime", title: "Prompt and resume", effect: "Create or resume the ACP session; use <code>promptText ?? origin.text</code>; save <code>dispatched = true</code> before the prompt and wait for event persistence.", ref: "server/hub.mjs:1987, :2023-2031", short: "Prompt" },
        { actor: "Hub", title: "Record events", effect: "Coalesce tool calls by <code>toolCallId</code>, keep one plan event, tag events with the node label, and bound the list to 100.", ref: "server/hub.mjs:1580-1615", short: "Events" },
        { actor: "Hub", title: "Pause for approval", effect: "A permission or question request binds execution/agent/session, records an Approval, moves <code>running → waiting</code>, and pauses timers. A valid response returns <code>waiting → running</code>.", ref: "server/hub.mjs:1442-1548", short: "Approval" },
        { actor: "Hub", title: "Settle", effect: "Collect generated files, apply delegation, create the reply, bind attachments, post warnings, move to <code>completed</code> or <code>failed</code>, and dispatch accepted children after the reply saves.", ref: "server/hub.mjs:1907-1972", short: "Settle" },
        { actor: "Hub", title: "Classify failure", effect: "An unknown outcome becomes <code>unknown</code> and is never retry-safe. A known failure becomes <code>failed</code> with <code>retrySafe</code> from the error; an error reply is stored.", ref: "server/hub.mjs:2034-2061", short: "Failure" },
        { actor: "Hub", title: "Stop", effect: "Only active work can stop: cancel, interrupt pending approvals, move to <code>interrupted</code>, set <code>retrySafe = false</code>, interrupt the runtime, remove incoming directories, and write no reply.", ref: "server/hub.mjs:2071-2084", short: "Stop" },
        { actor: "Hub", title: "Retry once", effect: "Only <code>failed &amp;&amp; retrySafe</code>, once per failure: a new execution with copied provenance, <code>attempt + 1</code>, <code>retryOf</code>, and no task-turn charge, dispatched immediately.", ref: "server/hub.mjs:2086-2127", short: "Retry" },
        { actor: "Hub", title: "Restart conservatively", effect: "Active queued/running/waiting executions load as <code>unknown</code> with history; pending approvals load as <code>interrupted</code>; nothing reruns. Tasks reconcile and synthesize once.", ref: "server/hub.mjs:244-277, :926-939", short: "Restart" },
      ],
    },
    c: {
      title: "Team task, owner, synthesis",
      sub: "A Task is a per-request coordination record, not a generic job. Only a team mention creates it.",
      status: "implemented",
      guardrail: "<b>Task is coordination, not a queue.</b> A Task exists only when a mentioned team contributes a recipient. Delegation also works on non-team replies, but those have no Task record, owner, or synthesis.",
      steps: [
        { actor: "Hub", title: "Create one Task per request", effect: "A Task is created only when a team mention contributes a recipient; the origin message and team snapshot are stored.", ref: "server/hub.mjs:671-679", short: "One Task" },
        { actor: "Hub", title: "Choose the owner", effect: "Owner = recipient lead if present, else the first expanded member in team order, else the first recipient.", ref: "server/hub.mjs:682-686", short: "Owner" },
        { actor: "Hub", title: "Derive status", effect: "Derive from <em>all</em> task executions — roots plus children with <code>taskId</code> — with precedence unknown &gt; interrupted &gt; failed &gt; waiting &gt; running &gt; queued &gt; completed.", ref: "server/hub.mjs:604-616", short: "Status" },
        { actor: "Hub", title: "Close only when all are terminal", effect: "Set <code>completedAt</code> only when every execution is terminal; clear it if the task becomes active again.", ref: "server/hub.mjs:646-660", short: "Completion" },
        { actor: "Hub", title: "Synthesize once", effect: "When all are terminal, post one deterministic system message with team, owner, indexed agent/depth/status lines, reply IDs or bounded failure text, and no workspace paths.", ref: "server/hub.mjs:628-644, :883-914", short: "Synthesis" },
        { actor: "Hub", title: "Guard idempotency", effect: "Use the <code>synthesisMessageId</code> fast path, an in-process guard, existing-message adoption, and startup reconcile so synthesis cannot double-post.", ref: "server/hub.mjs:883-924, :926-939", short: "Idempotency" },
        { actor: "Hub", title: "Exclude warnings", effect: "Delegation warnings (<code>delegationWarning: true</code>) and generated-file warnings without task flags are not adopted as synthesis.", ref: "server/hub.mjs:889", short: "Warnings" },
        { actor: "Hub", title: "Handle deletion", effect: "Block deletion of a team with active work. A completed Task keeps its <code>teamName</code> snapshot after team deletion. Room deletion removes tasks and synthesis messages.", ref: "server/hub.mjs:580-582, :1001-1005", short: "Deletion" },
      ],
    },
    d: {
      title: "Delegation directive, policy, budget",
      sub: "Any agent reply can delegate. The Task budget bounds a task-origin chain; an ad-hoc chain uses a derived limit.",
      status: "implemented",
      guardrail: "<b>Delegation is a general reply capability.</b> Policy order is fan-out 3 → depth ≤2 → existing child fan-out 3 → task turn budget → exact enabled room member → not already an ancestor → not a duplicate target. A rejected directive produces one bounded, path-free warning and no execution.",
      steps: [
        { actor: "Hub", title: "Find directives", effect: "Every agent reply passes through delegation during settle; it is not restricted to team tasks.", ref: "server/hub.mjs:1924, :769-865", short: "Where" },
        { actor: "Hub", title: "Parse the syntax", effect: "Line-start <code>@delegate @AgentName: instruction</code>, case-insensitive, leading spaces/tabs allowed; the instruction is required; at most three accepted per reply.", ref: "server/hub.mjs:17, :782-804", short: "Syntax" },
        { actor: "Hub", title: "Apply policy in order", effect: "Fan-out cap 3, depth at most 2, existing child fan-out 3, task turn budget, exact enabled room-member target, no ancestor repeat, no duplicate target in the reply.", ref: "server/hub.mjs:792-821, :754-767", short: "Policy" },
        { actor: "Hub", title: "Reject safely", effect: "Rejected directives produce one bounded, path-free system warning per reply; no model call and no charged turn. Accepted lines are stripped; if only directives were visible, the reply falls back to “Delegated to &lt;names&gt;.”", ref: "server/hub.mjs:857-881", short: "Rejection" },
        { actor: "Hub", title: "Create the child", effect: "A queued child inherits origin, root origin, parent, depth + 1, delegator, task/team, and target. <code>promptText</code> is the instruction, so root attachments are not re-delivered.", ref: "server/hub.mjs:823-848, :1995-1999", short: "Child record" },
        { actor: "Hub", title: "Charge the budget", effect: "With a Task, <code>turnsUsed</code> is persisted and charged +1 per accepted child before settle save/dispatch; over-budget rejects without charge. Without a Task, the limit is derived from executions sharing <code>rootOriginId</code>.", ref: "server/hub.mjs:714-752, :805-850", short: "Budget" },
        { actor: "Agent runtime", title: "Dispatch after the parent reply", effect: "Accepted children are pushed, then dispatched after the parent reply saves.", ref: "server/hub.mjs:850-864, :1949-1954", short: "Dispatch" },
        { actor: "Hub", title: "Include task children", effect: "Children with <code>taskId</code> count toward task status and synthesis; non-task children are not summarized by a Task.", ref: "server/hub.mjs:589-592", short: "Synthesis scope" },
        { actor: "Hub", title: "Persist across restart", effect: "Provenance and links persist; task synthesis remains exactly once after restart.", ref: "docs/TESTING.md:102; server/hub.mjs:244-267, :926-939", short: "Restart" },
      ],
    },
    e: {
      title: "Attachments: upload, generated, remote pull",
      sub: "Uploads are inbound files; generated files are returned outbox/remote-pull files. Only collected returned files become Attachments.",
      status: "implemented",
      guardrail: "<b>Delivery is not modelling.</b> Generated outbox or remote-pull files become generated Attachments. Other workspace files remain unmodelled and are not called Artifacts. Whole-pull failure keeps the reply text but marks the execution failed; it does not auto-retry.",
      steps: [
        { actor: "Client → server", title: "Stream an upload", effect: "Raw <code>application/octet-stream</code> with a room-scoped client attachment ID, filename/media-type headers, and origin guards.", ref: "server/server.mjs:172-218; docs/architecture.md:101-116", short: "Upload" },
        { actor: "Attachment store", title: "Validate and hash", effect: "Validate name/type/size/content headers, stream to a UUID temp, compute SHA-256, publish bytes, and store metadata with <code>origin: \"upload\"</code> and null provenance.", ref: "server/attachments.mjs:247-296; server/hub.mjs:1184-1217", short: "Store" },
        { actor: "Hub", title: "Bind once", effect: "An identical retry returns the original attachment; a conflicting receipt fails. One attachment binds to one message and one room.", ref: "server/hub.mjs:1184-1201, :1314-1324", short: "Bind" },
        { actor: "Agent runtime", title: "Deliver at turn start", effect: "Reread bytes and verify size/SHA. Text/Markdown/CSV/JSON become inline text; PNG/JPEG become image blocks; other binaries become inline blobs or workspace copies for <code>local-acp</code>.", ref: "server/attachments.mjs:83-100; server/hub.mjs:1995-2022", short: "Delivery" },
        { actor: "Agent runtime", title: "Copy into a workspace safely", effect: "Realpath containment, no symlink/traversal, mode 0600, identical-byte reuse; the prompt line carries the absolute path, size, and SHA.", ref: "server/attachments.mjs:118-152", short: "Workspace copy" },
        { actor: "Hub", title: "Keep delivery private", effect: "<code>attachmentDelivery</code> keeps the internal path for diagnostics; public state and stop projections strip it; approval responses carry no delivery record.", ref: "server/hub.mjs:60-68; docs/architecture.md:128-130", short: "Privacy" },
        { actor: "Hub", title: "Prepare the outbox", effect: "Before the prompt: prune stale UUID directories (7 days/100), require a marked outbox, fail an unmarked non-empty outbox untouched, and quarantine marked leftovers.", ref: "server/generated-files.mjs:387-427, :431-467", short: "Outbox" },
        { actor: "Hub", title: "Collect on completion", effect: "On <code>completed</code>, inspect manifest/depth/containment/hardlinks/types/caps, copy to the UUID store with descriptor identity checks, bind to the reply, and remove delivered sources.", ref: "server/generated-files.mjs:176-358; server/hub.mjs:1907-1972", short: "Collect" },
        { actor: "Hub", title: "Deliver nothing on failure", effect: "Failed, interrupted, and unknown turns deliver nothing; sources remain for the next quarantine. A stop during cleanup can still lose already-deleted outbox copies.", ref: "docs/architecture.md:179; docs/file-02-design.md:150", short: "Failure" },
        { actor: "Remote connector", title: "Pull over the control channel", effect: "<code>remote-acp</code> uses fd-3 control JSON-RPC; a separate authenticated TCP control connection carries chunked frames. The Hub never accepts a raw node path.", ref: "docs/file-02-design.md:139-150", short: "Remote pull" },
        { actor: "Hub", title: "Validate the incoming store", effect: "Create <code>&lt;state&gt;/incoming/&lt;executionId&gt;</code> 0700, validate metadata/temp identities, store with the declared SHA, bind generated attachments, remove the directory, then run two-phase cleanup.", ref: "server/remote-generated.mjs:37-110, :173-209", short: "Incoming" },
        { actor: "Hub", title: "Handle a failed whole pull", effect: "Keep the reply text, mark the execution failed, record a warning, and do not auto-retry. Older connectors return <code>supported:false</code> as a no-op.", ref: "docs/file-02-design.md:148; docs/TESTING.md:27", short: "Pull failure" },
      ],
    },
    f: {
      title: "Agent onboarding, picker, testing, removal",
      sub: "One dialog covers three transports. The workspace picker is a read-only directory listing, not a native dialog.",
      status: "implemented",
      guardrail: "<b>The picker is read-only.</b> It lists directories at the current path, bounds results to 500, resolves realpaths, and never selects a file. Cancel preserves the typed field. Save still validates transport requirements and screens credential-like arguments.",
      steps: [
        { actor: "Owner", title: "Open the agent dialog", effect: "Choose Local fake, Custom ACP, or Remote ACP.", ref: "web/index.html:124-179; web/app.js:1299-1326", short: "Open" },
        { actor: "Owner", title: "Fill transport fields", effect: "Local fake needs workspace + state paths. Custom ACP needs command, args, env, and ACP workspace; the DSH preset is editable. Remote ACP needs a connector config path.", ref: "web/app.js:759-767, :1327-1343; docs/TESTING.md:180-183", short: "Transport" },
        { actor: "Owner + picker", title: "Browse for a directory", effect: "Open a read-only listing at the current path or repo root, directories only, realpath, sorted, 500-entry bound, symlinks marked; Up, double-click/Enter, typed path + Go, Use, Cancel-preserves-field. Connector config has no picker.", ref: "server/server.mjs:81-146; web/app.js:769-915; docs/TESTING.md:9", short: "Picker" },
        { actor: "Hub", title: "Save the definition", effect: "Validate name/node/transport and transport requirements, unique name and ACP workspace, and credential-like argument/env values; create the registry definition and runtime session record.", ref: "server/hub.mjs:1012-1110", short: "Save" },
        { actor: "Hub", title: "Test the agent", effect: "Set health <code>checking</code>, then <code>available</code>, <code>unavailable</code>, or <code>misconfigured</code> with a redacted error.", ref: "server/hub.mjs:1159-1176", short: "Test" },
        { actor: "Hub", title: "Edit safely", effect: "Block edits while active work exists. Execution-config changes reset the ACP session; color/presentation changes preserve it; disabling sets health disabled and restarts the client.", ref: "server/hub.mjs:1112-1133", short: "Edit" },
        { actor: "Hub", title: "Remove cleanly", effect: "Block active work; remove the registry/runtime/room membership; remove the member from teams. If it was lead, keep the team with <code>leadAgentId: null</code> and <code>enabled: false</code>. Messages remain.", ref: "server/hub.mjs:1136-1157", short: "Remove" },
      ],
    },
    g: {
      title: "Restart and recovery",
      sub: "Startup is conservative: preserve the durable record, mark work that may have run, and synthesize once.",
      status: "implemented",
      guardrail: "<b>Never rerun active work automatically.</b> A missing state seeds the demo; unreadable bytes abort rather than being replaced. A dispatched marker distinguishes shutdown <code>interrupted</code> from conservative <code>unknown</code>.",
      steps: [
        { actor: "Hub", title: "Load or refuse state", effect: "Missing state seeds the demo; unreadable or malformed non-object state aborts without replacing bytes; valid state takes a <code>.load-backup</code> before recovery writes.", ref: "docs/architecture.md:118-122", short: "Load" },
        { actor: "Hub", title: "Normalize v9", effect: "Normalize teams and tasks, add delegation provenance defaults, load active executions as <code>unknown</code>, pending approvals as <code>interrupted</code>, and migrate receipts.", ref: "server/hub.mjs:207-288", short: "Normalize" },
        { actor: "Hub", title: "Construct and sweep", effect: "Construct the runtime, sweep stale incoming directories, collect abandoned attachments, save, and reconcile tasks.", ref: "server/hub.mjs:329-354", short: "Sweep" },
        { actor: "Hub", title: "Reconcile tasks", effect: "Derive task status and synthesize once at startup when every execution is terminal. No automatic rerun of unknown or interrupted work.", ref: "server/hub.mjs:926-939", short: "Reconcile" },
        { actor: "Agent runtime", title: "Reuse the session", effect: "Durable ACP sessions are reused for subsequent work; DSH recall proves same-session continuation after restart.", ref: "docs/TESTING.md:125-127", short: "Session" },
        { actor: "Hub", title: "Retain artifacts", effect: "Generated attachments and downloads survive; stale incoming is swept after 24 hours; generated-stale retention is 7 days/100 UUID entries.", ref: "server/remote-generated.mjs:173-209; server/generated-files.mjs:431-467", short: "Retention" },
      ],
    },
    h: {
      title: "Future workflow flow — planned only",
      sub: "No Workflow, Run, or Step schema or state machine exists at d26fa08. This is the minimum future shape, not current behavior.",
      status: "planned",
      guardrail: "<b>Do not borrow execution semantics.</b> A step→execution link, trigger/schedule semantics, and workflow status vocabulary are all unknown. The only evidence is EXP-02: “reusable task templates and scheduled agent workflows after execution recovery is reliable.”",
      steps: [
        { actor: "Future model", title: "Define a workflow", effect: "A reusable definition with steps, inputs, and routing. No schema exists.", ref: "Planned — unknown", short: "Definition" },
        { actor: "Future model", title: "Start a run", effect: "An instance of one workflow execution. No trigger or schedule semantics exist.", ref: "Planned — unknown", short: "Run" },
        { actor: "Future model", title: "Materialize steps", effect: "Step records with inputs, ordering, and status. No status vocabulary exists.", ref: "Planned — unknown", short: "Steps" },
        { actor: "Future model", title: "Link a step to execution", effect: "Each step would need an execution linkage and failure policy. No linkage exists.", ref: "Planned — unknown", short: "Execution link" },
        { actor: "Future model", title: "Record and retry", effect: "Whether workflow retries reuse execution attempts, task budgets, or a new mechanism is undecided.", ref: "Planned — unknown", short: "Retry" },
      ],
    },
  };

  const flowPositions = {};
  let currentFlow = "a";

  function renderFlowStep(index) {
    const flow = flows[currentFlow];
    if (!flow) return;
    const safeIndex = Math.max(0, Math.min(index, flow.steps.length - 1));
    flowPositions[currentFlow] = safeIndex;
    if (elements.flowTitle) elements.flowTitle.textContent = flow.title;
    if (elements.flowSub) elements.flowSub.textContent = flow.sub;
    if (elements.flowStatus) {
      elements.flowStatus.innerHTML = flow.status === "planned"
        ? '<span class="badge badge--planned">Planned only</span>'
        : '<span class="badge badge--implemented">Implemented</span>';
    }
    if (elements.flowProgress) {
      elements.flowProgress.max = flow.steps.length;
      elements.flowProgress.value = safeIndex + 1;
      elements.flowProgress.setAttribute("aria-valuetext", `Step ${safeIndex + 1} of ${flow.steps.length}`);
    }
    if (elements.flowCounter) elements.flowCounter.textContent = `${safeIndex + 1} / ${flow.steps.length}`;
    if (elements.flowPrev) elements.flowPrev.disabled = safeIndex === 0;
    if (elements.flowNext) elements.flowNext.disabled = safeIndex === flow.steps.length - 1;

    if (elements.flowRail) {
      elements.flowRail.replaceChildren();
      flow.steps.forEach((step, stepIndex) => {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "flow-stage";
        if (stepIndex === safeIndex) button.classList.add("is-current");
        else if (stepIndex < safeIndex) button.classList.add("is-passed");
        button.setAttribute("aria-label", `Step ${stepIndex + 1}: ${step.title}`);
        if (stepIndex === safeIndex) button.setAttribute("aria-current", "step");
        const number = document.createElement("span");
        number.className = "stage-num";
        number.textContent = String(stepIndex + 1).padStart(2, "0");
        const label = document.createElement("span");
        label.textContent = step.short;
        button.append(number, label);
        button.addEventListener("click", () => renderFlowStep(stepIndex));
        elements.flowRail.append(button);
      });
      const active = $(".flow-stage.is-current", elements.flowRail);
      if (active) {
        const left = active.offsetLeft - elements.flowRail.clientWidth / 2 + active.clientWidth / 2;
        elements.flowRail.scrollTo({ left: Math.max(0, left), behavior: reducedMotion ? "auto" : "smooth" });
      }
    }

    if (elements.flowSteps) {
      elements.flowSteps.replaceChildren();
      flow.steps.forEach((step, stepIndex) => {
        const item = document.createElement("li");
        item.className = "flow-step";
        if (stepIndex < safeIndex) item.classList.add("is-done");
        if (stepIndex === safeIndex) item.classList.add("is-current");
        if (stepIndex === safeIndex) item.setAttribute("aria-current", "step");
        const body = document.createElement("div");
        const title = document.createElement("b");
        title.textContent = step.title;
        const effect = document.createElement("p");
        const actor = document.createElement("span");
        actor.className = "flow-actor";
        actor.textContent = step.actor;
        effect.append(actor, document.createTextNode(" "));
        effect.insertAdjacentHTML("beforeend", step.effect);
        const ref = document.createElement("p");
        ref.className = "flow-ref";
        ref.textContent = step.ref;
        body.append(title, effect, ref);
        item.append(body);
        elements.flowSteps.append(item);
      });
    }
    if (elements.flowGuardrail) elements.flowGuardrail.innerHTML = flow.guardrail;
  }

  function selectFlow(id) {
    if (!flows[id]) return;
    currentFlow = id;
    const tabs = $$(".flow-tab");
    for (const tab of tabs) {
      const selected = tab.dataset.flow === id;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
    }
    const selectedTab = $(`.flow-tab[data-flow="${id}"]`);
    if (selectedTab && elements.flowPanel) elements.flowPanel.setAttribute("aria-labelledby", selectedTab.id);
    renderFlowStep(flowPositions[id] || 0);
  }

  for (const tab of $$(".flow-tab")) {
    tab.addEventListener("click", () => selectFlow(tab.dataset.flow));
    tab.addEventListener("keydown", (event) => {
      const tabs = $$(".flow-tab");
      const index = tabs.indexOf(tab);
      let target = null;
      if (event.key === "ArrowRight") target = tabs[(index + 1) % tabs.length];
      else if (event.key === "ArrowLeft") target = tabs[(index - 1 + tabs.length) % tabs.length];
      else if (event.key === "Home") target = tabs[0];
      else if (event.key === "End") target = tabs[tabs.length - 1];
      if (!target) return;
      event.preventDefault();
      target.focus();
      selectFlow(target.dataset.flow);
    });
  }

  if (elements.flowPrev) {
    elements.flowPrev.addEventListener("click", () => renderFlowStep((flowPositions[currentFlow] || 0) - 1));
  }
  if (elements.flowNext) {
    elements.flowNext.addEventListener("click", () => renderFlowStep((flowPositions[currentFlow] || 0) + 1));
  }
  if (elements.flowPanel) {
    elements.flowPanel.addEventListener("keydown", (event) => {
      if (event.target.closest("button, a, input, select, textarea")) return;
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        renderFlowStep((flowPositions[currentFlow] || 0) - 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        renderFlowStep((flowPositions[currentFlow] || 0) + 1);
      }
    });
  }
  selectFlow("a");

  // Execution state machine.
  const stateNotes = {
    queued: {
      note: "Waiting for its agent's serial queue. Stop moves a queued execution to interrupted; restart loads it as unknown.",
      terminal: "",
    },
    running: {
      note: "The agent turn is in progress. A permission or question request pauses it to waiting; a dispatch failure may become failed or unknown.",
      terminal: "",
    },
    waiting: {
      note: "An Approval is pending. A valid response returns to running; stop or shutdown makes it interrupted; restart loads it as unknown.",
      terminal: "",
    },
    completed: {
      note: "The reply and any generated attachments are saved. The status is immutable.",
      terminal: "Terminal state. No transitions. A retry is only possible from failed.",
    },
    failed: {
      note: "A known failure with an error reply. Only failed && retrySafe creates a new execution; never rewind this one.",
      terminal: "Terminal state. Retry creates a new execution with attempt + 1 and retryOf.",
    },
    interrupted: {
      note: "Stopped before completion. No reply is written and retrySafe is false.",
      terminal: "Terminal state. Never retryable.",
    },
    unknown: {
      note: "The outcome may have had side effects. It is never automatically rerun or retried.",
      terminal: "Terminal state. Never retryable.",
    },
  };
  const stateTransitions = {
    queued: ["running", "waiting", "failed", "interrupted", "unknown"],
    running: ["waiting", "completed", "failed", "interrupted", "unknown"],
    waiting: ["queued", "running", "failed", "interrupted", "unknown"],
    completed: [],
    failed: [],
    interrupted: [],
    unknown: [],
  };
  const stateButtons = $$(".state-node");

  function showState(state) {
    if (!stateNotes[state]) return;
    for (const button of stateButtons) {
      const selected = button.dataset.state === state;
      button.setAttribute("aria-pressed", String(selected));
      button.classList.toggle("is-target", (stateTransitions[state] || []).includes(button.dataset.state));
    }
    if (!elements.stateDetail) return;
    const info = stateNotes[state];
    const targets = stateTransitions[state] || [];
    elements.stateDetail.replaceChildren();
    const heading = document.createElement("h4");
    heading.textContent = state;
    const note = document.createElement("p");
    note.textContent = info.note;
    elements.stateDetail.append(heading, note);
    if (targets.length) {
      const list = document.createElement("ul");
      for (const target of targets) {
        const item = document.createElement("li");
        item.textContent = `→ ${target}`;
        list.append(item);
      }
      elements.stateDetail.append(list);
    }
    if (info.terminal) {
      const terminal = document.createElement("p");
      terminal.className = "terminal-note";
      terminal.textContent = info.terminal;
      elements.stateDetail.append(terminal);
    }
  }

  for (const button of stateButtons) {
    button.addEventListener("click", () => showState(button.dataset.state));
  }
  showState("queued");

  // Task budget demonstrations.
  const budgetExamples = {
    2: {
      rows: [
        { name: "Mini Fake", meta: "root · attempt 1 · turn 1 of 6", state: "completed" },
        { name: "Helper Fake", meta: "child · delegated by Mini Fake · depth 1 · turn 2 of 6", state: "completed", child: true },
      ],
      label: "2 of 6 task turns used · 4 remaining",
      note: "One root was charged when the team mention created the Task. One accepted delegated child consumed the second turn. A retry would create a new execution without charging another turn.",
    },
    6: {
      rows: [
        { name: "Mini Fake", meta: "root · attempt 1 · turn 1 of 6", state: "completed" },
        { name: "Helper Fake", meta: "delegated execution · turn 2 of 6", state: "completed", child: true },
        { name: "Delta Fake", meta: "delegated execution · turn 3 of 6", state: "completed", child: true },
        { name: "Foxtrot Fake", meta: "delegated execution · turn 4 of 6", state: "completed", child: true },
        { name: "Golf Fake", meta: "delegated execution · turn 5 of 6", state: "completed", child: true },
        { name: "India Fake", meta: "delegated execution · turn 6 of 6", state: "completed", child: true },
        { name: "Juliet Fake", meta: "rejected directive · limit reached · no execution, no charge", state: "rejected", rejected: true },
      ],
      label: "6 of 6 task turns used · exhausted",
      note: "The sixth accepted execution exhausted this task's budget. A seventh delegation is rejected with a warning and starts no execution. This is the per-task budget, not the six-recipient request cap.",
    },
  };

  function renderBudget(which) {
    const example = budgetExamples[which];
    if (!example || !elements.budgetTree) return;
    elements.budgetDemo?.classList.toggle("is-exhausted", which === "6");
    if (elements.budgetLabel) elements.budgetLabel.textContent = example.label;
    if (elements.budgetNote) elements.budgetNote.textContent = example.note;
    elements.budgetTree.replaceChildren();
    example.rows.forEach((row, index) => {
      const item = document.createElement("li");
      item.className = "budget-row";
      if (row.child) item.classList.add("is-child");
      if (row.rejected) item.classList.add("is-rejected");
      const number = document.createElement("span");
      number.className = "row-num";
      number.textContent = String(index + 1).padStart(2, "0");
      const body = document.createElement("div");
      const name = document.createElement("span");
      name.className = "row-name";
      name.textContent = row.name;
      const meta = document.createElement("span");
      meta.className = "row-meta";
      meta.textContent = row.meta;
      body.append(name, meta);
      const chip = document.createElement("span");
      chip.className = "chip";
      chip.textContent = row.state;
      item.append(number, body, chip);
      elements.budgetTree.append(item);
    });
    for (const button of $$("[data-budget]")) {
      button.setAttribute("aria-pressed", String(button.dataset.budget === which));
    }
  }

  for (const button of $$("[data-budget]")) {
    button.addEventListener("click", () => renderBudget(button.dataset.budget));
  }
  renderBudget("2");

  // Evidence lightbox.
  const shots = $$("[data-lightbox]");
  let shotIndex = -1;

  function renderShot(index) {
    if (!shots.length) return;
    shotIndex = (index + shots.length) % shots.length;
    const trigger = shots[shotIndex];
    const src = trigger.dataset.src;
    if (elements.lightboxImg) {
      elements.lightboxImg.src = src;
      elements.lightboxImg.alt = trigger.dataset.title || "Evidence capture";
    }
    if (elements.lightboxTitle) elements.lightboxTitle.textContent = trigger.dataset.title || "Evidence capture";
    if (elements.lightboxCaption) elements.lightboxCaption.textContent = trigger.dataset.caption || "";
    if (elements.lightboxSource) elements.lightboxSource.textContent = trigger.dataset.source || "";
    if (elements.lightboxHeading) elements.lightboxHeading.textContent = `Evidence capture ${shotIndex + 1} / ${shots.length}`;
  }

  function openLightbox(index) {
    if (!elements.lightbox) return;
    renderShot(index);
    document.body.classList.add("lightbox-open");
    if (typeof elements.lightbox.showModal === "function") {
      if (!elements.lightbox.open) elements.lightbox.showModal();
    } else {
      elements.lightbox.setAttribute("open", "");
    }
  }

  function closeLightbox() {
    if (!elements.lightbox) return;
    document.body.classList.remove("lightbox-open");
    if (typeof elements.lightbox.close === "function" && elements.lightbox.open) elements.lightbox.close();
    else elements.lightbox.removeAttribute("open");
  }

  shots.forEach((trigger, index) => {
    trigger.addEventListener("click", () => openLightbox(index));
  });
  if (elements.lightbox) {
    if (elements.lightboxImg) {
      elements.lightboxImg.addEventListener("error", () => toast("Image failed to load."));
    }
    $("#lightbox-prev")?.addEventListener("click", () => renderShot(shotIndex - 1));
    $("#lightbox-next")?.addEventListener("click", () => renderShot(shotIndex + 1));
    $$("[data-lightbox-close]", elements.lightbox).forEach((button) => button.addEventListener("click", closeLightbox));
    elements.lightbox.addEventListener("click", (event) => {
      if (event.target === elements.lightbox) closeLightbox();
    });
    elements.lightbox.addEventListener("close", () => {
      document.body.classList.remove("lightbox-open");
    });
    elements.lightbox.addEventListener("keydown", (event) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        renderShot(shotIndex - 1);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        renderShot(shotIndex + 1);
      }
    });
  }

  // Ambiguity display: keep or hide the current-behavior column.
  for (const button of $$("[data-ambiguity-mode]")) {
    button.addEventListener("click", () => {
      const mode = button.dataset.ambiguityMode;
      for (const other of $$("[data-ambiguity-mode]")) {
        other.setAttribute("aria-pressed", String(other === button));
      }
      elements.ambiguityTable?.classList.toggle("is-canonical", mode === "canonical");
    });
  }
})();
