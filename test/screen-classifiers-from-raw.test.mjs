import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import { REPO, isolateTmux } from "./helpers.mjs";

const { cleanup } = isolateTmux("the raw screen classifier tests");
const { inputBoxSnapshotFromRaw, codexInputBoxStateFromRaw } = await import("../dist/tmux.js");
const FIXTURES = join(REPO, "test", "fixtures", "panes");

describe("screen classifiers accept captured text", () => {
  it("matches inputBoxState for the ready Claude fixture", () => {
    const raw = readFileSync(join(FIXTURES, "ready-idle.txt"), "utf8");

    assert.deepEqual(inputBoxSnapshotFromRaw(raw).box, { state: "empty", text: "" });
  });

  it("matches codexInputBoxState for the pending Codex fixture", () => {
    const raw = readFileSync(join(FIXTURES, "codex-idle-pending-e.txt"), "utf8");

    assert.deepEqual(codexInputBoxStateFromRaw(raw), {
      state: "pending",
      text: "check the current git status",
    });
  });
});

after(() => cleanup());

for (const form of ["plain", "bordered"]) {
  for (const width of [40, 60, 80, 180]) {
    for (const [kind, state, text] of [
      ["idle", "ghost", "Ask Codex to do anything"],
      ["pending", "pending", "Neutral draft text"],
      ["multiline", "pending", "First neutral line Second neutral line Third neutral line"],
    ]) {
      it(`classifies Codex 0.180 ${form} ${width} ${kind}`, () => {
        const raw = readFileSync(join(FIXTURES, `codex-0180-${form}-${width}-${kind}-e.txt`), "utf8");
        assert.deepEqual(codexInputBoxStateFromRaw(raw), { state, text });
      });
    }
  }
  it(`rejects the captured Codex 0.180 ${form} menu`, () => {
    const raw = readFileSync(join(FIXTURES, `codex-0180-${form}-menu-e.txt`), "utf8");
    assert.equal(codexInputBoxStateFromRaw(raw), null);
  });
  it(`finds the live box during a captured Codex 0.180 ${form} working turn`, () => {
    const raw = readFileSync(join(FIXTURES, `codex-0180-${form}-working-e.txt`), "utf8");
    assert.deepEqual(codexInputBoxStateFromRaw(raw), { state: "ghost", text: "Ask Codex to do anything" });
  });
}

it("finds a two-row footer with invented lower-row wording", () => {
  assert.deepEqual(codexInputBoxStateFromRaw("› Neutral draft\n\n  model · context\n  entirely invented footer"), {
    state: "pending", text: "Neutral draft",
  });
});

for (const [name, raw] of [
  ["output separator after a stale prompt", "› submitted\nFinished output · summary\n  model · context\n  footer"],
  ["unpaired lower rule", "› draft\n────────\n  model · context\n  footer"],
  ["unpaired upper rule", "────────\n› draft\n\n  model · context\n  footer"],
  ["mismatched rules", "────────\n› draft\n───────\n  model · context\n  footer"],
  ["output between rules", "────────\n› submitted\nFinished output · summary\n────────\n  model · context\n  footer"],
  ["prompt above new output", "› submitted\n\nNew output · summary\n\n  footer"],
  ["footer taller than the cap", "› draft\n\n  model · context\n  two\n  three\n  four\n  five\n  six"],
]) {
  it(`rejects Codex ${name}`, () => assert.equal(codexInputBoxStateFromRaw(raw), null));
}

for (const form of ["plain", "bordered"]) {
  it(`classifies the real Codex ${form} two-paragraph draft with a blank interior line`, () => {
    const raw = readFileSync(join(FIXTURES, `codex-0180-${form}-40-paragraph-e.txt`), "utf8");
    assert.deepEqual(codexInputBoxStateFromRaw(raw), { state: "pending", text: "First paragraph Second paragraph" });
  });
  it(`classifies a 30-line Codex ${form} draft within the capture`, () => {
    const lines = Array.from({ length: 30 }, (_, i) => `${i === 0 ? "›" : " "} line ${i + 1}`);
    const rule = "─".repeat(40);
    const raw = [...(form === "bordered" ? [rule] : []), ...lines, form === "bordered" ? rule : "", "  status · context", "  helper"].join("\n");
    const result = codexInputBoxStateFromRaw(raw);
    assert.equal(result?.state, "pending");
    assert.match(result.text, /^line 1 line 2 line 3/);
  });
}

it("classifies a numbered menu under a two-row footer as pending", () => {
  const raw = "────────\n› 1. Approve\n  2. Cancel\n────────\n  model · context\n  footer";
  assert.deepEqual(codexInputBoxStateFromRaw(raw), { state: "pending", text: "1. Approve 2. Cancel" });
});

it("keeps the captured model menu's non-faint choice pending under a synthetic two-row footer", () => {
  const rows = readFileSync(join(FIXTURES, "codex-0180-bordered-menu-e.txt"), "utf8").trimEnd().split("\n");
  rows.splice(rows.length - 1, 1, "  model · context", "  helper");
  const result = codexInputBoxStateFromRaw(rows.join("\n"));
  assert.equal(result?.state, "pending");
  assert.match(result.text, /^9\. GPT/);
});

for (const form of ["plain", "bordered"]) {
  it(`classifies the Codex ${form} numbered draft above a multi-row footer as pending`, () => {
    const raw = readFileSync(join(FIXTURES, `codex-0180-${form}-40-pending-e.txt`), "utf8").replace("Neutral draft text", "1. first");
    assert.deepEqual(codexInputBoxStateFromRaw(raw), { state: "pending", text: "1. first" });
  });
}
