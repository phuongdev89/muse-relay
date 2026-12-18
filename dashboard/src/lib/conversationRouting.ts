export interface RoutingParticipantLike {
  name: string;
}

export type ConversationSendRoute = "muse_single" | "group" | "mixed_muse" | "openai";

/**
 * Builds the mentionable roster for the group/mixed composer, placing any
 * non-image OpenAI LLM controllers first followed by Muse participants.
 */
export function buildComposerMentionNames(opts: {
  mode: string;
  museParticipants: readonly RoutingParticipantLike[];
  openaiParticipants: readonly RoutingParticipantLike[];
}): string[] | undefined {
  const { mode, museParticipants, openaiParticipants } = opts;
  if (museParticipants.length === 0 || (mode !== "muse_group" && mode !== "mixed")) {
    return undefined;
  }
  const seen = new Set<string>();
  const names: string[] = [];
  for (const p of [...openaiParticipants, ...museParticipants]) {
    const trimmed = p.name.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(trimmed);
  }
  return names.length > 0 ? names : undefined;
}

/**
 * Only pure Muse group rooms (without Desk mode and without an OpenAI LLM
 * controller) require an explicit `@mention` in the composer, because untagged
 * messages in pure `muse_group` fan out to nobody server-side.
 */
export function shouldRequireMention(opts: {
  mode: string;
  deskGroup: boolean;
  openaiParticipantCount: number;
}): boolean {
  return opts.mode === "muse_group" && !opts.deskGroup && opts.openaiParticipantCount === 0;
}

/**
 * Determines how an outgoing conversation message should be dispatched.
 * Rooms with an OpenAI LLM controller route untagged or LLM-tagged messages
 * to the OpenAI controller without waking Muses or falling back to `@all`.
 */
export function resolveConvSendRoute(opts: {
  mode: string;
  deskGroup: boolean;
  hasMuseTag: boolean;
  openaiParticipantCount: number;
}): ConversationSendRoute {
  const { mode, deskGroup, hasMuseTag, openaiParticipantCount } = opts;
  if (mode === "muse_single" && !deskGroup) {
    return "muse_single";
  }
  if (deskGroup || (mode === "muse_group" && openaiParticipantCount === 0)) {
    return "group";
  }
  if ((mode === "mixed" || openaiParticipantCount > 0) && hasMuseTag) {
    return "mixed_muse";
  }
  return "openai";
}

/**
 * Filters OpenAI dispatch targets to explicitly `@mention`ed controllers when
 * multiple OpenAI agents share a room, or returns all targets when untagged.
 */
export function selectOpenAITargets<T extends RoutingParticipantLike>(
  targets: readonly T[],
  rawPrompt: string,
  parseMentions: (
    prompt: string,
    names: string[],
  ) => ReadonlyArray<{ all: boolean; name: string }>,
): T[] {
  if (targets.length <= 1) return [...targets];
  const spans = parseMentions(
    rawPrompt,
    targets.map((t) => t.name),
  );
  const taggedNames = new Set(
    spans.filter((s) => !s.all).map((s) => s.name.toLowerCase()),
  );
  if (taggedNames.size === 0) return [...targets];
  const matched = targets.filter((t) => taggedNames.has(t.name.trim().toLowerCase()));
  return matched.length > 0 ? matched : [...targets];
}
