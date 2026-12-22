import { getStoredLang, translate, type I18nKey, type Lang } from "./i18n";

export type ResourceKind =
  | "image"
  | "video"
  | "audio"
  | "document"
  | "spreadsheet"
  | "archive"
  | "other";

const EXT_KIND: Record<string, ResourceKind> = {
  png: "image", jpg: "image", jpeg: "image", webp: "image", gif: "image",
  avif: "image", heic: "image", svg: "image",
  mp4: "video", webm: "video", mov: "video", mkv: "video", avi: "video",
  mp3: "audio", wav: "audio", m4a: "audio", flac: "audio", ogg: "audio",
  md: "document", txt: "document", pdf: "document", docx: "document", doc: "document",
  csv: "spreadsheet", xlsx: "spreadsheet",
  zip: "archive", rar: "archive", "7z": "archive", tar: "archive", gz: "archive",
};

const MIME_KIND: Record<string, ResourceKind> = {
  "application/pdf": "document",
  "text/markdown": "document",
  "text/plain": "document",
  "application/json": "document",
  "text/csv": "spreadsheet",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "spreadsheet",
  "application/zip": "archive",
};

const KIND_KEY: Record<ResourceKind, I18nKey> = {
  image: "res.image",
  video: "res.video",
  audio: "res.audio",
  document: "res.document",
  spreadsheet: "res.spreadsheet",
  archive: "res.archive",
  other: "res.other",
};

function extOf(path: string): string {
  const name = path.trim().split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot === -1 ? "" : name.slice(dot + 1).toLowerCase();
}

export function isGatewayPath(path: string): boolean {
  return path.trim().startsWith("gw://");
}

export function resourceKind(path: string, mimeType?: string | null): ResourceKind {
  const byExt = EXT_KIND[extOf(path)];
  if (byExt) return byExt;
  const mime = (mimeType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime) return "other";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return MIME_KIND[mime] ?? "other";
}

export function resourceLabel(
  path: string,
  lang: Lang = getStoredLang(),
  mimeType?: string | null,
): string {
  return translate(lang, KIND_KEY[resourceKind(path, mimeType)]);
}

/** Last path segment, for card titles. */
export function fileName(path: string): string {
  return path.trim().split("/").filter(Boolean).pop() ?? path;
}

export function directResourcePath(accountId: string, assetId: string, name: string): string {
  const filename = name.replace(/[\\/\r\n]/g, "_");
  return `m4a://${encodeURIComponent(accountId)}/${encodeURIComponent(assetId)}/${filename}`;
}

export function directResourceUrl(path: string): string | null {
  const match = /^m4a:\/\/([\w-]+)\/([\w-]+)\/.+$/.exec(path);
  if (!match) return null;
  return `/api/m4a/direct/${match[1]}/assets/${match[2]}?preview=1`;
}

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif"]);
const URL_RE = /https?:\/\/[^\s<>"')\]]+/g;

/** Any http(s) URLs mentioned in a text — used to render inline previews. */
export function extractUrls(text: string): string[] {
  return text.match(URL_RE) ?? [];
}

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
export const MAX_ATTACH_FILES = 4;

/** Validates and merges newly picked/dropped files against attachment limits. */
export function mergeAttachmentFiles(
  existing: File[],
  incoming: File[],
  maxFiles = MAX_ATTACH_FILES,
  maxBytes = MAX_UPLOAD_BYTES,
): { files: File[]; rejectedLarge: File[]; overflowCount: number } {
  const valid: File[] = [];
  const rejectedLarge: File[] = [];
  for (const file of incoming) {
    if (file.size < 1 || file.size > maxBytes) {
      rejectedLarge.push(file);
    } else {
      valid.push(file);
    }
  }
  const combined = [...existing];
  let overflowCount = 0;
  for (const file of valid) {
    const dup = combined.some(
      (f) => f.name === file.name && f.size === file.size && f.lastModified === file.lastModified,
    );
    if (dup) continue;
    if (combined.length < maxFiles) {
      combined.push(file);
    } else {
      overflowCount++;
    }
  }
  return { files: combined, rejectedLarge, overflowCount };
}

export function isImageUrl(url: string): boolean {
  try {
    return IMAGE_EXT.has(extOf(new URL(url).pathname));
  } catch {
    return false;
  }
}

const RESOURCE_INPUT_NOTE_RE = /\s*\[Input(?: files?)?: [^\]]*\]/g;

/** Legacy owner bubbles (and any hand-typed marker) may carry an
 * `[Input files: ...]` line; the attachment cards render the paths from
 * params.reference_file_paths, so bubbles display the text without it. */
export function stripResourceInputNote(text: string): string {
  return text.replace(RESOURCE_INPUT_NOTE_RE, "").trimEnd();
}

const REPLY_PREFIX_RE = /^\[Replying to [^\n]+\](?::\s*(?:"[^\n]*")?)?[ \t]*\r?\n+/;

/** Strips a leading `[Replying to ...]: "..."\n` or `[Replying to ...]\n`
 * header prepended when forwarding reply context to models/agents. */
export function stripReplyPrefix(text: string): string {
  return text.replace(REPLY_PREFIX_RE, "");
}

/** Builds a compact single-line ReplyToMeta payload from a message. */
export function buildReplyToMeta(
  sender: string,
  rawText: string,
  opts?: { messageId?: string; fallbackText?: string },
): { message_id?: string; sender: string; excerpt: string } {
  const cleanText = rawText.replace(/\s+/g, " ").trim();
  const base = cleanText || opts?.fallbackText || "";
  const excerpt = base.length > 140 ? `${base.slice(0, 137)}…` : base;
  return opts?.messageId
    ? { message_id: opts.messageId, sender, excerpt }
    : { sender, excerpt };
}
