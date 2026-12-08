export {
  canonicalManifest,
  sha256Hex,
  signMessage,
  stableStringify,
  verifyMessageSignature,
  verifyPatchSignature,
  type SignedMessageFields,
} from "./crypto.js";

export {
  GROUP_TURN_LIMIT,
  buildGroupContext,
  buildGroupRules,
  fanoutGroupMessage,
  parseMentionTargets,
  truncateUtterance,
  type FanoutGroupMessageOpts,
  type GroupContextHistoryItem,
  type GroupFanoutTarget,
  type GroupMemberLike,
} from "./groups.js";

export {
  claimPatch,
  listPendingPatchIdsForRecipient,
  markPendingPatchSkipped,
  markSatisfiedPatchReconciled,
  reconcileSatisfiedPendingPatchesForMuse,
  resolvePatchMuse,
  submitPatchResult,
  type ResolvedPatchMuse,
} from "./patches.js";

export {
  claimMessage,
  isRegisteredRecipient,
  listPendingMessageIdsForRecipient,
  resolveMuse,
  startLeaseSweeper,
  stopLeaseSweeper,
  submitRelayMessage,
  submitResult,
  sweepExpiredLeases,
  type ResolvedMuse,
  type SubmitResultMeta,
} from "./queue.js";

export { beginRelayShutdown, mountRelayRoutes } from "./routes.js";

export { attachRelayWebSocket, closeRelayWebSockets } from "./ws.js";

export {
  compareSemver,
  isValidFilePath,
  isVersionAlreadySatisfied,
  normalizeResultMetaValue,
  parseReferenceFilePathsByRecipient,
  prependReplyQuote,
  validateParams,
  validatePatchManifest,
  validatePatchResultBody,
  validateResultBody,
  type PatchDirection,
  type PatchManifest,
  type ReplyToMeta,
} from "./validation.js";
