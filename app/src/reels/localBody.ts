import { applySpanishGlossary } from "../domain/glossary.ts";
import { checkBody, type Language } from "../domain/rules.ts";

const COPY = {
  en: {
    hook: "Questions about your roof?",
    lesson: "Ask your roofer to show you photos of what they found and explain what needs attention.",
    call: "Comment ROOF for a free inspection.",
  },
  es: {
    hook: "¿Dudas sobre tu techo?",
    lesson: "Pídele a tu techero fotos de lo que encontró y una explicación de lo que necesita atención.",
    call: "Comenta TECHO para una inspección gratis.",
  },
};

function safeLine(text: string, language: Language): string {
  const clean = text.replace(/[{}\\<>]/g, "").replace(/\s+/g, " ").trim();
  const line = language === "es" ? applySpanishGlossary(clean) : clean;
  return /[#@]|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b/.test(line) || checkBody(line, language).length ? "" : line;
}

function hookLines(text: string): string {
  const lines: string[] = [];
  let current = "";
  for (const word of text.toUpperCase().split(/\s+/)) {
    if (current && current.length + word.length + 1 > 23) {
      lines.push(current);
      current = "";
    }
    current = current ? `${current} ${word}` : word;
  }
  if (current) lines.push(current);
  return lines.join("\n");
}

/**
 * The spoken script when no AI writer is connected: the checked caption's teaching point, what to ask a roofer,
 * and the exact call to action. A general question stands in for anything that cannot be said safely.
 */
export function localBody(language: Language, caption: string, preferredHook: string): { hook: string; script: string } {
  const copy = COPY[language];
  const hook = safeLine(preferredHook, language);
  const lines = caption.split(/(?<=[.!?])\s+|\n+/).map((line) => safeLine(line, language));
  const detail = lines.find((line) => {
    const words = line.split(/\s+/);
    return words.length >= 5 && words.length <= 24 && words.every((w) => w.length <= 23)
      && line !== hook && !/\b(comment roof|comenta techo)\b/i.test(line);
  });
  // Spoken hook first (a question reads well aloud), then the point, the question to ask, and the call to action.
  const opener = hook && /[?]$/.test(hook) && hook.split(/\s+/).length <= 10 ? hook : detail ? "" : copy.hook;
  const sentences = [opener, detail, copy.lesson, copy.call].filter((line): line is string => !!line);
  // Too short to carry a reel: open with the general question as well.
  if (sentences.join(" ").split(/\s+/).length < 26 && !sentences.includes(copy.hook)) sentences.unshift(copy.hook);
  const script = sentences.map((line) => /[.!?]$/.test(line) ? line : `${line}.`).join(" ");
  const wrapped = hookLines(hook);
  const title = wrapped && wrapped.split("\n").length <= 3 && wrapped.split("\n").every((line) => line.length <= 23)
    ? wrapped
    : hookLines(copy.hook);
  return { hook: title, script };
}

/** Stands in for the AI script writer. The voice still reads it: a reel is never made without a voice over. */
export const localScriptWriter = {
  script: async (req: { language: Language; caption: string; hook: string }) => localBody(req.language, req.caption.split("\nFix these problems")[0]!, req.hook),
};
