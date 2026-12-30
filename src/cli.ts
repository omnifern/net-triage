#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import type Anthropic from "@anthropic-ai/sdk";
import { fileURLToPath } from "node:url";
import { diagnose, DEFAULT_MODEL } from "./diagnose.ts";
import { callsCostUsd, MODEL_PRICING } from "./cost.ts";
import { evidenceNotInInput } from "./evidence.ts";
import { renderDiagnosis } from "./render.ts";
import { CONFIDENT, loadFixtures, runEval } from "./eval.ts";

export interface Flags {
  positionals: string[];
  model?: string;
  thinking: boolean;
  json: boolean;
  dir: string;
  minAccuracy?: number;
  // the --min-accuracy value as given when it isn't a fraction from 0 to 1 ("90", "abc", or nothing after it)
  badMinAccuracy?: string;
  only?: string[];
  list: boolean;
  // flags that aren't net-triage's ("--jsn", "--modle"): a typo must not run, and spend, as if it weren't there
  unknown: string[];
  // --model, --only or --dir with nothing after it, or with the next flag where its value should be
  // ("eval --only --json"): left out, --only would run (and pay for) every fixture
  missingValue: string[];
  // --only, --list, --dir or --min-accuracy given at all: they only mean something to eval
  evalOnly: string[];
}

// The flags that take a value, which may also be written --flag=value.
const VALUE_FLAGS = ["--model", "--only", "--dir", "--min-accuracy"];

export function parseFlags(given: string[]): Flags {
  // "--model=claude-opus-4-8" is "--model claude-opus-4-8". An "=" with nothing after it is a missing value: its
  // empty slot is never a log name, and never "" taken as the model or the fixtures' folder.
  const args: string[] = [];
  const emptyAt = new Set<number>();
  for (const a of given) {
    const eq = a.indexOf("=");
    if (a.startsWith("--") && eq > 2 && VALUE_FLAGS.includes(a.slice(0, eq))) {
      args.push(a.slice(0, eq));
      if (eq === a.length - 1) emptyAt.add(args.length);
      args.push(a.slice(eq + 1));
    } else args.push(a);
  }
  const positionals: string[] = [];
  let model: string | undefined;
  let thinking = true;
  let json = false;
  let dir = "fixtures";
  let minAccuracy: number | undefined;
  let badMinAccuracy: string | undefined;
  let only: string[] | undefined;
  let list = false;
  const unknown: string[] = [];
  const missingValue: string[] = [];
  const evalOnly: string[] = [];
  const valueOf = (flag: string, i: number): string | undefined => {
    const v = args[i];
    if (v === undefined || v === "" || (v.startsWith("--") && v.length > 2)) {
      missingValue.push(flag);
      return undefined;
    }
    return v;
  };
  for (let i = 0; i < args.length; i++) {
    if (emptyAt.has(i)) continue; // "--dir=": said missing by its flag
    const a = args[i];
    if (["--only", "--list", "--dir", "--min-accuracy"].includes(a) && !evalOnly.includes(a))
      evalOnly.push(a);
    if (a === "--model") {
      const v = valueOf(a, i + 1);
      if (v !== undefined) {
        model = v;
        i++;
      }
    } else if (a === "--no-thinking") {
      thinking = false;
    } else if (a === "--json") {
      json = true;
    } else if (a === "--list") {
      list = true;
    } else if (a === "--min-accuracy") {
      const raw = args[++i];
      const v = Number(raw);
      if (raw !== undefined && raw.trim() !== "" && Number.isFinite(v) && v >= 0 && v <= 1)
        minAccuracy = v;
      else badMinAccuracy = raw ?? "";
    } else if (a === "--only") {
      const v = valueOf(a, i + 1);
      if (v !== undefined) {
        i++;
        only = v
          .split(",")
          .map((n) => n.trim())
          .filter(Boolean);
        if (!only.length) missingValue.push(a); // "--only ," names nothing
      }
    } else if (a === "--dir") {
      const v = valueOf(a, i + 1);
      if (v !== undefined) {
        dir = v;
        i++;
      }
    } else if (a.startsWith("-") && a !== "-") {
      unknown.push(a);
    } else {
      positionals.push(a);
    }
  }
  return {
    positionals,
    model,
    thinking,
    json,
    dir,
    minAccuracy,
    badMinAccuracy,
    only,
    list,
    unknown,
    missingValue,
    evalOnly,
  };
}

