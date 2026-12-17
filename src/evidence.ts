// Case and spacing don't matter, and "..." stands for text the quote left out.
const squash = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

/** The evidence quotes that aren't in the input: the model was told to copy them verbatim, and this checks it did. */
export function evidenceNotInInput(evidence: string[], input: string): string[] {
  const log = squash(input);
  return evidence.filter((quote) => {
    let from = 0;
    const pieces = quote
      .split(/\.{3,}|…/)
      .map(squash)
      .filter(Boolean);
    const found = pieces.every((piece) => {
      const at = log.indexOf(piece, from);
      from = at + piece.length;
      return at !== -1;
    });
    return pieces.length === 0 || !found;
  });
}
