// Case and spacing don't matter, and "..." stands for text the quote left out.
const squash = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

// Quote marks or backticks the model put around a quote ("…", `…`, “…”) aren't text it copied from the log.
const WRAP = /^[\s"'`“”‘’]+|[\s"'`“”‘’]+$/g;

function inLog(quote: string, log: string): boolean {
  let from = 0;
  const pieces = quote
    .split(/\.{3,}|…/)
    .map(squash)
    .filter(Boolean);
  return (
    pieces.length > 0 &&
    pieces.every((piece) => {
      const at = log.indexOf(piece, from);
      from = at + piece.length;
      return at !== -1;
    })
  );
}

/** The evidence quotes that aren't in the input: the model was told to copy them verbatim, and this checks it did.
 *  A quote is looked for as written, then without the marks around it, so a log's own quotes still match.
 *  A whole line is matched before "..." is read as left-out text: a failed ping prints a line of only dots. */
export function evidenceNotInInput(evidence: string[], input: string): string[] {
  const log = squash(input);
  const lines = new Set(input.split("\n").map(squash).filter(Boolean));
  const found = (quote: string): boolean => lines.has(squash(quote)) || inLog(quote, log);
  return evidence.filter((quote) => !found(quote) && !found(quote.replace(WRAP, "")));
}