// "-" reads the log from stdin, so output can be piped straight in: `ssh r1 'show logging' | net-triage -`.
// With nothing piped in, "-" would wait on the terminal forever: say how to use it instead.
export function readInput(
  file: string,
  read: (f: string | number) => string = (f) => readFileSync(f, "utf8"),
  stdinIsTTY: boolean = Boolean(process.stdin.isTTY),
): string {
  if (file === "-" && stdinIsTTY)
    throw new Error(
      "'-' reads a log piped in (e.g. `ssh r1 'show logging' | net-triage -`); nothing was piped",
    );
  return read(file === "-" ? 0 : file);
}

// --only runs just the named fixtures (re-checking one failure costs one call, not sixteen). A name that isn't a
// fixture is an error, so a typo can't turn into a quiet "0/0".
export function pickFixtures<T extends { name: string }>(fixtures: T[], only?: string[]): T[] {
  if (!only) return fixtures;
  const names = new Set(fixtures.map((f) => f.name));
  const unknown = only.filter((n) => !names.has(n));
  if (unknown.length)
    throw new Error(`no fixture named ${unknown.join(", ")} (see the fixtures directory)`);
  return fixtures.filter((f) => only.includes(f.name));
}

// For CI: with --min-accuracy, an eval below the bar exits 1 so a model or prompt change can't quietly regress.
export function evalExitCode(accuracy: number, min?: number): number {
  if (min === undefined) return 0;
  if (accuracy < min) {
    // Whole percents made 15/16 against 0.94 read "94% is below 94%": decimals are added until the two differ.
    let digits = 0;
    while (digits < 6 && (accuracy * 100).toFixed(digits) === (min * 100).toFixed(digits)) digits++;
    console.error(
      `Accuracy ${(accuracy * 100).toFixed(digits)}% is below --min-accuracy ${(min * 100).toFixed(digits)}%.`,
    );
    return 1;
  }
  return 0;
}

const USAGE = [
  "usage: net-triage <file | -> [--model m] [--no-thinking] [--json]",
  "       net-triage eval [--dir fixtures] [--only a,b] [--model m] [--no-thinking] [--min-accuracy 0.9] [--json]",
  "       net-triage eval --list [--dir fixtures] [--only a,b] [--json]",
].join("\n");

// Every call is priced from MODEL_PRICING; a model with no price there used to fail only after its first paid call
// (an eval stopped one fixture in, a diagnosis printed and then exited 2), so it is refused before any call.
export function unpricedModel(model: string | undefined): string | undefined {
  if (model === undefined || model in MODEL_PRICING) return undefined;
  return `No price for model ${model}, so its cost can't be shown. Priced: ${Object.keys(MODEL_PRICING).join(", ")}.`;
}

