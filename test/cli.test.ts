import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";
import {
  evalExitCode,
  main,
  parseFlags,
  pickFixtures,
  readInput,
  unpricedModel,
} from "../src/cli.ts";

test("parses the diagnose form with flags", () => {
  const f = parseFlags(["log.txt", "--model", "claude-opus-4-8", "--json"]);
  assert.deepEqual(f.positionals, ["log.txt"]);
  assert.equal(f.model, "claude-opus-4-8");
  assert.equal(f.json, true);
  assert.equal(f.thinking, true);
});

test("parses --no-thinking and the eval form", () => {
  const f = parseFlags(["eval", "--no-thinking", "--dir", "fx"]);
  assert.deepEqual(f.positionals, ["eval"]);
  assert.equal(f.thinking, false);
  assert.equal(f.dir, "fx");
});

test("a value flag with no following value keeps its default", () => {
  assert.equal(parseFlags(["eval", "--dir"]).dir, "fixtures");
  assert.equal(parseFlags(["log.txt", "--model"]).model, undefined);
});

test("a value flag also takes its value after =", () => {
  const f = parseFlags([
    "eval",
    "--model=claude-opus-4-8",
    "--only=ospf,bgp",
    "--dir=fx",
    "--min-accuracy=0.8",
  ]);
  assert.equal(f.model, "claude-opus-4-8");
  assert.deepEqual(f.only, ["ospf", "bgp"]);
  assert.equal(f.dir, "fx");
  assert.equal(f.minAccuracy, 0.8);
  assert.deepEqual(f.unknown, []);
  assert.deepEqual(f.evalOnly, ["--only", "--dir", "--min-accuracy"]);
});

test("an = with nothing after it is a missing value, never an empty one", () => {
  const f = parseFlags(["eval", "--model=", "--dir=", "--only=", "log.txt"]);
  assert.equal(f.model, undefined);
  assert.equal(f.dir, "fixtures");
  assert.deepEqual(f.missingValue, ["--model", "--dir", "--only"]);
  assert.deepEqual(f.positionals, ["eval", "log.txt"]);
  assert.equal(parseFlags(["eval", "--min-accuracy="]).badMinAccuracy, "");
});

test("a flag that takes no value is still unknown with =", () => {
  assert.deepEqual(parseFlags(["log.txt", "--json=yes"]).unknown, ["--json=yes"]);
});

test("'-' with nothing piped in is an error, never a wait on the terminal", () => {
  assert.throws(() => readInput("-", () => "never read", true), /nothing was piped/);
  assert.equal(
    readInput("-", () => "log", false),
    "log",
  );
});

test("'-' reads stdin (fd 0); anything else is a path", () => {
  const seen: Array<string | number> = [];
  const read = (f: string | number) => (seen.push(f), "log");
  readInput("-", read, false);
  readInput("show-log.txt", read);
  assert.deepEqual(seen, [0, "show-log.txt"]);
});

test("'-' is a positional, not a flag", () => {
  assert.deepEqual(parseFlags(["-", "--json"]).positionals, ["-"]);
});

test("--min-accuracy: parsed only as a fraction, and an eval below it exits 1", () => {
  assert.equal(parseFlags(["eval", "--min-accuracy", "0.9"]).minAccuracy, 0.9);
  assert.equal(parseFlags(["eval", "--min-accuracy", "90"]).minAccuracy, undefined);
  assert.equal(parseFlags(["eval"]).minAccuracy, undefined);
  assert.equal(parseFlags(["eval", "--min-accuracy", "90"]).badMinAccuracy, "90");
  assert.equal(parseFlags(["eval", "--min-accuracy", ""]).badMinAccuracy, "");
  assert.equal(parseFlags(["eval", "--min-accuracy"]).badMinAccuracy, "");
  assert.equal(parseFlags(["eval", "--min-accuracy", "0.9"]).badMinAccuracy, undefined);
  const err = console.error;
  console.error = () => {};
  try {
    assert.equal(evalExitCode(0.875, 0.9), 1);
  } finally {
    console.error = err;
  }
  assert.equal(evalExitCode(0.95, 0.9), 0);
  assert.equal(evalExitCode(0.5), 0);
});

test("a failed --min-accuracy gate never reads as the same percent on both sides", () => {
  const said: string[] = [];
  const err = console.error;
  console.error = (m: string) => said.push(m);
  try {
    // 15/16 against 0.94 used to say "Accuracy 94% is below --min-accuracy 94%."
    assert.equal(evalExitCode(15 / 16, 0.94), 1);
    assert.equal(evalExitCode(0.875, 0.9), 1);
  } finally {
    console.error = err;
  }
  assert.deepEqual(said, [
    "Accuracy 93.8% is below --min-accuracy 94.0%.",
    "Accuracy 88% is below --min-accuracy 90%.",
  ]);
});

