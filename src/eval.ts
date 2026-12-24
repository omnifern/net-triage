import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { diagnose, DiagnoseError, DEFAULT_MODEL, MAX_INPUT_CHARS } from "./diagnose.ts";
import { callsCostUsd } from "./cost.ts";
import { evidenceNotInInput } from "./evidence.ts";
import { ISSUE_CATEGORIES } from "./schema.ts";

export interface Fixture {
  name: string;
  input: string;
  expected: string;
}

export interface EvalCase {
  name: string;
  expected: string;
  predicted: string;
  confidence: number;
  correct: boolean;
  /** The evidence quotes that aren't in the fixture's input (the same check the CLI marks "[not in the input]"). */
  notInInput: string[];
  costUsd: number;
  /** Why there is no diagnosis, when the model gave none ("predicted" is then "none"). */
  error?: string;
}

export interface CategoryScore {
  correct: number;
  total: number;
}

export interface EvalResult {
  cases: EvalCase[];
  correct: number;
  total: number;
  accuracy: number;
  totalCostUsd: number;
  byCategory: Record<string, CategoryScore>;
  /** Wrong answers given with confidence at or above CONFIDENT: the ones an operator would act on without checking. */
  confidentlyWrong: string[];
  /** Answers, right or wrong, quoting a line that isn't in the fixture: a right category on made-up evidence
   *  still counts toward accuracy, and this keeps it from being read as grounded. */
  inventedEvidence: string[];
}

/** The confidence at which a wrong diagnosis counts as confidently wrong. */
export const CONFIDENT = 0.8;

export function loadFixtures(dir: string): Fixture[] {
  const fixtures = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const input = readFileSync(join(dir, e.name, "input.txt"), "utf8");
      // diagnose() refuses these, but only when the eval reaches them: every fixture before was already paid for
      if (!input.trim()) throw new Error(`fixture "${e.name}": input.txt is empty`);
      if (input.length > MAX_INPUT_CHARS)
        throw new Error(
          `fixture "${e.name}": input.txt is too big for one request (${input.length.toLocaleString("en-US")} ` +
            `characters, the limit is ${MAX_INPUT_CHARS.toLocaleString("en-US")})`,
        );
      let meta: { issue_category?: unknown } | undefined;
      try {
        meta = JSON.parse(readFileSync(join(dir, e.name, "expected.json"), "utf8"));
      } catch (err) {
        // a bare "Unexpected token } in JSON" said nothing about which of the fixtures was broken
        if (!(err instanceof SyntaxError)) throw err;
        throw new Error(`fixture "${e.name}": expected.json isn't valid JSON (${err.message})`);
      }
      const expected = meta?.issue_category;
      if (
        typeof expected !== "string" ||
        !(ISSUE_CATEGORIES as readonly string[]).includes(expected)
      ) {
        throw new Error(
          `fixture "${e.name}": expected.json has an invalid issue_category: ${JSON.stringify(expected)}`,
        );
      }
      return { name: e.name, input, expected };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  // --dir pointed at one fixture, or at an empty directory, used to run 0/0 and exit 0
  if (!fixtures.length)
    throw new Error(
      `no fixtures in ${dir} (each fixture is a directory holding input.txt and expected.json)`,
    );
  return fixtures;
}

export async function runEval(
  fixtures: Fixture[],
  options: { model?: string; thinking?: boolean; client?: Anthropic } = {},
): Promise<EvalResult> {
  const model = options.model ?? DEFAULT_MODEL;
  const cases: EvalCase[] = [];
  for (const fx of fixtures) {
    let result;
    try {
      result = await diagnose(fx.input, {
        client: options.client,
        model,
        thinking: options.thinking,
      });
    } catch (err) {
      // A model that gives no diagnosis got that fixture wrong. Thrown, it ended the eval with no score after every
      // fixture before it was paid for.
      if (!(err instanceof DiagnoseError)) throw err;
      cases.push({
        name: fx.name,
        expected: fx.expected,
        predicted: "none",
        confidence: 0,
        correct: false,
        notInInput: [],
        costUsd: callsCostUsd(err.usages, model),
        error: err.message,
      });
      continue;
    }
    const { diagnosis, usages } = result;
    cases.push({
      name: fx.name,
      expected: fx.expected,
      predicted: diagnosis.issue_category,
      confidence: diagnosis.confidence,
      correct: diagnosis.issue_category === fx.expected,
      notInInput: evidenceNotInInput(diagnosis.evidence, fx.input),
      costUsd: callsCostUsd(usages, model),
    });
  }
  const correct = cases.filter((c) => c.correct).length;
  const total = cases.length;
  const byCategory: Record<string, CategoryScore> = {};
  for (const c of cases) {
    const score = (byCategory[c.expected] ??= { correct: 0, total: 0 });
    score.total++;
    if (c.correct) score.correct++;
  }
  return {
    cases,
    correct,
    total,
    accuracy: total ? correct / total : 0,
    totalCostUsd: cases.reduce((s, c) => s + c.costUsd, 0),
    byCategory,
    confidentlyWrong: cases
      .filter((c) => !c.correct && c.confidence >= CONFIDENT)
      .map((c) => c.name),
    inventedEvidence: cases.filter((c) => c.notInInput.length > 0).map((c) => c.name),
  };
}