export async function main(argv: string[], client?: Anthropic): Promise<number> {
  const flags = parseFlags(argv);
  if (flags.unknown.length) {
    console.error(`Unknown flag ${flags.unknown.join(", ")}; nothing was run.\n${USAGE}`);
    return 2;
  }
  if (flags.missingValue.length) {
    console.error(`${flags.missingValue.join(", ")} needs a value; nothing was run.\n${USAGE}`);
    return 2;
  }
  const command = flags.positionals[0];
  // A second log used to be dropped while the first was diagnosed, so `net-triage r1.log r2.log` looked like it
  // covered both; and `eval acl-block` ran (and paid for) every fixture. Refused before any call.
  const extra = flags.positionals.slice(1);
  if (extra.length && command === "eval") {
    console.error(
      `eval takes no log (got ${extra.join(", ")}; pick fixtures with --only); nothing was run.`,
    );
    return 2;
  }
  if (extra.length) {
    console.error(
      `One log at a time: got ${flags.positionals.length} (${flags.positionals.join(", ")}); nothing was run.\n${USAGE}`,
    );
    return 2;
  }
  // `net-triage r1.log --min-accuracy 0.9` diagnosed the log (one paid call) and exited 0 as if it were gated;
  // --only, --list and --dir were dropped the same way. They belong to eval: refused before any call.
  if (command !== "eval" && flags.evalOnly.length) {
    console.error(
      `${flags.evalOnly.join(", ")} only work${flags.evalOnly.length === 1 ? "s" : ""} with eval; nothing was run.\n${USAGE}`,
    );
    return 2;
  }
  const unpriced = flags.list ? undefined : unpricedModel(flags.model);
  if (unpriced) {
    console.error(unpriced);
    return 2;
  }

  if (command === "eval") {
    // A bar that didn't parse would leave the eval ungated and exit 0 after spending the calls, so CI would pass on
    // any accuracy: refuse it before any API call.
    if (flags.badMinAccuracy !== undefined) {
      console.error(
        `--min-accuracy takes a fraction from 0 to 1 (0.9 for 90%), not "${flags.badMinAccuracy}".`,
      );
      return 2;
    }
    const fixtures = pickFixtures(loadFixtures(flags.dir), flags.only);
    // --list shows what an eval would run and each label, with no API call: names to pass to --only, for free.
    if (flags.list) {
      // --json: the same list for a script (`eval --list --json | jq -r '.[].name'`)
      if (flags.json) {
        console.log(JSON.stringify(fixtures.map((f) => ({ name: f.name, expected: f.expected }))));
        return 0;
      }
      for (const f of fixtures) console.log(`${f.name}  ${f.expected}`);
      console.log(`\n${fixtures.length} fixtures`);
      return 0;
    }
    const result = await runEval(fixtures, {
      model: flags.model,
      thinking: flags.thinking,
      client,
    });
    // --json: the whole result on stdout for CI or jq (`eval --json | jq .accuracy`); --min-accuracy still sets the exit
    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return evalExitCode(result.accuracy, flags.minAccuracy);
    }
    for (const c of result.cases) {
      const mark = c.correct ? "PASS" : "FAIL";
      const conf = (c.confidence * 100).toFixed(0);
      // a fixture with no diagnosis says why (a refusal, a cut-off answer), not only "none"
      const why = c.error ? `: ${c.error}` : "";
      console.log(`[${mark}] ${c.name}: ${c.predicted} (exp ${c.expected}, conf ${conf}%)${why}`);
    }
    console.log("\nBy category:");
    for (const category of Object.keys(result.byCategory).sort()) {
      const score = result.byCategory[category];
      console.log(`  ${category}: ${score.correct}/${score.total}`);
    }
    const pct = (result.accuracy * 100).toFixed(0);
    console.log(`\nAccuracy: ${result.correct}/${result.total} (${pct}%)`);
    const wrong = result.confidentlyWrong;
    console.log(
      `Confidently wrong (${(CONFIDENT * 100).toFixed(0)}%+): ${wrong.length}` +
        (wrong.length ? ` (${wrong.join(", ")})` : ""),
    );
    const invented = result.inventedEvidence;
    console.log(
      `Evidence not in the input: ${invented.length}` +
        (invented.length ? ` (${invented.join(", ")})` : ""),
    );
    console.log(`Total cost: $${result.totalCostUsd.toFixed(4)}`);
    return evalExitCode(result.accuracy, flags.minAccuracy);
  }

  const file = command;
  if (!file) {
    console.error(USAGE);
    return 2;
  }
  const model = flags.model ?? DEFAULT_MODEL;
  const input = readInput(file);
  const { diagnosis, usages } = await diagnose(input, {
    client,
    model,
    thinking: flags.thinking,
  });
  const invented = evidenceNotInInput(diagnosis.evidence, input);
  console.log(
    flags.json ? JSON.stringify(diagnosis, null, 2) : renderDiagnosis(diagnosis, invented),
  );
  if (invented.length > 0) {
    console.error(
      `warning: ${invented.length} of ${diagnosis.evidence.length} evidence lines aren't in the input; check this diagnosis yourself`,
    );
  }
  // With --json, stdout carries only the JSON so `net-triage log --json | jq` parses; the cost goes to stderr.
  (flags.json ? console.error : console.log)(`\nCost: $${callsCostUsd(usages, model).toFixed(4)}`);
  return 0;
}

// npm installs the command as a link to this file: compared unresolved, it ran nothing and exited 0.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 2;
    });
}
