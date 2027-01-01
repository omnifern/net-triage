import { test } from "node:test";
import assert from "node:assert/strict";
import { evidenceNotInInput } from "../src/evidence.ts";

const log = `R1# show ip ospf interface Gi0/1
  Timer intervals configured,  Hello 10, Dead 40, Wait 40
%OSPF-5-ADJCHG: Process 1, Nbr 10.0.0.2 from EXSTART to DOWN, Neighbor Down: Dead timer expired`;

test("a quote copied from the log is found, whatever its spacing", () => {
  assert.deepEqual(evidenceNotInInput(["Timer intervals configured, Hello 10, Dead 40"], log), []);
});

test("a quote shortened with ... is found when its pieces are there in order", () => {
  const quote = "%OSPF-5-ADJCHG: ... Neighbor Down: Dead timer expired";
  assert.deepEqual(evidenceNotInInput([quote], log), []);
  const swapped = "Dead timer expired ... %OSPF-5-ADJCHG";
  assert.deepEqual(evidenceNotInInput([swapped], log), [swapped]);
});

test("a line the log doesn't have is named, and so is an empty quote", () => {
  const invented = "Timer intervals configured, Hello 30, Dead 120";
  assert.deepEqual(evidenceNotInInput([invented, "...", "Dead timer expired"], log), [
    invented,
    "...",
  ]);
});

test("quote marks or backticks around a quote aren't part of it", () => {
  const wrapped = [
    '"Neighbor Down: Dead timer expired"',
    "`Hello 10, Dead 40`",
    "“%OSPF-5-ADJCHG: Process 1”",
    "'Dead timer expired'",
  ];
  assert.deepEqual(evidenceNotInInput(wrapped, log), []);
  assert.deepEqual(evidenceNotInInput(['"Hello 30, Dead 120"'], log), ['"Hello 30, Dead 120"']);
  assert.deepEqual(evidenceNotInInput(['""'], log), ['""']);
});

test("a log's own quote marks still match when the quote copies them", () => {
  const quoted = `interface Gi0/2\n description "uplink to core"`;
  assert.deepEqual(evidenceNotInInput(['description "uplink to core"'], quoted), []);
});

test("a line of nothing but dots, a failed ping, is found when the log has that line", () => {
  const ping = `Packet sent with the DF bit set\n.....\nSuccess rate is 0 percent (0/5)`;
  assert.deepEqual(evidenceNotInInput([".....", "`.....`"], ping), []);
  assert.deepEqual(evidenceNotInInput(["..."], ping), ["..."]);
  assert.deepEqual(evidenceNotInInput(["....."], log), ["....."]);
});
