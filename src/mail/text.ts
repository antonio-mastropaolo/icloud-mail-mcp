import { compile } from "html-to-text";
import { LIMITS } from "../config.js";
import { IcloudMailError } from "../errors.js";
import type { BodyPage, ReadInput } from "../types.js";
import { normalize, sha256 } from "./content.js";
import { cursorSpace, fitsResult, type Handles } from "../imap/ids.js";

const overflow = "\u0000depth-limit\u0000";
const htmlToText = compile({
  wordwrap: false,
  limits: { maxInputLength: LIMITS.textBytes, maxDepth: 128, ellipsis: overflow },
  selectors: [
    ...["head", "script", "style", "noscript", "form", "input", "button", "textarea", "select",
      "img", "video", "audio", "object", "embed", "iframe", "svg", "canvas", "template", "picture",
      "[hidden]", '[aria-hidden="true"]', '[style*="display:none"]', '[style*="visibility:hidden"]',
      '[style*="visibility:collapse"]'].map(selector => ({ selector, format: "skip" })),
    { selector: "a", format: "inline" },
  ],
});

export function visible(text: string) {
  return normalize(text).replace(/(?![\n\t])[\p{Cc}\p{Bidi_Control}\p{Cs}]/gu,
    char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
}

export function clip(text: string, max: number) {
  let end = 0;
  for (const scalar of text) {
    if (max-- <= 0) break;
    end += scalar.length;
  }
  return text.slice(0, end);
}

export type Projection = { text: string; source: BodyPage["source"] };

export function project(plain?: string, html?: string): Projection {
  if (Buffer.byteLength(plain ?? "") + Buffer.byteLength(html ?? "") > LIMITS.textBytes) {
    throw new IcloudMailError("LIMIT_EXCEEDED");
  }
  if (plain) return { source: "plain", text: normalize(plain) };
  if (!html) return { source: "none", text: "" };
  const normalized = html.replace(/\bstyle\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi,
    (_, style: string) => "style=" + style.toLowerCase().replace(/\s+/g, ""));
  const text = htmlToText(normalized);
  if (text.includes(overflow) || Buffer.byteLength(text) > LIMITS.textBytes) throw new IcloudMailError("LIMIT_EXCEEDED");
  return { source: "html", text: normalize(text) };
}

export function paginateBody(
  handles: Handles, binding: readonly unknown[], projection: Projection, input: ReadInput, fields: object,
): BodyPage {
  const max = input.max_chars ?? LIMITS.readDefaultChars;
  const text = visible(projection.text);
  const cursor = handles.continuation<{ chars: number; index: number }>(
    ["body-v1", ...binding, max, projection.source, sha256(text)]);
  const { chars, index } = input.body_cursor ? cursor.load(input.body_cursor) : { chars: 0, index: 0 };
  const scalars = Array.from(clip(text.slice(index), max));
  const body = {
    source: projection.source, offset_chars: chars, truncated: false, next_body_cursor: null, text: "",
  };
  // Escaping a single scalar in JSON can cost six bytes. Find the largest
  // prefix fitting the actual UTF-8 envelope without splitting a surrogate.
  let lo = 0;
  let hi = scalars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const part = scalars.slice(0, mid).join("");
    const more = index + part.length < text.length;
    if (fitsResult({ ...fields, body: { ...body, text: part, truncated: more, next_body_cursor: more ? cursorSpace : null } })) {
      lo = mid;
    } else hi = mid - 1;
  }
  if (!lo && (scalars.length || !fitsResult({ ...fields, body }))) throw new IcloudMailError("LIMIT_EXCEEDED");
  const part = scalars.slice(0, lo).join("");
  const end = index + part.length;
  const truncated = end < text.length;
  return {
    ...body, text: part, truncated,
    next_body_cursor: truncated ? cursor.save({ index: end, chars: chars + lo }) : null,
  };
}
