import { test } from "node:test";
import assert from "node:assert/strict";
import Anthropic from "@anthropic-ai/sdk";
import { diagnose, DiagnoseError, DEFAULT_MODEL, MAX_INPUT_CHARS } from "../src/diagnose.ts";
import type { Diagnosis } from "../src/schema.ts";

const sample: Diagnosis = {
  issue_category: "mtu_mismatch",
  severity: "high",
  root_cause: "large packets dropped across the link",
  evidence: ["line 8: mtu 1500", "line 12: mtu 9000"],
  suggested_fix: "match the MTU on both interfaces",
  confidence: 0.8,
};

function fakeClient(parse: (params: unknown) => Promise<unknown>): Anthropic {
  return { messages: { parse } } as unknown as Anthropic;
}

test("returns the parsed diagnosis and usage, called with the right model/system", async () => {
  let seenModel: unknown;
  let seenSystem: unknown;
  const client = fakeClient(async (params) => {
    const p = params as { model: string; system: string };
    seenModel = p.model;
    seenSystem = p.system;
    return {
      parsed_output: sample,
      usage: { input_tokens: 10, output_tokens: 5 },
      stop_reason: "end_turn",
    };
  });

  const { diagnosis, usages } = await diagnose("R1 down to R2", { client, thinking: false });
  assert.deepEqual(diagnosis, sample);
  assert.deepEqual(usages, [{ input_tokens: 10, output_tokens: 5 }]);
  assert.equal(seenModel, DEFAULT_MODEL);
  assert.ok(typeof seenSystem === "string" && (seenSystem as string).length > 0);
});

test("retries once then throws DiagnoseError on null parsed_output", async () => {
  let calls = 0;
  const client = fakeClient(async () => {
    calls++;
    return {
      parsed_output: null,
      usage: { input_tokens: 1, output_tokens: 0 },
      stop_reason: "end_turn",
    };
  });

  await assert.rejects(
    () => diagnose("garbage input", { client, thinking: false }),
    (err: unknown) =>
      err instanceof DiagnoseError && err.stopReason === "end_turn" && err.usages.length === 2,
  );
  assert.equal(calls, 2);
});

test("a refusal isn't retried: the same request is refused again, and each call is billed", async () => {
  let calls = 0;
  const client = fakeClient(async () => {
    calls++;
    return {
      parsed_output: null,
      usage: { input_tokens: 40, output_tokens: 3 },
      stop_reason: "refusal",
    };
  });

  await assert.rejects(
    () => diagnose("garbage input", { client, thinking: false }),
    (err: unknown) =>
      err instanceof DiagnoseError && err.stopReason === "refusal" && err.usages.length === 1,
  );
  assert.equal(calls, 1);
});

test("a retry after an answer cut off at max_tokens gets more room", async () => {
  const seen: number[] = [];
  const client = fakeClient(async (params) => {
    const max = (params as { max_tokens: number }).max_tokens;
    seen.push(max);
    return max > 2048
      ? {
          parsed_output: sample,
          usage: { input_tokens: 10, output_tokens: 2500 },
          stop_reason: "end_turn",
        }
      : {
          parsed_output: null,
          usage: { input_tokens: 10, output_tokens: 2048 },
          stop_reason: "max_tokens",
        };
  });

  const { diagnosis, usages } = await diagnose("R1 down to R2", { client });
  assert.deepEqual(diagnosis, sample);
  assert.deepEqual(seen, [2048, 8192]);
  assert.equal(usages.length, 2);
});

test("a retry after any other answer with no diagnosis is the same request", async () => {
  const seen: number[] = [];
  const client = fakeClient(async (params) => {
    seen.push((params as { max_tokens: number }).max_tokens);
    return {
      parsed_output: null,
      usage: { input_tokens: 1, output_tokens: 0 },
      stop_reason: "end_turn",
    };
  });

  await assert.rejects(() => diagnose("R1 down to R2", { client }), DiagnoseError);
  assert.deepEqual(seen, [2048, 2048]);
});

test("an empty input is refused before any call", async () => {
  let called = false;
  const client = fakeClient(async () => {
    called = true;
    return {};
  });
  await assert.rejects(() => diagnose("   \n  ", { client }), DiagnoseError);
  assert.equal(called, false);
});

