import type { Diagnosis } from "./schema.ts";

// A value that runs over several lines (a config block quoted as evidence, a fix in steps) keeps its
// later lines under its first, so they still read as part of it and not as lines of the report.
const hang = (text: string, pad: string): string => text.trimEnd().replace(/\r?\n/g, `\n${pad}`);

export function renderDiagnosis(d: Diagnosis, notInInput: string[] = []): string {
  const label = " ".repeat("Root cause: ".length);
  return [
    `Issue:      ${d.issue_category} (${d.severity})`,
    `Confidence: ${(d.confidence * 100).toFixed(0)}%`,
    `Root cause: ${hang(d.root_cause, label)}`,
    `Fix:        ${hang(d.suggested_fix, label)}`,
    `Evidence:`,
    ...d.evidence.map(
      (e) => `  - ${hang(e, "    ")}${notInInput.includes(e) ? "  [not in the input]" : ""}`,
    ),
  ].join("\n");
}
