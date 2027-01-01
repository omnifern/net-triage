import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { DiagnosisSchema, type Diagnosis } from "./schema.ts";
import type { Usage } from "./cost.ts";

export const DEFAULT_MODEL = "claude-sonnet-4-6";

// About 150k tokens of plain log text: more than this won't fit one request with room for the answer.
export const MAX_INPUT_CHARS = 600_000;

export const DIAGNOSTIC_SYSTEM_PROMPT = [
  "You are a senior network engineer triaging an incident from a log, device-config",
  "snippet, or packet-capture summary. Diagnose the single most likely problem.",
  "",
  "Rules:",
  "- Choose exactly one issue_category from the allowed set.",
  "- Ground every claim in exact lines copied verbatim from the input (the evidence array).",
  "- Give a concrete, actionable suggested_fix.",
  "- Set confidence honestly: 0 means a guess, 1 means certain.",
].join("\n");

export class DiagnoseError extends Error {
  readonly stopReason: string | null;
  /** The calls made before giving up: each was billed. */
  readonly usages: Usage[];

  constructor(message: string, stopReason: string | null, usages: Usage[] = []) {
    super(message);
    this.name = "DiagnoseError";
    this.stopReason = stopReason;
    this.usages = usages;
  }
}

// The SDK throws from messages.parse() when the answer isn't whole JSON (cut off at max_tokens, or a refusal in
// words), so the retry below never saw its stop_reason, and an eval ended there. No diagnosis is null instead.
const DIAGNOSIS_FORMAT = zodOutputFormat(DiagnosisSchema);
const diagnosisFormat = {
  ...DIAGNOSIS_FORMAT,
  parse: (content: string): Diagnosis | null => {
    try {
      return DIAGNOSIS_FORMAT.parse(content);
    } catch {
      return null;
    }
  },
};

// Adaptive thinking came with the 4.6 models; asked for on Claude Haiku 4.5, the API answers 400.
const NO_ADAPTIVE_THINKING = /^claude-haiku-4-5\b/;
// These think unless they are told not to: leaving the setting out doesn't turn it off.
const THINKS_BY_DEFAULT = /^claude-(haiku-5-5|sonnet-5|opus-5)(-\d{8})?$/;

export interface DiagnoseOptions {
  client?: Anthropic;
  model?: string;
  thinking?: boolean;
}

export async function diagnose(
  input: string,
  options: DiagnoseOptions = {},
): Promise<{ diagnosis: Diagnosis; usages: Usage[] }> {
  if (!input.trim()) {
    throw new DiagnoseError("Nothing to triage: the input is empty.", null);
  }
  if (input.length > MAX_INPUT_CHARS) {
    throw new DiagnoseError(
      `The input is too big for one request (${input.length.toLocaleString("en-US")} characters, the limit is ` +
        `${MAX_INPUT_CHARS.toLocaleString("en-US")}). Trim it to the window around the fault and try again.`,
      null,
    );
  }
  const client = options.client ?? new Anthropic();
  const model = options.model ?? DEFAULT_MODEL;
  const thinking = (options.thinking ?? true) && !NO_ADAPTIVE_THINKING.test(model);

  const params = {
    model,
    max_tokens: 2048,
    ...(thinking
      ? { thinking: { type: "adaptive" as const } }
      : THINKS_BY_DEFAULT.test(model)
        ? { thinking: { type: "disabled" as const } }
        : {}),
    output_config: { format: diagnosisFormat },
    system: DIAGNOSTIC_SYSTEM_PROMPT,
    messages: [{ role: "user" as const, content: input }],
  };

  let lastStop: string | null = null;
  // One usage per call made: a call that came back without a diagnosis was billed all the same.
  const usages: Usage[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    // Cut off at max_tokens (adaptive thinking can spend most of it), the same request is cut off again:
    // the retry gets four times the room
    const maxTokens: number = lastStop === "max_tokens" ? params.max_tokens * 4 : params.max_tokens;
    const response = await client.messages.parse({ ...params, max_tokens: maxTokens });
    usages.push(response.usage);
    if (response.parsed_output) {
      return { diagnosis: response.parsed_output, usages };
    }
    lastStop = response.stop_reason;
    // The same request is refused again: a second call would only be billed
    if (lastStop === "refusal") break;
  }
  throw new DiagnoseError(
    `model did not return a valid diagnosis (stop_reason=${lastStop})`,
    lastStop,
    usages,
  );
}
