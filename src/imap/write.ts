import { isDeepStrictEqual } from "node:util";
import { LIMITS, TIMEOUTS } from "../config.js";
import type { DraftTrashPlan, FlagChange, MovePlan } from "../contracts.js";
import { IcloudMailError } from "../errors.js";
import type { DraftKey, FolderInfo, MessageId, MoveInput, MoveResult } from "../types.js";
import { flagsOf, internalDate, peek, persistentFlags, publicFlags, record, sourceBytes, type RecordData } from "./fetch.js";
import { sha256 } from "../mail/content.js";
import { validUid } from "./ids.js";
import { searchUids } from "./search.js";
import { supports, type Operation, type Selection } from "./session.js";

export async function setFlags(op: Operation, id: MessageId, change: FlagChange) {
  return op.withMessage(id, true, async (selected, uid) => {
    const before = flagsOf(await peek(op, uid, { flags: true }));
    const flag = change.read !== undefined ? "\\Seen" : "\\Flagged";
    const desired = change.read ?? change.flagged;
    if (before.has(flag.toLowerCase()) === desired) return { message_id: id, ...publicFlags(before), changed: false };
    const allowed = selected.box.permanentFlags;
    if (allowed && !allowed.has(flag) && !allowed.has("\\*")) throw new IcloudMailError("PERMISSION_DENIED");
    let issued = false;
    try {
      const ok = await op.command(client => {
        issued = true;
        const options = { uid: true, silent: true };
        return desired ? client.messageFlagsAdd(uid, [flag], options) : client.messageFlagsRemove(uid, [flag], options);
      });
      const after = flagsOf(await peek(op, uid, { flags: true }));
      if (!ok || after.has(flag.toLowerCase()) !== desired) throw new IcloudMailError("WRITE_UNCERTAIN");
      return { message_id: id, ...publicFlags(after), changed: true };
    } catch (error) {
      if (!issued) throw error;
      throw new IcloudMailError("WRITE_UNCERTAIN", { known_ids: [id] });
    }
  });
}

export function requireDraft(data: RecordData) {
  if (data.selected.folder.role !== "drafts" || !data.flags.has("\\draft") || data.flags.has("\\deleted")) {
    throw new IcloudMailError("DRAFT_NOT_FOUND");
  }
}

type Plan = MovePlan | DraftTrashPlan;
type Proof = { snapshot: Plan; destinationValidity: string; expires: number };
const proofs = new WeakMap<Plan, Proof>();

async function targets(op: Operation, id: MessageId, destination: MoveInput["destination_folder"], draft: boolean) {
  if (!supports(op.client, "MOVE")) throw new IcloudMailError("CAPABILITY_UNAVAILABLE");
  await op.folder("drafts", true);
  await op.folder("trash", true);
  const source = await op.folder(op.handles.folder(op.handles.identity(id).folder), true);
  const target = await op.folder(destination, true);
  // Resolving any missing target can refresh LIST. All policy checks must
  // use the same final directory.
  op.directory.resolve("drafts", true);
  op.directory.resolve("trash", true);
  if (op.directory.resolve(source.folder_id, true).role !== source.role) throw new IcloudMailError("STALE_ID");
  if (source.folder_id === target.folder_id || target.role === "drafts" ||
      (source.role === "drafts") !== draft || (draft && target.role !== "trash")) {
    throw new IcloudMailError("PERMISSION_DENIED");
  }
  return target;
}

function snapshot(op: Operation, data: RecordData, destination: FolderInfo, key?: DraftKey): Plan {
  const { id, selected, headers, flags } = data;
  if (key) {
    requireDraft(data);
    if (op.handles.draft(id).draft_id !== key.draft_id) throw new IcloudMailError("DRAFT_CHANGED");
  } else if (flags.has("\\draft") || flags.has("\\deleted") || selected.folder.role === "drafts") {
    throw new IcloudMailError("PERMISSION_DENIED");
  }
  if (selected.nonSticky) throw new IcloudMailError("CAPABILITY_UNAVAILABLE");
  if (headers.headers_incomplete && destination.role === "trash") throw new IcloudMailError("MIME_UNSUPPORTED");
  const plan = {
    stable_id: op.handles.stable(id), message_id: id, source: selected.folder, destination,
    subject: headers.subject, sender: headers.from[0] ?? null, internal_date: internalDate(data.row),
    flags: persistentFlags(flags),
  };
  if (!key) return { ...plan, kind: "message" };
  const { to, cc, bcc } = headers;
  return {
    ...plan, kind: "draft", draft_id: key.draft_id, revision: key.revision, recipients: { to, cc, bcc },
  };
}

async function destinationWindow(op: Operation, folder: FolderInfo) {
  return op.select(folder, false, async selected => {
    if (selected.nonSticky) throw new IcloudMailError("CAPABILITY_UNAVAILABLE");
    return { next: selected.box.uidNext, validity: selected.validity };
  });
}

