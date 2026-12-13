import type { MessageId } from "../types.js";

export function internetIds(value: string) {
  return value.match(/<[^<>\s@\p{Cc}]+@[^<>\s@\p{Cc}]+>/gu) ?? [];
}

export type ThreadNode = {
  id: MessageId; path: string; uid: number; date: string;
  internet_message_id: string | null; references: string[]; in_reply_to: string | null;
};

// Union only unambiguous links. Visiting each edge once also bounds work on
// cyclic References chains. The nodes are UIDs, never deduplicated by header.
export function conversation(nodes: ThreadNode[], anchor: MessageId) {
  const index = new Map<string, MessageId | null>();
  const edges = new Map<MessageId, Set<MessageId>>();
  const reasons = new Set<string>();
  for (const node of nodes) {
    edges.set(node.id, new Set());
    const key = node.internet_message_id;
    if (!key) continue;
    if (index.has(key)) reasons.add("ambiguous_message_id");
    index.set(key, index.has(key) ? null : node.id);
  }
  for (const node of nodes) {
    const refs = node.references.length ? node.references : node.in_reply_to ? [node.in_reply_to] : [];
    for (const key of refs) {
      const parent = index.get(key);
      if (parent === undefined) reasons.add("missing_reference");
      if (!parent || parent === node.id) continue;
      edges.get(node.id)?.add(parent);
      edges.get(parent)?.add(node.id);
    }
  }
  const linked = new Set([anchor]);
  for (const id of linked) for (const neighbor of edges.get(id) ?? []) linked.add(neighbor);
  const ids = nodes.filter(node => linked.has(node.id)).sort((a, b) =>
    a.date < b.date ? -1 : a.date > b.date ? 1 : a.path < b.path ? -1 : a.path > b.path ? 1 : a.uid - b.uid,
  ).map(node => node.id);
  return { ids, reasons: [...reasons] };
}
