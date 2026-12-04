import type { MediaStatus, PostStatus } from "./status.ts";
import type { Language, Platform, Violation } from "./rules.ts";

export type MediaKind = "photo" | "video";

export interface MediaItem {
  id: string;
  driveFileId: string;
  name: string;
  kind: MediaKind;
  mimeType: string;
  status: MediaStatus;
  /** 0-100 from the selection step. */
  score: number | null;
  /** What the AI saw, in plain words. Used as grounding for captions. */
  description: string | null;
  roofSystem: string | null;
  rejectReason: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface Post {
  id: string;
  /** Media used by this post, in order. */
  mediaIds: string[];
  platform: Platform;
  language: Language;
  status: PostStatus;
  body: string;
  topicTag: string;
  sitePath: string | null;
  /** Final text sent to Metricool. */
  text: string;
  violations: Violation[];
  /** URL of the rendered or edited media, public only after approval. */
  mediaUrl: string | null;
  scheduledFor: string | null;
  approvedBy: string | null;
  approvedAt: string | null;
  metricoolPostId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface StatusEvent {
  id: number;
  subject: "media" | "post";
  subjectId: string;
  from: string | null;
  to: string;
  actor: string;
  note: string | null;
  at: string;
}
