import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { loadFixtures, runEval, type Fixture } from "../src/eval.ts";
import { MAX_INPUT_CHARS } from "../src/diagnose.ts";
import { ISSUE_CATEGORIES, type Diagnosis } from "../src/schema.ts";

const sample: Diagnosis = {
  issue_category: "mtu_mismatch",
  severity: "high",
  root_cause: "x",
  evidence: ["y"],
  suggested_fix: "z",
  confidence: 0.8,
};

function fakeClient(parse: (params: unknown) => Promise<unknown>): Anthropic {
  return { messages: { parse } } as unknown as Anthropic;
}

test("loadFixtures loads valid fixtures covering every category", () => {
  const fixtures = loadFixtures("fixtures");
  assert.ok(fixtures.length >= ISSUE_CATEGORIES.length);
  for (const fx of fixtures) {
    assert.ok((ISSUE_CATEGORIES as readonly string[]).includes(fx.expected));
    assert.ok(fx.input.length > 0);
  }
  const covered = new Set(fixtures.map((fx) => fx.expected));
  for (const category of ISSUE_CATEGORIES) {
    assert.ok(covered.has(category), `no fixture for category: ${category}`);
  }
});

test("loadFixtures rejects a fixture with an invalid category", () => {
  const dir = mkdtempSync(join(tmpdir(), "nt-fx-"));
  const bad = join(dir, "bad");
  mkdirSync(bad);
  writeFileSync(join(bad, "input.txt"), "stuff");
  writeFileSync(join(bad, "expected.json"), JSON.stringify({ issue_category: "not_a_category" }));
  assert.throws(() => loadFixtures(dir));
});

test("runEval scores accuracy and sums cost", async () => {
  const client = fakeClient(async () => ({
    parsed_output: sample,
    usage: { input_tokens: 1000, output_tokens: 1000 },
    stop_reason: "end_turn",
  }));
  const fixtures: Fixture[] = [
    { name: "a", input: "...", expected: "mtu_mismatch" },
    { name: "b", input: "...", expected: "acl_blocking_traffic" },
  ];
  const result = await runEval(fixtures, { client, thinking: false, model: "claude-sonnet-4-6" });
  assert.equal(result.correct, 1);
  assert.equal(result.total, 2);
  assert.equal(result.accuracy, 0.5);
  // each call: 1000*3/1e6 + 1000*15/1e6 = 0.018; two calls = 0.036
  assert.ok(Math.abs(result.totalCostUsd - 0.036) < 1e-9);
  assert.deepEqual(result.byCategory, {
    mtu_mismatch: { correct: 1, total: 1 },
    acl_blocking_traffic: { correct: 0, total: 1 },
  });
});

test("runEval names the wrong answers given with high confidence", async () => {
  const confidence: Record<string, number> = { "...a": 0.95, "...b": 0.5, "...c": 0.8 };
  const client = fakeClient(async (params) => {
    const input = JSON.stringify(params);
    const key = Object.keys(confidence).find((k) => input.includes(k)) as string;
    return {
      parsed_output: { ...sample, confidence: confidence[key] },
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: "end_turn",
    };
  });
  const fixtures: Fixture[] = [
    { name: "sure-and-wrong", input: "...a", expected: "acl_blocking_traffic" },
    { name: "unsure-and-wrong", input: "...b", expected: "acl_blocking_traffic" },
    { name: "at-the-line-and-wrong", input: "...c", expected: "stp_loop" },
    { name: "sure-and-right", input: "...a", expected: "mtu_mismatch" },
  ];
  const result = await runEval(fixtures, { client, thinking: false, model: "claude-sonnet-4-6" });
  assert.deepEqual(result.confidentlyWrong, ["sure-and-wrong", "at-the-line-and-wrong"]);
});

test("loadFixtures names the fixture whose expected.json isn't valid JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "nt-fix-"));
  mkdirSync(join(dir, "broken-one"));
  writeFileSync(join(dir, "broken-one", "input.txt"), "log");
  writeFileSync(join(dir, "broken-one", "expected.json"), '{"issue_category": "mtu_mismatch",}');
  assert.throws(
    () => loadFixtures(dir),
    /^Error: fixture "broken-one": expected\.json isn't valid JSON \(/,
  );
});

test("loadFixtures refuses a directory with no fixtures in it", () => {
  // --dir pointed at one fixture (or an empty directory) used to run 0/0 and exit 0
  const dir = mkdtempSync(join(tmpdir(), "nt-none-"));
  writeFileSync(join(dir, "input.txt"), "log");
  writeFileSync(join(dir, "expected.json"), '{"issue_category": "mtu_mismatch"}');
  assert.throws(() => loadFixtures(dir), /^Error: no fixtures in .*nt-none-/);
});

