import { test } from "node:test";
import assert from "node:assert/strict";
import { costUsd } from "../src/cost.ts";

test("computes sonnet cost from usage", () => {
  const c = costUsd({ input_tokens: 1000, output_tokens: 500 }, "claude-sonnet-4-6");
  // 1000*3/1e6 + 500*15/1e6 = 0.003 + 0.0075
  assert.ok(Math.abs(c - 0.0105) < 1e-12);
});

test("computes haiku cost from usage", () => {
  const c = costUsd({ input_tokens: 2000, output_tokens: 1000 }, "claude-haiku-4-5");
  // 2000*1/1e6 + 1000*5/1e6 = 0.002 + 0.005
  assert.ok(Math.abs(c - 0.007) < 1e-12);
});

test("throws on an unknown model", () => {
  assert.throws(() => costUsd({ input_tokens: 1, output_tokens: 1 }, "gpt-4"));
});

test("prices cache reads and writes, not just plain input", () => {
  const c = costUsd(
    {
      input_tokens: 1000,
      output_tokens: 500,
      cache_creation_input_tokens: 4000,
      cache_read_input_tokens: 20000,
    },
    "claude-sonnet-4-6",
  );
  // plain 1000*3 + writes 4000*3*1.25 + reads 20000*3*0.1 + output 500*15, all /1e6
  assert.ok(Math.abs(c - (0.003 + 0.015 + 0.006 + 0.0075)) < 1e-12);
});

test("an hour-long cache write costs twice the input price", () => {
  const c = costUsd(
    {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 3000,
      cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 2000 },
    },
    "claude-haiku-4-5",
  );
  // 1000*1*1.25 + 2000*1*2, /1e6
  assert.ok(Math.abs(c - (0.00125 + 0.004)) < 1e-12);
});

test("null cache fields from the API count as zero", () => {
  const c = costUsd(
    {
      input_tokens: 1000,
      output_tokens: 0,
      cache_creation_input_tokens: null,
      cache_read_input_tokens: null,
    },
    "claude-sonnet-4-6",
  );
  assert.ok(Math.abs(c - 0.003) < 1e-12);
});

test("a 5.x model's cache hit is billed at its own lower rate", () => {
  const usage = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 20000 };
  // plain 1000*2 + reads 20000*2*0.05 + output 500*10, all /1e6
  assert.ok(Math.abs(costUsd(usage, "claude-sonnet-5-5") - (0.002 + 0.002 + 0.005)) < 1e-12);
  // plain 1000*8 + reads 20000*8*0.025 + output 500*40, all /1e6
  assert.ok(Math.abs(costUsd(usage, "claude-fable-5-2") - (0.008 + 0.004 + 0.02)) < 1e-12);
  // plain 1000*4 + reads 20000*4*0.05 + output 500*20, all /1e6
  assert.ok(Math.abs(costUsd(usage, "claude-opus-5-5") - (0.004 + 0.004 + 0.01)) < 1e-12);
});

test("Haiku 5.5 bills a prompt over 100,000 tokens at its long-prompt prices", () => {
  const short = costUsd({ input_tokens: 100_000, output_tokens: 1000 }, "claude-haiku-5-5");
  // 100000*0.1 + 1000*0.5, /1e6
  assert.ok(Math.abs(short - (0.01 + 0.0005)) < 1e-12);
  const long = costUsd(
    { input_tokens: 60_000, output_tokens: 1000, cache_read_input_tokens: 50_000 },
    "claude-haiku-5-5",
  );
  // the prompt is 110,000 tokens: 60000*0.5 + 50000*0.5*0.1 + 1000*2.5, /1e6
  assert.ok(Math.abs(long - (0.03 + 0.0025 + 0.0025)) < 1e-12);
});

test("the 5.6 models are priced, cache hits at a twentieth of the input price", () => {
  const usage = {
    input_tokens: 1_000_000,
    output_tokens: 1_000_000,
    cache_read_input_tokens: 1_000_000,
  };
  assert.equal(costUsd(usage, "claude-opus-5-6").toFixed(4), "24.2000");
  assert.equal(costUsd(usage, "claude-sonnet-5-6").toFixed(4), "12.1000");
});
