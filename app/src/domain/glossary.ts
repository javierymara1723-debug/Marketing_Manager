// Words Marva says one way only (George, Dec 4 2026). Claude is told, and the text is fixed after it writes, in case it slips.

/** Lines added to every prompt that writes Spanish. */
export const SPANISH_GLOSSARY = `Spanish word list. When the text talks about one of these things, use exactly this word. Do not bring them up otherwise:
- synthetic underlayment = "papel sintético" (never "bajo techo sintético", "bajotecho", "membrana sintética", "capa sintética", "base sintética", "lámina sintética", "bajocapa" or "underlayment").
- standing seam (metal roof) = "standing seam", in English, never translated (for example "un techo de metal standing seam"; never "junta alzada", "costura de pie", "junta levantada", "engargolado" or "costura vertical").`;

// Standing seam stays in English in Spanish (George, Dec 8 2026): any translation becomes "standing seam".
const SEAM = /(?:\bde\s+)?\b(?:doble\s+)?(?:juntas?|costuras?|uni[oó]n(?:es)?|engargolados?)\s+(?:alzadas?|levantadas?|elevadas?|verticales?|de\s+pie|engargoladas?)\b|(?:\bde\s+)?\b(?:doble\s+)?engargolad[oa]s?\b/gi;

const NOUN = String.raw`(?:sub-?capa|bajo-?capa|bajo[\s-]?techo|capa(?:\s+(?:base|inferior|protectora))?|membrana|base|fieltro|l[aá]mina|manta|tela|forro|underlayment|underlay|aislante)`;
const ARTICLES: Record<string, string> = { la: "el", una: "un", esta: "este", esa: "ese", nuestra: "nuestro", tu: "tu", su: "su", otra: "otro", nueva: "nuevo" };

const SYNTHETIC = new RegExp(String.raw`(?:\b(la|una|esta|esa|nuestra|tu|su|otra|nueva)\s+)?\b${NOUN}(?:\s+de\s+(?:techo|protecci[oó]n|base))?\s+sint[eé]tic[ao]s?\b`, "gi");
const ENGLISH = /\b(?:el\s+|un\s+)?synthetic\s+underlayment\b|\bunderlayment\s+sint[eé]tico\b/gi;

/** Spanish text with Marva's words: "papel sintético" for synthetic underlayment, "standing seam" kept in English. */
export function applySpanishGlossary(text: string): string {
  const keepCase = (orig: string, word: string) => (orig[0] === orig[0]!.toUpperCase() && orig[0] !== orig[0]!.toLowerCase() ? word[0]!.toUpperCase() + word.slice(1) : word);
  return text
    .replace(SEAM, (m) => (m === m.toUpperCase() && /[A-Z]/.test(m) ? "STANDING SEAM" : "standing seam"))
    .replace(SYNTHETIC, (m, art?: string) => {
      const swapped = art ? keepCase(art, ARTICLES[art.toLowerCase()] ?? art) + " " : "";
      const rest = art ? "papel sintético" : keepCase(m, "papel sintético");
      return /^[A-ZÁÉÍÓÚ]{4,}/.test(m.replace(/^\S+\s+/, art ? "" : "")) && m === m.toUpperCase() ? (swapped + "papel sintético").toUpperCase() : swapped + rest;
    })
    .replace(ENGLISH, (m) => (m === m.toUpperCase() ? "PAPEL SINTÉTICO" : /^el|^un/i.test(m) ? `${m.split(/\s+/)[0]} papel sintético` : keepCase(m, "papel sintético")));
}

/** Spanish text that still names synthetic underlayment some other way (the posting-rules check flags it). */
export function glossaryMisses(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(\p{L}+(?:[\s-]+(?:de\s+)?\p{L}+)?)\s+sint[eé]tic[ao]s?\b/giu)) {
    const before = m[1]!.toLowerCase();
    if (/(^|\s)papel$|(^|\s)tejas?$|(^|\s)(?:pasto|c[eé]sped|fibra|material(?:es)?)$/u.test(before)) continue;
    out.push(m[0]);
  }
  for (const m of text.matchAll(/\bunderlay(?:ment)?\b|\bbajotecho\b/giu)) out.push(m[0]);
  for (const m of text.matchAll(SEAM)) out.push(m[0]);
  return [...new Set(out)];
}
