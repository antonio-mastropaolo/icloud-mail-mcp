import type { ListResponse, NamespacesObject } from "imapflow";
import { IcloudMailError } from "../errors.js";
import type { FolderId, FolderInfo, FolderRole, FolderRoles } from "../types.js";
import type { Handles } from "./ids.js";

// Name matches can help identify risky unverified destinations. They never
// confer a role or authorize a write. INBOX is defined by IMAP itself.
const conventional: Record<FolderRole, string[]> = {
  inbox: ["inbox"], drafts: ["drafts"], sent: ["sent messages", "sent"],
  trash: ["deleted messages", "trash", "deleted items"], junk: ["junk", "spam"], archive: ["archive"],
};

function personal(path: string, ns?: NamespacesObject) {
  if (path.toUpperCase() === "INBOX" || !ns) return true;
  return (!ns.personal.length || ns.personal.some(n => path.startsWith(n.prefix))) &&
    ![...(ns.other || []), ...(ns.shared || [])].some(n => path.startsWith(n.prefix));
}

export class Directory {
  readonly roles: FolderRoles = {};
  readonly items: FolderInfo[] = [];
  private readonly blocked = new Set<FolderId>();

  constructor(list: ListResponse[], handles: Handles, namespaces?: NamespacesObject) {
    const candidates = new Map<FolderRole, FolderInfo[]>();
    for (const entry of list) {
      const { path } = entry;
      if (!path || !personal(path, namespaces) || !entry.listed) continue;
      const flags = new Set([...entry.flags].map(f => f.toLowerCase()));
      const selectable = !["\\noselect", "\\nonexistent", "\\all", "\\flagged", "\\important", "\\virtual"]
        .some(flag => flags.has(flag)) && !/[\p{Cc}\p{Cs}]/u.test(path);
      const item: FolderInfo = {
        folder_id: handles.folder(path), path, delimiter: entry.delimiter || null, selectable,
        role: null, total: null, unread: null,
      };
      this.items.push(item);
      if (!selectable) continue;
      // ImapFlow resolves duplicate SPECIAL-USE roles by picking one. Check
      // every LIST flag too so a second advertised role remains ambiguous.
      const claims = (Object.keys(conventional) as FolderRole[]).filter(role =>
        (role === "inbox" && path.toUpperCase() === "INBOX") || flags.has("\\" + role) ||
        (entry.specialUseSource === "extension" && entry.specialUse?.toLowerCase() === "\\" + role));
      for (const role of claims) {
        const matches = candidates.get(role) ?? [];
        matches.push(item);
        candidates.set(role, matches);
      }
      if (claims.length > 1 || flags.has("\\readonly") || flags.has("\\shared") ||
          (claims.length && path.toUpperCase() !== "INBOX" && entry.specialUseSource !== "extension")) {
        this.blocked.add(item.folder_id);
      }
      if (!claims.length && (entry.specialUseSource === "name" &&
        ["\\trash", "\\drafts"].includes(entry.specialUse?.toLowerCase() ?? "") ||
        [...conventional.trash, ...conventional.drafts].includes(entry.name.toLowerCase()))) {
        this.blocked.add(item.folder_id);
      }
    }
    for (const [role, matches] of candidates) {
      const item = matches[0];
      if (matches.length === 1 && item && !this.blocked.has(item.folder_id)) {
        this.roles[role] = item.folder_id;
        item.role = role;
      } else {
        for (const match of matches) this.blocked.add(match.folder_id);
      }
    }
    this.items.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  }

  resolve(key: FolderId | FolderRole, forMove = false) {
    const id = key.startsWith("f_") ? key : this.roles[key as FolderRole];
    const folder = this.items.find(item => item.folder_id === id);
    if (!folder?.selectable || (forMove && this.blocked.has(folder.folder_id))) throw new IcloudMailError("FOLDER_NOT_FOUND");
    return folder;
  }

}