test("an input too big for one request is refused before any call, with how big it is", async () => {
  let called = false;
  const client = fakeClient(async () => {
    called = true;
    return {};
  });
  const big = "x".repeat(MAX_INPUT_CHARS + 1);
  await assert.rejects(
    () => diagnose(big, { client }),
    (e: unknown) => e instanceof DiagnoseError && /too big/.test((e as Error).message),
  );
  assert.equal(called, false);
});

// The fakes above hand back parsed_output themselves; these go through the SDK's own parsing, with only the network faked.
function sdkClient(answers: { text: string; stop_reason: string }[], seen: number[]): Anthropic {
  return new Anthropic({
    apiKey: "test",
    maxRetries: 0,
    fetch: async (_url, init) => {
      seen.push((JSON.parse(String(init?.body)) as { max_tokens: number }).max_tokens);
      const { text, stop_reason } = answers[seen.length - 1];
      const body = {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: DEFAULT_MODEL,
        content: [{ type: "text", text }],
        stop_reason,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 5 },
      };
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });
    },
  });
}

test("an answer cut off mid-JSON is asked for again with more room", async () => {
  const seen: number[] = [];
  const whole = JSON.stringify(sample);
  const client = sdkClient(
    [
      { text: whole.slice(0, 60), stop_reason: "max_tokens" },
      { text: whole, stop_reason: "end_turn" },
    ],
    seen,
  );
  const { diagnosis, usages } = await diagnose("R1 down to R2", { client });
  assert.deepEqual(diagnosis, sample);
  assert.deepEqual(seen, [2048, 8192]);
  assert.equal(usages.length, 2);
});

test("a refusal in words is a DiagnoseError with its one call's cost, not a parse error", async () => {
  const seen: number[] = [];
  const client = sdkClient([{ text: "I can't help with that.", stop_reason: "refusal" }], seen);
  await assert.rejects(
    () => diagnose("R1 down to R2", { client }),
    (err: unknown) =>
      err instanceof DiagnoseError && err.stopReason === "refusal" && err.usages.length === 1,
  );
  assert.equal(seen.length, 1);
});

test("asks for adaptive thinking only of a model that has it", async () => {
  const seen: Record<string, unknown> = {};
  const client = fakeClient(async (params) => {
    const p = params as { model: string; thinking?: unknown };
    seen[p.model] = p.thinking;
    return {
      parsed_output: sample,
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: "end_turn",
    };
  });
  for (const model of [
    "claude-haiku-4-5",
    "claude-haiku-4-5-20251001",
    "claude-haiku-5-5",
    DEFAULT_MODEL,
  ]) {
    await diagnose("R1 down to R2", { client, model });
  }
  assert.deepEqual(seen, {
    "claude-haiku-4-5": undefined,
    "claude-haiku-4-5-20251001": undefined,
    "claude-haiku-5-5": { type: "adaptive" },
    [DEFAULT_MODEL]: { type: "adaptive" },
  });
});

test("--no-thinking turns thinking off on a model that thinks by default", async () => {
  const seen: Record<string, unknown> = {};
  const client = fakeClient(async (params) => {
    const p = params as { model: string; thinking?: unknown };
    seen[p.model] = p.thinking;
    return {
      parsed_output: sample,
      usage: { input_tokens: 1, output_tokens: 1 },
      stop_reason: "end_turn",
    };
  });
  const models = [
    "claude-haiku-5-5",
    "claude-opus-5",
    "claude-sonnet-5",
    "claude-opus-5-5",
    "claude-haiku-4-5",
  ];
  for (const model of [...models, DEFAULT_MODEL]) {
    await diagnose("R1 down to R2", { client, model, thinking: false });
  }
  assert.deepEqual(seen, {
    "claude-haiku-5-5": { type: "disabled" },
    "claude-opus-5": { type: "disabled" },
    "claude-sonnet-5": { type: "disabled" },
    // refuses "disabled" with a 400
    "claude-opus-5-5": undefined,
    "claude-haiku-4-5": undefined,
    [DEFAULT_MODEL]: undefined,
  });
});
