import assert from "node:assert/strict";
import { describe, it } from "node:test";

const { splitCodexEffortArgs } = await import("../dist/harnesses.js");

describe("splitCodexEffortArgs", () => {
  it("converts every effort spelling, keeps the last value, and preserves other overrides in order", () => {
    const result = splitCodexEffortArgs([
      "--profile",
      "worker",
      "-c",
      "model_reasoning_effort=low",
      "-c",
      'approval_policy="never"',
      "-cmode=fast",
      "-cmodel_reasoning_effort=medium",
      "--config",
      "model_reasoning_effort=high",
      "--config=model_reasoning_effort=xhigh",
      "--color",
      "always",
    ]);

    assert.deepEqual(result, {
      effort: "xhigh",
      args: ["--profile", "worker", "-c", 'approval_policy="never"', "-cmode=fast", "--color", "always"],
    });
  });

  it("leaves an unknown Codex effort override unchanged", () => {
    const args = ["-c", "model_reasoning_effort=max", "--sandbox", "read-only"];
    assert.deepEqual(splitCodexEffortArgs(args), { effort: undefined, args });
  });
});
