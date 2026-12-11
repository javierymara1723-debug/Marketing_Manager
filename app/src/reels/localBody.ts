import { applySpanishGlossary } from "../domain/glossary.ts";
import { checkBody, type Language } from "../domain/rules.ts";
import type { Word } from "../integrations/vidiq.ts";

export const LOCAL_BODY_SECONDS = 12;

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

/** Reuse the checked caption's teaching point, or use a general question if it cannot be shown safely. */
export function localBody(language: Language, caption: string, preferredHook: string) {
  const copy = COPY[language];
  const hook = safeLine(preferredHook, language);
  const lines = caption.split(/(?<=[.!?])\s+|\n+/).map((line) => safeLine(line, language));
  const detail = lines.find((line) => {
    const words = line.split(/\s+/);
    return words.length >= 5 && words.length <= 24 && words.every((w) => w.length <= 23)
      && line !== hook && !/\b(comment roof|comenta techo)\b/i.test(line);
  });
  const sentences = [detail, copy.lesson, copy.call].filter((line): line is string => !!line);
  if (detail && detail.split(/\s+/).length >= 16) sentences.splice(1, 1);
  const script = sentences.map((line) => /[.!?]$/.test(line) ? line : `${line}.`).join(" ");
  const tokens = script.split(/\s+/);
  const weights = tokens.map((word) => 1 + (/[.!?]$/.test(word) ? 0.6 : /[,;:]$/.test(word) ? 0.25 : 0));
  const step = (LOCAL_BODY_SECONDS - 0.8) / weights.reduce((sum, weight) => sum + weight, 0);
  const seconds = (value: number) => Math.round(value * 1000) / 1000;
  let at = 0.2;
  const words: Word[] = tokens.map((word, i) => {
    const start = at;
    at += step * weights[i]!;
    return [seconds(start), seconds(at), word];
  });
  const wrapped = hookLines(hook);
  const title = wrapped && wrapped.split("\n").length <= 3 && wrapped.split("\n").every((line) => line.length <= 23)
    ? wrapped
    : hookLines(copy.hook);
  return { script: { hook: title, script }, words };
}

/** A quiet PCM WAV supplies the length expected by existing renderers. The recorded intro, outro and music still play. */
export function silentBodyWav(): Buffer {
  const sampleRate = 8_000;
  const dataBytes = LOCAL_BODY_SECONDS * sampleRate * 2;
  const wav = Buffer.alloc(44 + dataBytes);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(dataBytes, 40);
  return wav;
}