test("loadFixtures refuses an empty or oversized input.txt before any fixture is run", () => {
  // diagnose() refused them only when the eval got there, after paying for every fixture sorted before them
  const fixture = (input: string): string => {
    const dir = mkdtempSync(join(tmpdir(), "nt-input-"));
    for (const [name, text] of [
      ["a-fine-one", "log"],
      ["z-bad-one", input],
    ]) {
      mkdirSync(join(dir, name));
      writeFileSync(join(dir, name, "input.txt"), text);
      writeFileSync(join(dir, name, "expected.json"), '{"issue_category": "mtu_mismatch"}');
    }
    return dir;
  };
  assert.throws(
    () => loadFixtures(fixture("")),
    /^Error: fixture "z-bad-one": input\.txt is empty$/,
  );
  assert.throws(() => loadFixtures(fixture(" \n\t\n")), /input\.txt is empty/);
  assert.throws(
    () => loadFixtures(fixture("x".repeat(MAX_INPUT_CHARS + 1))),
    /^Error: fixture "z-bad-one": input\.txt is too big for one request \(600,001 characters/,
  );
  assert.equal(loadFixtures(fixture("x".repeat(MAX_INPUT_CHARS))).length, 2);
});

test("runEval bills the call that came back without a diagnosis and was retried", async () => {
  let calls = 0;
  const client = fakeClient(async () =>
    ++calls === 1
      ? {
          parsed_output: null,
          usage: { input_tokens: 1000, output_tokens: 2048 },
          stop_reason: "max_tokens",
        }
      : {
          parsed_output: sample,
          usage: { input_tokens: 1000, output_tokens: 1000 },
          stop_reason: "end_turn",
        },
  );
  const fixtures: Fixture[] = [{ name: "a", input: "...", expected: "mtu_mismatch" }];
  const result = await runEval(fixtures, { client, thinking: false, model: "claude-sonnet-4-6" });
  assert.equal(calls, 2);
  // retried: 1000*3/1e6 + 2048*15/1e6 = 0.03372; answered: 0.018
  assert.ok(Math.abs(result.totalCostUsd - 0.05172) < 1e-9);
  assert.ok(Math.abs(result.cases[0].costUsd - 0.05172) < 1e-9);
});

test("a fixture the model gives no diagnosis for is scored wrong and billed, and the eval goes on", async () => {
  const client = fakeClient(async (params) =>
    JSON.stringify(params).includes("...refused")
      ? {
          parsed_output: null,
          usage: { input_tokens: 1000, output_tokens: 0 },
          stop_reason: "refusal",
        }
      : {
          parsed_output: sample,
          usage: { input_tokens: 1000, output_tokens: 1000 },
          stop_reason: "end_turn",
        },
  );
  const fixtures: Fixture[] = [
    { name: "a", input: "...ok", expected: "mtu_mismatch" },
    { name: "b", input: "...refused", expected: "mtu_mismatch" },
    { name: "c", input: "...ok", expected: "mtu_mismatch" },
  ];
  const result = await runEval(fixtures, { client, thinking: false, model: "claude-sonnet-4-6" });
  assert.deepEqual(
    result.cases.map((c) => [c.name, c.predicted, c.correct]),
    [
      ["a", "mtu_mismatch", true],
      ["b", "none", false],
      ["c", "mtu_mismatch", true],
    ],
  );
  assert.equal(
    result.cases[1].error,
    "model did not return a valid diagnosis (stop_reason=refusal)",
  );
  assert.equal(result.accuracy, 2 / 3);
  // a and c: 0.018 each; b: one call (a refusal isn't retried) of 1000 input tokens at $3/M = 0.003
  assert.ok(Math.abs(result.cases[1].costUsd - 0.003) < 1e-9);
  assert.ok(Math.abs(result.totalCostUsd - 0.039) < 1e-9);
});

test("runEval names the answers whose evidence isn't in the fixture, right or wrong", async () => {
  const evidence: Record<string, string[]> = {
    "%LINK-3-UPDOWN: Gi0/1 down": ["%LINK-3-UPDOWN: Gi0/1 down"],
    "%OSPF-5-ADJCHG: Nbr 10.0.0.2 Down": ["%OSPF-5-ADJCHG: Nbr 10.0.0.9 Down"],
    "%SYS-5-CONFIG_I: Configured": ['"%SYS-5-CONFIG_I: Configured"', "%MTU-3-MISMATCH on Gi0/2"],
  };
  const client = fakeClient(async (params) => {
    const input = JSON.stringify(params);
    const key = Object.keys(evidence).find((k) => input.includes(k)) as string;
    return {
      parsed_output: { ...sample, evidence: evidence[key] },
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: "end_turn",
    };
  });
  const fixtures: Fixture[] = [
    { name: "quoted", input: "%LINK-3-UPDOWN: Gi0/1 down", expected: "mtu_mismatch" },
    { name: "wrong-address", input: "%OSPF-5-ADJCHG: Nbr 10.0.0.2 Down", expected: "mtu_mismatch" },
    { name: "one-made-up", input: "%SYS-5-CONFIG_I: Configured", expected: "stp_loop" },
  ];
  const result = await runEval(fixtures, { client, thinking: false, model: "claude-sonnet-4-6" });
  // a right category with a made-up line still passes on accuracy; it is named here so it isn't taken as grounded
  assert.equal(result.correct, 2);
  assert.deepEqual(result.inventedEvidence, ["wrong-address", "one-made-up"]);
  assert.deepEqual(
    result.cases.map((c) => c.notInInput),
    [[], ["%OSPF-5-ADJCHG: Nbr 10.0.0.9 Down"], ["%MTU-3-MISMATCH on Gi0/2"]],
  );
});