export async function prepareMove(op: Operation, input: MoveInput): Promise<MovePlan>;
export async function prepareMove(op: Operation, input: DraftKey): Promise<DraftTrashPlan>;
export async function prepareMove(op: Operation, input: MoveInput | DraftKey): Promise<Plan> {
  const key = "draft_id" in input ? input : undefined;
  const id = "message_id" in input ? input.message_id : op.handles.liveMessage(op.handles.resolveDraft(input.draft_id));
  const destination = "destination_folder" in input ? input.destination_folder : (await op.folder("trash", true)).folder_id;
  const target = await targets(op, id, destination, !!key);
  const window = await destinationWindow(op, target);
  const plan = await op.withMessage(id, false, async (selected, uid) =>
    snapshot(op, await record(op, selected, uid), target, key));
  proofs.set(plan, {
    snapshot: structuredClone(plan), destinationValidity: window.validity, expires: Date.now() + TIMEOUTS.approvalMs,
  });
  return plan;
}

async function verifyDestination(
  op: Operation, selected: Selection, next: number, mapped: number | undefined, hash: string | null,
) {
  if (mapped !== undefined) {
    if (!validUid(mapped) || mapped < next) throw new IcloudMailError("MOVE_UNCERTAIN");
    await peek(op, mapped, { flags: true, size: true });
    return mapped;
  }
  // No COPYUID. Only a unique, byte-identical copy in the bracketed new UID
  // range can establish destination identity. Never rebind by Message-ID.
  const last = selected.box.uidNext - 1;
  if (!hash || last < next || last - next >= LIMITS.searchWindowUids) throw new IcloudMailError("MOVE_UNCERTAIN");
  const uids = await searchUids(op, { uid: next + ":" + last }, next, last);
  if (uids.length > LIMITS.searchCandidates) throw new IcloudMailError("MOVE_UNCERTAIN");
  const matches: number[] = [];
  for (const uid of uids) {
    const row = await peek(op, uid, { size: true, bodyStructure: true });
    if (sha256(await sourceBytes(op, row)) === hash) matches.push(uid);
  }
  if (matches.length !== 1) throw new IcloudMailError("MOVE_UNCERTAIN");
  return matches[0]!;
}

export async function move(op: Operation, plan: Plan): Promise<MoveResult> {
  const proof = proofs.get(plan);
  proofs.delete(plan);
  if (!proof || !isDeepStrictEqual(plan, proof.snapshot)) throw new IcloudMailError("CONFIRMATION_INVALID");
  const id = plan.message_id;
  const target = await targets(op, id, plan.destination.folder_id, plan.kind === "draft");
  const window = await destinationWindow(op, target);
  if (window.validity !== proof.destinationValidity) throw new IcloudMailError("STALE_ID");
  let issued = false;
  try {
    const { mapped, hash } = await op.withMessage(id, true, async (selected, uid) => {
      const data = await record(op, selected, uid);
      const fresh = snapshot(op, data, target, plan.kind === "draft" ? plan : undefined);
      if (!isDeepStrictEqual(fresh, plan)) throw new IcloudMailError(plan.kind === "draft" ? "DRAFT_CHANGED" : "STALE_ID");
      const hash = data.row.size !== undefined && data.row.size <= LIMITS.sourceBytes
        ? sha256(await sourceBytes(op, data.row)) : null;
      if (!hash && !supports(op.client, "UIDPLUS")) throw new IcloudMailError("LIMIT_EXCEEDED");
      const result = await op.command(client => {
        // ImapFlow would otherwise emulate MOVE with COPY and deletion.
        if (!supports(client, "MOVE")) throw new IcloudMailError("CAPABILITY_UNAVAILABLE");
        if (Date.now() >= proof.expires) throw new IcloudMailError("CONFIRMATION_EXPIRED");
        issued = true;
        return client.messageMove(uid, target.path, { uid: true });
      });
      if (!result || result.destination !== target.path || result.path !== selected.folder.path ||
          (result.uidValidity !== undefined && String(result.uidValidity) !== window.validity)) {
        throw new IcloudMailError("MOVE_UNCERTAIN");
      }
      const mapped = result.uidMap?.get(uid);
      if (result.uidMap && (result.uidMap.size !== 1 || !mapped || !result.uidValidity)) {
        throw new IcloudMailError("MOVE_UNCERTAIN");
      }
      const remaining = await op.command(c => c.fetchOne(uid, { uid: true, flags: true }, { uid: true }));
      if (remaining !== false) throw new IcloudMailError("MOVE_UNCERTAIN");
      op.handles.invalidate(id);
      return { mapped, hash };
    });
    await op.reconnect();
    const current = await op.folder(target.folder_id, true);
    if (current.role !== target.role) throw new IcloudMailError("MOVE_UNCERTAIN");
    return await op.select(current, false, async selected => {
      if (selected.nonSticky || selected.validity !== window.validity) throw new IcloudMailError("MOVE_UNCERTAIN");
      const uid = await verifyDestination(op, selected, window.next, mapped, hash);
      return {
        old_message_id: id, old_folder_id: plan.source.folder_id,
        new_message_id: op.handles.message(target.path, selected.validity, uid), new_folder_id: target.folder_id,
      };
    });
  } catch (error) {
    if (!issued) throw error;
    throw new IcloudMailError("MOVE_UNCERTAIN", { known_ids: [id] });
  }
}
