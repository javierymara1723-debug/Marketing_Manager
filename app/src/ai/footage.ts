// Looks at the pictures of a clip before a reel may use it (George, Dec 22 2026: standing seam reels showed
// metal deck from a commercial job). File and folder names say which job a clip came from, not what it shows.
import { z } from "zod";
import type { MediaItem } from "../domain/types.ts";
import { FRAME_SUBJECTS, type FrameLook } from "../domain/footage.ts";
import type { ClaudeClient, ImageInput } from "./claude.ts";

/** What every frame shows, plus one factual line about the clip. */
export interface FootageReport { frames: FrameLook[]; description: string }

export interface FootageLooker {
  look(input: { item: MediaItem; images: ImageInput[] }): Promise<FootageReport>;
}

const ReportSchema = z.object({
  frames: z.array(z.object({
    frame: z.number().describe("Frame number, starting at 1."),
    evidence: z.string().describe("What you see that decides it, in at most 15 words."),
    subject: z.enum(FRAME_SUBJECTS),
    clear: z.boolean().describe("False when the frame is too dark, blurry or far away for a homeowner to tell what it shows."),
  })),
  description: z.string().describe("One or two factual sentences on what the clip shows: the roof, what the crew is doing, the kind of building. Only what is visible."),
});

export const FOOTAGE_SYSTEM = `You check raw job footage for Marva Roofing, a roofing company in the Rio Grande Valley, Texas. The frames come from one clip, in order. A reel may only use the clip if it really shows the reel's subject, so a wrong label puts the wrong roof in front of the public. Look closely at each frame and name the roof the camera is about. Ignore roofs of neighboring buildings in the background.

Subjects:
- standing_seam: finished metal roof panels, wide and flat between tall, narrow raised seams, with no screws showing. Includes the crew carrying, cutting, bending or installing those panels, and the coil or machine that forms them.
- exposed_metal: ribbed or corrugated metal roof panels held by rows of visible screws, as the finished roof.
- metal_deck: structural steel deck on a commercial building. Deep, evenly repeated wide ribs (flutes) that carry insulation and a flat roof. Often gray, galvanized, primer red or rusty, seen on a flat or nearly flat roof next to yellow or white insulation boards, parapet walls, steel joists, open holes or big rooftop air conditioners. It is NOT a metal roof and NOT standing seam, even though it is metal with ribs.
- shingles: asphalt shingles.
- stone_coated: stone coated steel panels.
- tile: clay or concrete tile.
- tpo: white or light single-ply membrane, with its seams, plates or welding.
- flat: any other flat or low-slope roofing (modified bitumen, built-up, coating, insulation boards going down).
- gutters: gutters or downspouts are what the frame is about.
- prep: roof work with no finished roof material in view: underlayment, plywood, tear-off, flashing work.
- none: no roof work in view (yard, wall, sky, truck, people, inside a building).

Tell standing_seam from metal_deck by the building and the shape, not by color: a sloped house roof with thin seams is standing seam; a flat commercial roof with deep wide ribs is metal deck. If you can't tell which one it is, set clear to false. The file name is only a hint and is often wrong. Never name people, addresses or plates.`;

export class ClaudeFootageLooker implements FootageLooker {
  private client: Pick<ClaudeClient, "structured">;
  constructor(client: Pick<ClaudeClient, "structured">) {
    this.client = client;
  }
  async look({ item, images }: { item: MediaItem; images: ImageInput[] }): Promise<FootageReport> {
    const r = await this.client.structured({
      system: FOOTAGE_SYSTEM,
      prompt: `File name: ${JSON.stringify(item.name)}. ${images.length} frame${images.length === 1 ? "" : "s"}, in order. Report on every frame.`,
      schema: ReportSchema,
      images,
    });
    // A frame that was skipped in the answer was not checked, so it never counts as showing the subject.
    const byFrame = new Map(r.frames.map((f) => [f.frame, f]));
    return {
      description: r.description.trim(),
      frames: images.map((_, i) => { const f = byFrame.get(i + 1); return f ? { subject: f.subject, clear: f.clear } : { subject: "none", clear: false }; }),
    };
  }
}

/** Without Claude nobody can look at the clips, so nothing passes: reels wait instead of going out unchecked. */
export const NO_FOOTAGE_LOOKER = "Every clip is looked at before a reel uses it, and Claude isn't connected (ANTHROPIC_API_KEY), so this reel was not made.";
export const blindLooker: FootageLooker = { look: async () => { throw new Error(NO_FOOTAGE_LOOKER); } };
