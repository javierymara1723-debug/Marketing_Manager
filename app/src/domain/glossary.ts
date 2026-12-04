// Words Marva says one way only (George, Dec 4 2026). Claude is told, and the text is fixed after it writes, in case it slips.

/** Lines added to every prompt that writes Spanish. */
export const SPANISH_GLOSSARY = `Spanish word list. When the text talks about one of these things, use exactly this word. Do not bring them up otherwise:
- synthetic underlayment = "papel sintético" (never "membrana sintética", "capa sintética", "base sintética", "bajocapa" or "underlayment").`;

const NOUN = String.raw`(?:sub-?capa|bajo-?capa|capa(?:\s+(?:base|inferior|protectora))?|membrana|base|fieltro|l[aá]mina|manta|tela|forro|underlayment|underlay|aislante)`;
const ARTICLES: Record<string, string> = { la: "el", una: "un", esta: "este", esa: "ese", nuestra: "nuestro", tu: "tu", su: "su", otra: "otro", nueva: "nuevo" };

const SYNTHETIC = new RegExp(String.raw`(?:\b(la|una|esta|esa|nuestra|tu|su|otra|nueva)\s+)?\b${NOUN}(?:\s+de\s+(?:techo|protecci[oó]n|base))?\s+sint[eé]tic[ao]s?\b`, "gi");
const ENGLISH = /\b(?:el\s+|un\s+)?synthetic\s+underlayment\b|\bunderlayment\s+sint[eé]tico\b/gi;

/** Spanish text with Marva's words: "papel sintético" for synthetic underlayment. */
export function applySpanishGlossary(text: string): string {
  const keepCase = (orig: string, word: string) => (orig[0] === orig[0]!.toUpperCase() && orig[0] !== orig[0]!.toLowerCase() ? word[0]!.toUpperCase() + word.slice(1) : word);
  return text
    .replace(SYNTHETIC, (m, art?: string) => {
      const swapped = art ? keepCase(art, ARTICLES[art.toLowerCase()] ?? art) + " " : "";
      const rest = art ? "papel sintético" : keepCase(m, "papel sintético");
      return /^[A-ZÁÉÍÓÚ]{4,}/.test(m.replace(/^\S+\s+/, art ? "" : "")) && m === m.toUpperCase() ? (swapped + "papel sintético").toUpperCase() : swapped + rest;
    })
    .replace(ENGLISH, (m) => (m === m.toUpperCase() ? "PAPEL SINTÉTICO" : /^el|^un/i.test(m) ? `${m.split(/\s+/)[0]} papel sintético` : keepCase(m, "papel sintético")));
}
