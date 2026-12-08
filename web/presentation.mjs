export const REMOVED_AGENT = "removed agent";

// Prefer the current agent name, then the name captured with the historical
// record, then a plain label. Never surface a raw agent UUID.
export function displayName(agent, snapshot) {
  const current = typeof agent?.name === "string" ? agent.name.trim() : "";
  const stored = typeof snapshot === "string" ? snapshot.trim() : "";
  return current || stored || REMOVED_AGENT;
}

export function hasDetail(value) {
  if (value === undefined || value === null) return false;
  if (typeof value === "string") return value.trim() !== "";
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

// ACP tool content is an array of diff or content envelopes. Unwrap the text
// envelope into a plain detail instead of printing the protocol JSON.
export function contentEntries(content) {
  if (content === undefined || content === null) return [];
  const items = Array.isArray(content) ? content : [content];
  const entries = [];
  for (const item of items) {
    if (typeof item === "string") {
      if (item.trim()) entries.push({ kind: "text", text: item });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    if (item.type === "diff") {
      entries.push({ kind: "diff", path: item.path ?? "(no path)", oldText: item.oldText ?? "", newText: item.newText ?? "" });
      continue;
    }
    if (item.type === "content" && typeof item.content === "string" && item.content.trim()) {
      entries.push({ kind: "text", text: item.content });
      continue;
    }
    if (item.type === "content" && typeof item.content?.text === "string" && item.content.text.trim()) {
      entries.push({ kind: "text", text: item.content.text });
      continue;
    }
    if (typeof item.text === "string" && item.text.trim()) {
      entries.push({ kind: "text", text: item.text });
      continue;
    }
    if (hasDetail(item)) entries.push({ kind: "data", data: item });
  }
  return entries;
}
