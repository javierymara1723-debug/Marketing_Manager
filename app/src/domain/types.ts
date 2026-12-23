import type { MediaStatus, PostStatus } from "./status.ts";
import type { Language, Platform, Violation } from "./rules.ts";
import type { ReelRecipe } from "./reelRecipe.ts";
import type { SafeAreaReview } from "./safeArea.ts";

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
  /** Copy of the file on the renderer, set at analysis time. */
  sourceId: string | null;
  /** Seconds; 0 for photos. */
  duration: number | null;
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
  /** Big on-screen text for the first seconds of a reel. Empty = the first sentence of the body. */
  hook: string;
  /** Search title for video platforms (YouTube Shorts, Facebook Reels). Empty = built from the hook. */
  title: string;
  /** Angle requested from the draft writer. */
  draftAngle?: string | null;
  reelRecipe?: ReelRecipe | null;
  /** What a reel's app would cover, checked on the finished video, and who kept it that way. */
  safeArea?: SafeAreaReview | null;
  /** Final text sent to Metricool. */
  text: string;
  violations: Violation[];
  /** The finished media on the renderer, private: "job:<id>" for a reel, "source:<id>" for a photo. */
  mediaRef: string | null;
  /** Public URL handed to Metricool; created only when an approved post is sent. */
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
