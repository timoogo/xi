const MARKERS = /(?:\b(?:lire la suite|continue reading)\b|\[\.\.\.\]|(?:the post\b[\s\S]*?\bappeared first on\b))[\s\S]*$/iu;

export const USABLE_MIN_WORDS = 25;
export const USABLE_MIN_CHARS = 120;
export type Usability = { usable: true; text: string } | { usable: false; code: "empty" | "title-only" | "too-short" };

const fold = (value: string) => value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase().replace(/\s+/g, " ").trim();

/** Remove common feed truncation markers and repeated titles before checking usable article text. */
export function usableText(title: string, body: string): Usability {
  let text = body.replace(MARKERS, "").trim();
  if (!text) return { usable: false, code: "empty" };
  const normalizedTitle = fold(title);
  const normalizedBody = fold(text);
  if (normalizedBody === normalizedTitle) return { usable: false, code: "title-only" };
  if (normalizedTitle && normalizedBody.startsWith(`${normalizedTitle} `)) text = text.slice(text.search(/\s/) + 1).trim();
  const cleaned = text.replace(/\s+/g, " ").trim();
  const words = cleaned.split(/\s+/u).filter(Boolean).length;
  if (words < USABLE_MIN_WORDS || cleaned.length < USABLE_MIN_CHARS) return { usable: false, code: "too-short" };
  return { usable: true, text: cleaned };
}
