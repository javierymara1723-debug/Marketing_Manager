// The spine of the app: every media item and post has exactly one status, and
// only the transitions listed here are allowed.

export const MEDIA_STATUSES = ["new", "analyzing", "selected", "rejected", "failed"] as const;
export type MediaStatus = (typeof MEDIA_STATUSES)[number];

export const POST_STATUSES = [
  "drafting",
  "needs_fix",
  "ready_for_review",
  "approved",
  "sending",
  "scheduled",
  "published",
  "failed",
  "rejected",
] as const;
export type PostStatus = (typeof POST_STATUSES)[number];

const MEDIA_TRANSITIONS: Record<MediaStatus, readonly MediaStatus[]> = {
  new: ["analyzing"],
  analyzing: ["selected", "rejected", "failed"],
  // People can override the sorting result, and eligible review items may be checked again.
  selected: ["rejected"],
  rejected: ["selected", "analyzing"],
  failed: ["analyzing"],
};

const POST_TRANSITIONS: Record<PostStatus, readonly PostStatus[]> = {
  drafting: ["needs_fix", "ready_for_review", "failed"],
  needs_fix: ["drafting", "ready_for_review", "rejected"],
  ready_for_review: ["approved", "needs_fix", "rejected", "drafting"],
  // Editing an approved post sends it back through the checks.
  approved: ["sending", "ready_for_review", "needs_fix", "rejected"],
  sending: ["scheduled", "failed"],
  scheduled: ["published", "failed"],
  published: [],
  failed: ["drafting", "approved", "rejected"],
  rejected: [],
};

export class TransitionError extends Error {
  readonly kind: "media" | "post";
  readonly from: string;
  readonly to: string;
  constructor(kind: "media" | "post", from: string, to: string) {
    super(`A ${kind} cannot move from "${from}" to "${to}".`);
    this.name = "TransitionError";
    this.kind = kind;
    this.from = from;
    this.to = to;
  }
}

export function canMoveMedia(from: MediaStatus, to: MediaStatus): boolean {
  return MEDIA_TRANSITIONS[from].includes(to);
}

export function canMovePost(from: PostStatus, to: PostStatus): boolean {
  return POST_TRANSITIONS[from].includes(to);
}

export function assertMediaMove(from: MediaStatus, to: MediaStatus): void {
  if (!canMoveMedia(from, to)) throw new TransitionError("media", from, to);
}

export function assertPostMove(from: PostStatus, to: PostStatus): void {
  if (!canMovePost(from, to)) throw new TransitionError("post", from, to);
}

/** Plain-language label shown in the queue. */
export const POST_STATUS_LABEL: Record<PostStatus, string> = {
  drafting: "Writing",
  needs_fix: "Needs a fix",
  ready_for_review: "Ready for review",
  approved: "Approved",
  sending: "Sending to Metricool",
  scheduled: "Scheduled",
  published: "Published",
  failed: "Failed",
  rejected: "Rejected",
};