test("--only runs just the named fixtures and refuses a name that isn't one", () => {
  const fx = [{ name: "a" }, { name: "b" }, { name: "c" }];
  assert.deepEqual(parseFlags(["eval", "--only", "a, c"]).only, ["a", "c"]);
  assert.deepEqual(
    pickFixtures(fx, ["c", "a"]).map((f) => f.name),
    ["a", "c"],
  );
  assert.equal(pickFixtures(fx).length, 3);
  assert.throws(() => pickFixtures(fx, ["a", "typo"]), /no fixture named typo/);
});

test("--json keeps stdout pure JSON: the cost line goes to stderr", async (t) => {
  const diagnosis = {
    issue_category: "mtu_mismatch",
    severity: "high",
    root_cause: "large packets dropped across the link",
    evidence: ["mtu 1500", "mtu 9000"],
    suggested_fix: "match the MTU on both interfaces",
    confidence: 0.8,
  };
  const client = {
    messages: {
      parse: async () => ({
        parsed_output: diagnosis,
        usage: { input_tokens: 10, output_tokens: 5 },
        stop_reason: "end_turn",
      }),
    },
  } as unknown as Anthropic;
  const out: string[] = [];
  const err: string[] = [];
  t.mock.method(console, "log", (s: string) => out.push(s));
  t.mock.method(console, "error", (s: string) => err.push(s));
  const code = await main(["fixtures/mtu-mismatch/input.txt", "--json", "--no-thinking"], client);
  t.mock.restoreAll();
  assert.equal(code, 0);
  assert.deepEqual(JSON.parse(out.join("\n")), diagnosis);
  assert.match(err.join("\n"), /Cost: \$/);
});

test("eval --list prints each fixture and its label without calling the API", async (t) => {
  const out: string[] = [];
  t.mock.method(console, "log", (s: string) => out.push(s));
  const code = await main(["eval", "--list", "--only", "mtu-mismatch,acl-block"]);
  t.mock.restoreAll();
  assert.equal(code, 0);
  assert.deepEqual(out, [
    "acl-block  acl_blocking_traffic",
    "mtu-mismatch  mtu_mismatch",
    "\n2 fixtures",
  ]);
  assert.equal(parseFlags(["eval"]).list, false);
});

test("eval --json prints the whole result as JSON and keeps --min-accuracy's exit", async (t) => {
  const diagnosis = {
    issue_category: "mtu_mismatch",
    severity: "high",
    root_cause: "large packets dropped across the link",
    evidence: ["mtu 1500", "mtu 9000"],
    suggested_fix: "match the MTU on both interfaces",
    confidence: 0.9,
  };
  const client = {
    messages: {
      parse: async () => ({
        parsed_output: diagnosis,
        usage: { input_tokens: 10, output_tokens: 5 },
        stop_reason: "end_turn",
      }),
    },
  } as unknown as Anthropic;
  const out: string[] = [];
  t.mock.method(console, "log", (s: string) => out.push(s));
  t.mock.method(console, "error", () => {});
  const ok = await main(["eval", "--json", "--only", "mtu-mismatch", "--no-thinking"], client);
  const low = await main(
    ["eval", "--json", "--only", "acl-block", "--no-thinking", "--min-accuracy", "0.9"],
    client,
  );
  t.mock.restoreAll();
  const [first, second] = out.map((s) => JSON.parse(s));
  assert.equal(ok, 0);
  assert.equal(first.accuracy, 1);
  assert.equal(first.cases[0].name, "mtu-mismatch");
  assert.equal(low, 1);
  assert.equal(second.accuracy, 0);
  assert.deepEqual(second.confidentlyWrong, ["acl-block"]);
});

test("eval refuses a --min-accuracy that isn't a fraction, before any API call", async () => {
  const client = {
    messages: {
      create: () => {
        throw new Error("no API call expected");
      },
    },
  } as unknown as Anthropic;
  const seen: string[] = [];
  const err = console.error;
  console.error = (s: string) => seen.push(s);
  try {
    assert.equal(await main(["eval", "--only", "acl-block", "--min-accuracy", "90"], client), 2);
  } finally {
    console.error = err;
  }
  assert.match(seen.join("\n"), /fraction from 0 to 1 \(0\.9 for 90%\), not "90"/);
});

