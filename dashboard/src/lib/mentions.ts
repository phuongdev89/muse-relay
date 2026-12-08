// Client-side port of the server's mention matcher
// (server/src/relay/groups.ts parseMentionTargets): case-insensitive,
// longest-prefix-first (so names containing spaces win over shorter ones),
// `@all` special-cased, boundary char must not be [a-z0-9_]. Used purely for
// RENDERING (composer mirror highlight + bubble badges) — the sent text stays
// raw and the server re-parses it authoritatively.

export interface MentionSpan {
  start: number;
  end: number;
  /** matched name without the leading `@` (original roster casing) */
  name: string;
  all: boolean;
}

export function parseMentionSpans(text: string, names: string[]): MentionSpan[] {
  if (text.length === 0 || names.length === 0) return [];
  const lowered = text.toLowerCase();
  const roster = names
    .map((n) => n.trim())
    .filter((n) => n.length > 0)
    .map((n) => ({ display: n, lowered: n.toLowerCase() }))
    // Longest first so `@Nyx Team` wins over a shorter `@Nyx`.
    .sort((a, b) => b.lowered.length - a.lowered.length);

  const isBoundary = (ch: string | undefined): boolean =>
    ch === undefined || !/[a-z0-9_]/.test(ch);

  const spans: MentionSpan[] = [];
  let lastEnd = -1;
  for (
    let i = lowered.indexOf("@");
    i !== -1;
    i = lowered.indexOf("@", i + 1)
  ) {
    // Overlap guard: keep spans ordered and disjoint.
    if (i < lastEnd) continue;
    const rest = lowered.slice(i + 1, i + 65);
    if (rest.startsWith("all") && isBoundary(lowered[i + 4])) {
      spans.push({ start: i, end: i + 4, name: "all", all: true });
      lastEnd = i + 4;
      continue;
    }
    for (const member of roster) {
      if (
        rest.startsWith(member.lowered) &&
        isBoundary(lowered[i + 1 + member.lowered.length])
      ) {
        spans.push({
          start: i,
          end: i + 1 + member.lowered.length,
          name: member.display,
          all: false,
        });
        lastEnd = i + 1 + member.lowered.length;
        break;
      }
    }
  }
  return spans;
}

/**
 * Splits text into plain segments and mention spans for badge rendering.
 * Mention segments carry the matched `@token` (original text casing); callers
 * wrap those in `<span class="mention-badge">` (`.is-all` for @all).
 */
export type MentionSegment =
  | { type: "text"; text: string }
  | { type: "mention"; text: string; name: string; all: boolean };

export function splitMentionSegments(text: string, names: string[] | undefined): MentionSegment[] {
  if (!names || names.length === 0) return [{ type: "text", text }];
  const spans = parseMentionSpans(text, names);
  if (spans.length === 0) return [{ type: "text", text }];
  const segments: MentionSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      segments.push({ type: "text", text: text.slice(cursor, span.start) });
    }
    segments.push({
      type: "mention",
      text: text.slice(span.start, span.end),
      name: span.name,
      all: span.all,
    });
    cursor = span.end;
  }
  if (cursor < text.length) {
    segments.push({ type: "text", text: text.slice(cursor) });
  }
  return segments;
}

/**
 * Splits text into plain segments and agent badge spans, matching BOTH `@Name`
 * (and `@all` when `includeAll !== false`) AND standalone `Name` for all
 * conversation participants. Uses strict boundary checks and skips URLs, `gw://`
 * paths, and email addresses so substrings inside words/links are never badged.
 */
export function splitAgentBadgeSegments(
  text: string,
  names: string[] | undefined,
  opts?: { includeAll?: boolean },
): MentionSegment[] {
  if (!text) return [{ type: "text", text }];
  const includeAll = opts?.includeAll !== false;
  const dedup = new Map<string, { display: string; lowered: string }>();
  for (const raw of names ?? []) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const lowered = trimmed.toLowerCase();
    if (!dedup.has(lowered)) {
      dedup.set(lowered, { display: trimmed, lowered });
    }
  }
  if (dedup.size === 0) {
    return [{ type: "text", text }];
  }

  // Longest first so `Nyx Team` wins over `Nyx`.
  const roster = Array.from(dedup.values()).sort(
    (a, b) => b.lowered.length - a.lowered.length,
  );
  const loweredText = text.toLowerCase();

  // Compute protected intervals (URLs, gw:// paths, emails) to never badge inside them.
  const protectedRanges: Array<{ start: number; end: number }> = [];
  const protectedRe =
    /(?:https?:\/\/|gw:\/\/)[^\s<>"')\]]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  let pm: RegExpExecArray | null;
  while ((pm = protectedRe.exec(text)) !== null) {
    protectedRanges.push({ start: pm.index, end: pm.index + pm[0].length });
  }

  const isBeforeAtOk = (ch: string | undefined): boolean =>
    ch === undefined || !/[\p{L}\p{N}_/.:-]/u.test(ch);
  const isBeforeNameOk = (ch: string | undefined): boolean =>
    ch === undefined || !/[\p{L}\p{N}_@/.:-]/u.test(ch);
  const isAfterOk = (ch: string | undefined): boolean =>
    ch === undefined || !/[\p{L}\p{N}_]/u.test(ch);

  const spans: MentionSpan[] = [];
  let pIdx = 0;
  let i = 0;

  while (i < text.length) {
    while (pIdx < protectedRanges.length && protectedRanges[pIdx]!.end <= i) {
      pIdx++;
    }
    const curProt = protectedRanges[pIdx];
    if (curProt && i >= curProt.start && i < curProt.end) {
      i = curProt.end;
      continue;
    }

    if (loweredText[i] === "@" && isBeforeAtOk(text[i - 1])) {
      if (includeAll && loweredText.startsWith("all", i + 1) && isAfterOk(text[i + 4])) {
        spans.push({ start: i, end: i + 4, name: "all", all: true });
        i += 4;
        continue;
      }
      let matched = false;
      for (const member of roster) {
        const end = i + 1 + member.lowered.length;
        if (loweredText.startsWith(member.lowered, i + 1) && isAfterOk(text[end])) {
          spans.push({ start: i, end, name: member.display, all: false });
          i = end;
          matched = true;
          break;
        }
      }
      if (matched) continue;
    }

    if (roster.length > 0 && isBeforeNameOk(text[i - 1])) {
      let matched = false;
      for (const member of roster) {
        const end = i + member.lowered.length;
        if (loweredText.startsWith(member.lowered, i) && isAfterOk(text[end])) {
          // Do not match if the span straddles into a protected range (e.g. email/URL).
          if (curProt && end > curProt.start) continue;
          spans.push({ start: i, end, name: member.display, all: false });
          i = end;
          matched = true;
          break;
        }
      }
      if (matched) continue;
    }

    i++;
  }

  if (spans.length === 0) return [{ type: "text", text }];
  const segments: MentionSegment[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) {
      segments.push({ type: "text", text: text.slice(cursor, span.start) });
    }
    segments.push({
      type: "mention",
      text: text.slice(span.start, span.end),
      name: span.name,
      all: span.all,
    });
    cursor = span.end;
  }
  if (cursor < text.length) {
    segments.push({ type: "text", text: text.slice(cursor) });
  }
  return segments;
}