test("a model with no price is refused before any API call, for eval and a diagnosis", async () => {
  const client = {
    messages: {
      create: () => {
        throw new Error("no API call expected");
      },
    },
  } as unknown as Anthropic;
  const seen: string[] = [];
  const err = console.error;
  console.error = (s: string) => seen.push(s);
  try {
    assert.equal(
      await main(["eval", "--only", "acl-block", "--model", "claude-nope-1"], client),
      2,
    );
    assert.equal(
      await main(["fixtures/acl-block/input.txt", "--model", "claude-nope-1"], client),
      2,
    );
  } finally {
    console.error = err;
  }
  assert.match(seen[0], /^No price for model claude-nope-1, so its cost can't be shown\. Priced: /);
  assert.equal(unpricedModel(undefined), undefined);
  assert.equal(unpricedModel("claude-sonnet-4-6"), undefined);
});

test("eval --list --json prints each fixture and its label as JSON, with no API call", async () => {
  const client = {
    messages: {
      create: () => {
        throw new Error("no API call expected");
      },
    },
  } as unknown as Anthropic;
  const out: string[] = [];
  const log = console.log;
  console.log = (s: string) => out.push(s);
  try {
    assert.equal(
      await main(["eval", "--list", "--json", "--only", "acl-block,mtu-mismatch"], client),
      0,
    );
  } finally {
    console.log = log;
  }
  assert.equal(out.length, 1);
  assert.deepEqual(JSON.parse(out[0]), [
    { name: "acl-block", expected: "acl_blocking_traffic" },
    { name: "mtu-mismatch", expected: "mtu_mismatch" },
  ]);
});

test("a flag with no value is refused before any API call, never run with its default", async () => {
  assert.deepEqual(parseFlags(["eval", "--only"]).missingValue, ["--only"]);
  assert.deepEqual(parseFlags(["eval", "--only", "--json"]).missingValue, ["--only"]);
  assert.deepEqual(parseFlags(["eval", "--only", ","]).missingValue, ["--only"]);
  assert.deepEqual(parseFlags(["log.txt", "--model"]).missingValue, ["--model"]);
  assert.deepEqual(parseFlags(["eval", "--dir", "--list"]).missingValue, ["--dir"]);
  assert.deepEqual(parseFlags(["eval", "--only", "acl-block", "--json"]).missingValue, []);
  assert.deepEqual(parseFlags(["eval", "--only", "acl-block", "--json"]).only, ["acl-block"]);
  assert.equal(parseFlags(["eval", "--only", "--json"]).json, true);
  const client = {
    messages: {
      create: () => {
        throw new Error("no API call expected");
      },
    },
  } as unknown as Anthropic;
  const seen: string[] = [];
  const err = console.error;
  console.error = (s: string) => seen.push(s);
  try {
    assert.equal(await main(["eval", "--only"], client), 2);
    assert.equal(await main(["fixtures/acl-block/input.txt", "--model"], client), 2);
  } finally {
    console.error = err;
  }
  assert.match(seen[0], /^--only needs a value; nothing was run\.\nusage: net-triage/);
  assert.match(seen[1], /^--model needs a value; nothing was run\./);
});

test("an unknown flag is refused before any API call, never run as if it weren't there", async () => {
  assert.deepEqual(parseFlags(["log.txt", "--jsn", "-x"]).unknown, ["--jsn", "-x"]);
  assert.deepEqual(parseFlags(["-", "--json"]).unknown, []);
  const client = {
    messages: {
      create: () => {
        throw new Error("no API call expected");
      },
    },
  } as unknown as Anthropic;
  const seen: string[] = [];
  const err = console.error;
  console.error = (s: string) => seen.push(s);
  try {
    assert.equal(await main(["fixtures/acl-block/input.txt", "--jsn"], client), 2);
    assert.equal(await main(["eval", "--only", "acl-block", "--no-thnking"], client), 2);
  } finally {
    console.error = err;
  }
  assert.match(seen[0], /^Unknown flag --jsn; nothing was run\.\nusage: net-triage/);
  assert.match(seen[1], /^Unknown flag --no-thnking; nothing was run\./);
});

test("a second log is refused before any API call, never dropped while the first is diagnosed", async () => {
  const client = {
    messages: {
      create: () => {
        throw new Error("no API call expected");
      },
    },
  } as unknown as Anthropic;
  const seen: string[] = [];
  const err = console.error;
  console.error = (s: string) => seen.push(s);
  try {
    const log = "fixtures/acl-block/input.txt";
    assert.equal(await main([log, "fixtures/bgp-neighbor-holdtime/input.txt"], client), 2);
    assert.equal(await main(["eval", "acl-block"], client), 2);
  } finally {
    console.error = err;
  }
  assert.match(
    seen[0],
    /^One log at a time: got 2 \(fixtures\/acl-block\/input\.txt, fixtures\/bgp-neighbor-holdtime\/input\.txt\); nothing was run\.\nusage: net-triage/,
  );
  assert.match(
    seen[1],
    /^eval takes no log \(got acl-block; pick fixtures with --only\); nothing was run\./,
  );
});

test("eval-only flags on a log are refused before any API call, never dropped while it is diagnosed", async () => {
  assert.deepEqual(parseFlags(["log.txt", "--list", "--only", "a", "--list"]).evalOnly, [
    "--list",
    "--only",
  ]);
  assert.deepEqual(parseFlags(["eval", "--dir", "fx", "--min-accuracy", "0.9"]).evalOnly, [
    "--dir",
    "--min-accuracy",
  ]);
  const client = {
    messages: {
      create: () => {
        throw new Error("no API call expected");
      },
    },
  } as unknown as Anthropic;
  const seen: string[] = [];
  const err = console.error;
  console.error = (s: string) => seen.push(s);
  try {
    const log = "fixtures/acl-block/input.txt";
    assert.equal(await main([log, "--min-accuracy", "0.9"], client), 2);
    assert.equal(await main([log, "--only", "acl-block", "--dir", "fixtures"], client), 2);
    assert.equal(await main(["--list"], client), 2);
  } finally {
    console.error = err;
  }
  assert.match(
    seen[0],
    /^--min-accuracy only works with eval; nothing was run\.\nusage: net-triage/,
  );
  assert.match(seen[1], /^--only, --dir only work with eval; nothing was run\./);
  assert.match(seen[2], /^--list only works with eval; nothing was run\./);
});

test("a quoted line the log doesn't have is marked, and warned about on stderr with --json too", async (t) => {
  const client = {
    messages: {
      parse: async () => ({
        parsed_output: {
          issue_category: "acl_blocking_traffic",
          severity: "high",
          root_cause: "r",
          evidence: ["this line is in no log"],
          suggested_fix: "f",
          confidence: 0.9,
        },
        usage: { input_tokens: 10, output_tokens: 10 },
        stop_reason: "end_turn",
      }),
    },
  } as unknown as Anthropic;
  const out = t.mock.method(console, "log", () => {});
  const err = t.mock.method(console, "error", () => {});
  const said = (m: typeof out) => m.mock.calls.map((c) => c.arguments.join(" ")).join("\n");

  assert.equal(await main(["fixtures/acl-block/input.txt"], client), 0);
  assert.match(said(out), /this line is in no log {2}\[not in the input\]/);
  assert.match(said(err), /1 of 1 evidence lines aren't in the input/);

  out.mock.resetCalls();
  err.mock.resetCalls();
  assert.equal(await main(["fixtures/acl-block/input.txt", "--json"], client), 0);
  assert.doesNotThrow(() => JSON.parse(said(out)));
  assert.match(said(err), /aren't in the input/);
});

test("eval prints why a fixture got no diagnosis, not just 'none'", async (t) => {
  const client = {
    messages: {
      parse: async () => ({
        parsed_output: null,
        usage: { input_tokens: 10, output_tokens: 0 },
        stop_reason: "refusal",
      }),
    },
  } as unknown as Anthropic;
  const out: string[] = [];
  t.mock.method(console, "log", (s: string) => out.push(s));
  t.mock.method(console, "error", () => {});
  const code = await main(["eval", "--only", "mtu-mismatch", "--no-thinking"], client);
  t.mock.restoreAll();
  assert.equal(code, 0);
  assert.ok(
    out.includes(
      "[FAIL] mtu-mismatch: none (exp mtu_mismatch, conf 0%): model did not return a valid diagnosis (stop_reason=refusal)",
    ),
    out.join("\n"),
  );
});

test("eval prints which answers quote a line that isn't in their fixture", async (t) => {
  const client = {
    messages: {
      parse: async () => ({
        parsed_output: {
          issue_category: "mtu_mismatch",
          severity: "high",
          root_cause: "MTU 9000 on one side, 1500 on the other",
          evidence: ["MTU 9000 bytes", "%IP-4-FRAG: fragmentation needed on Gi0/1"],
          suggested_fix: "match the MTU on both interfaces",
          confidence: 0.9,
        },
        usage: { input_tokens: 10, output_tokens: 5 },
        stop_reason: "end_turn",
      }),
    },
  } as unknown as Anthropic;
  const out: string[] = [];
  t.mock.method(console, "log", (s: string) => out.push(s));
  t.mock.method(console, "error", () => {});
  const code = await main(["eval", "--only", "mtu-mismatch", "--no-thinking"], client);
  t.mock.restoreAll();
  assert.equal(code, 0);
  assert.ok(out.includes("[PASS] mtu-mismatch: mtu_mismatch (exp mtu_mismatch, conf 90%)"));
  assert.ok(out.includes("Evidence not in the input: 1 (mtu-mismatch)"), out.join("\n"));
});

test("runs when it's started through a link, as npm installs a command", () => {
  const dir = mkdtempSync(join(tmpdir(), "net-triage-"));
  try {
    const link = join(dir, "net-triage");
    symlinkSync(fileURLToPath(new URL("../src/cli.ts", import.meta.url)), link);
    const run = spawnSync(process.execPath, [link], { encoding: "utf8" });
    assert.match(run.stderr, /usage: net-triage/);
    assert.equal(run.status, 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
