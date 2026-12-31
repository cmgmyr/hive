import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { isolateTmux, liveAgentRow, makeFakeClaude, McpClient, REPO, scratchDirs, seedLeadRow, sleep, until } from "./helpers.mjs";

const { hasTmux, cleanup } = isolateTmux("the typing-guard tests");

const dirs = scratchDirs();
process.env.HIVE_DATA_DIR = dirs.dataDir;
const { sessionName, codexInputBoxState } = await import("../dist/tmux.js");
const { db } = await import("../dist/db.js");

const FIXTURES = join(REPO, "test", "fixtures", "panes");
const fixturePath = (file) => join(FIXTURES, file);

const GREPPED_MARKER_STILL_READY =
  " 1. Yes\\n 2. No\\n\\n Esc to cancel\\n" +
  "\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\\n" +
  "\u276f\u00a0\\n" +
  "\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\\n" +
  "  hive-scratch | ctx: 0k\\n" +
  "  \u23f5\u23f5 auto mode on (shift+tab to cycle) \u00b7 \u2190 for agents";

let mcp;
let projectId;

before(async () => {

  mcp = new McpClient({ cwd: dirs.projectDir, dataDir: dirs.dataDir, env: { HIVE_SPAWN_READY_MS: "2000" } });
  await mcp.start();
  projectId = (await mcp.call("whoami")).project.id;

  if (!hasTmux) return;
  execFileSync("tmux", [
    "new-session", "-d", "-s", sessionName(), "-x", "300", "-y", "60", "-c", dirs.projectDir,
  ]);
});

after(async () => {
  await mcp.close();
  cleanup(sessionName());
});

const fakeClaude = makeFakeClaude(dirs.tmp);

const replayFixture = (file) => `cat '${fixturePath(file)}'; sleep 600`;
const printScreen = (text) => `printf '${text}\\n'; sleep 600`;

async function spawnShowing(name, shellCommand) {
  const receipt = await mcp.call("agent_spawn", {
    name,
    command: fakeClaude(shellCommand),
    extra_args: [],
    placement: "window",
  });
  await liveAgentRow(mcp, name);
  await until(async () => (await mcp.call("agent_output", { name })).output.trim() !== "");
  return receipt;
}

describe("agent_spawn's readiness wait outlives the typing it was added for", { skip: hasTmux ? false : "tmux is not installed" }, () => {
  const spawned = [];
  after(async () => {
    for (const agent_id of spawned) await mcp.call("agent_close", { agent_id }).catch(() => {});
  });

  it("a send landing immediately after spawn is not swallowed, even against a slow-to-render pane", async () => {

    const patientMcp = new McpClient({
      cwd: dirs.projectDir,
      dataDir: dirs.dataDir,
      env: { HIVE_SPAWN_READY_MS: "10000" },
    });
    await patientMcp.start();
    try {
      const name = "spawn-then-send-cold";
      const started = Date.now();
      const receipt = await patientMcp.call("agent_spawn", {
        name,

        command: fakeClaude(`sleep 2; ${replayFixture("ready-idle.txt")}`),
        extra_args: [],
        placement: "window",
      });
      spawned.push(receipt.agent_id);
      await liveAgentRow(patientMcp, name);
      const spawnMs = Date.now() - started;

      assert.ok(
        spawnMs >= 1800,
        `agent_spawn must not return before the pane is ready; returned after ${spawnMs}ms against a 2000ms render delay`,
      );
      assert.equal(receipt.ready, true, "the pane must have been detected as ready before agent_spawn returned");

      const sendReceipt = await patientMcp.call("agent_send", { name, text: "REAL ASSIGNMENT", submit: false });
      assert.equal(sendReceipt.sent, true);

      const { output } = await patientMcp.call("agent_output", { name });
      assert.match(
        output,
        /REAL ASSIGNMENT/,
        "the text must have actually reached the pane, not been silently swallowed by a cold terminal",
      );
    } finally {
      await patientMcp.close();
    }
  });
});

describe("agent_rename's /rename keystroke", { skip: hasTmux ? false : "tmux is not installed" }, () => {
  const spawned = [];
  after(async () => {
    for (const agent_id of spawned) await mcp.call("agent_close", { agent_id }).catch(() => {});
  });

  async function renamed(name, file) {
    const spawn = await spawnShowing(name, replayFixture(file));
    spawned.push(spawn.agent_id);
    return mcp.call("agent_rename", { name, new_name: `${name}-renamed` });
  }

  it("retitles a pane that is genuinely idle", async () => {
    const receipt = await renamed("rename-ready", "ready-idle.txt");
    assert.equal(receipt.retitled, true);
    assert.equal(receipt.note, undefined);
  });

  it("retitles a pane that is busy but not on a dialog", async () => {
    const receipt = await renamed("rename-busy", "busy-mid-turn.txt");
    assert.equal(receipt.retitled, true);
  });

  it("refuses to type /rename into a folder-trust prompt", async () => {
    const receipt = await renamed("rename-trust", "folder-trust-dialog.txt");
    assert.equal(receipt.retitled, false);
    assert.match(receipt.note, /waiting on a choice/);
    assert.match(receipt.tail, /trust this folder/, "the receipt must show what it is being asked");
    const { output } = await mcp.call("agent_output", { name: "rename-trust" });

    assert.doesNotMatch(output, /\/rename/);
  });

  it("refuses to type /rename into the /model picker", async () => {
    const receipt = await renamed("rename-model", "model-picker-dialog.txt");
    assert.equal(receipt.retitled, false);
    const { output } = await mcp.call("agent_output", { name: "rename-model" });

    assert.doesNotMatch(output, /\/rename/);
  });

  it("refuses to type /rename onto real unsubmitted input, and renames the row anyway", async () => {
    const receipt = await renamed("rename-pending", "real-input.txt");
    assert.equal(receipt.retitled, false);
    assert.match(receipt.note, /unsubmitted text/);

    assert.match(receipt.note, /rename-pending-renamed/);
    const { output } = await mcp.call("agent_output", { name: "rename-pending-renamed" });

    assert.doesNotMatch(output, /\/rename/, "the command must never have been typed");

  });

  it("still retitles against a ghost suggestion - the box is claude's own, not a human's", async () => {
    const receipt = await renamed("rename-ghost", "ghost-suggestion.txt");
    assert.equal(receipt.retitled, true);
    assert.equal(receipt.note, undefined);
    const { output } = await mcp.call("agent_output", { name: "rename-ghost-renamed" });
    assert.match(output, /\/rename rename-ghost-renamed/, "retitled: true must mean the command actually landed");
  });

  it("still retitles when the marker is grepped text, not a real dialog", async () => {
    const name = "rename-grepped-marker";
    const spawn = await spawnShowing(name, printScreen(GREPPED_MARKER_STILL_READY));
    spawned.push(spawn.agent_id);
    const receipt = await mcp.call("agent_rename", { name, new_name: `${name}-renamed` });
    assert.equal(receipt.retitled, true);
    assert.equal(receipt.note, undefined);
  });

  it("does not type /rename into a pane in copy mode", async () => {
    const name = "rename-copy-mode";
    const spawn = await spawnShowing(name, replayFixture("ready-idle.txt"));
    spawned.push(spawn.agent_id);
    const row = await liveAgentRow(mcp, name);
    execFileSync("tmux", ["copy-mode", "-t", row.tmux_target]);

    const receipt = await mcp.call("agent_rename", { name, new_name: `${name}-renamed` });
    assert.equal(receipt.retitled, false);
    assert.match(receipt.note, /copy mode/);
    assert.match(receipt.note, /leave copy mode|retry/i);
    assert.equal((await mcp.call("agent_status", { name: `${name}-renamed` })).name, `${name}-renamed`);
    const { output } = await mcp.call("agent_output", { name: `${name}-renamed` });
    assert.doesNotMatch(output, /\/rename/);
  });
});

describe("agent_send", { skip: hasTmux ? false : "tmux is not installed" }, () => {
  const spawned = [];
  after(async () => {
    for (const agent_id of spawned) await mcp.call("agent_close", { agent_id }).catch(() => {});
  });

  async function showing(name, file) {
    const spawn = await spawnShowing(name, replayFixture(file));
    spawned.push(spawn.agent_id);
    return name;
  }

  it("types text at a pane that is genuinely idle", async () => {
    const name = await showing("send-ready", "ready-idle.txt");
    const receipt = await mcp.call("agent_send", { name, text: "hello", submit: false });
    assert.equal(receipt.sent, true);
    const { output } = await mcp.call("agent_output", { name });
    assert.match(output, /hello/);
  });

  it("types text at a pane that is busy but not on a dialog", async () => {
    const name = await showing("send-busy", "busy-mid-turn.txt");
    const receipt = await mcp.call("agent_send", { name, text: "hello", submit: false });
    assert.equal(receipt.sent, true);
  });

  it("refuses both text and keys together rather than silently dropping the text", async () => {
    const name = await showing("send-both", "ready-idle.txt");
    await assert.rejects(
      mcp.call("agent_send", { name, text: "hello", keys: ["Escape"] }),
      /Pass text or keys, not both/,
    );
    const { output } = await mcp.call("agent_output", { name });

    assert.doesNotMatch(output, /hello/, "neither the text nor the keys may have reached the pane");
  });

  it("refuses text into a folder-trust prompt and says why", async () => {
    const name = await showing("send-trust", "folder-trust-dialog.txt");
    const receipt = await mcp.call("agent_send", { name, text: "1. Yes, I trust this folder" });
    assert.equal(receipt.sent, false);
    assert.match(receipt.note, /waiting on a choice/);
    assert.match(receipt.tail, /trust this folder/);
    const { output } = await mcp.call("agent_output", { name });
    assert.match(
      output,
      /Esc to cancel/,
      "the dialog must still be up: an Enter reaching it would have chosen an option and cleared it",
    );
  });

  it("holds text on the 2.1.341 lower-case folder-trust footer", async () => {
    const name = await showing("send-trust-lowercase", "folder-trust-dialog-lowercase-hints.txt");
    const receipt = await mcp.call("agent_send", { name, text: "1. Yes, I trust this folder" });
    assert.equal(receipt.sent, false);
    assert.match(receipt.note, /waiting on a choice/);
    assert.match(receipt.tail, /enter to confirm · esc to cancel/);
  });

  it("refuses text into the /model picker", async () => {
    const name = await showing("send-model", "model-picker-dialog.txt");
    const receipt = await mcp.call("agent_send", { name, text: "3" });
    assert.equal(receipt.sent, false);
  });

  it("refuses text into an ordinary tool-permission prompt (todo 392)", async () => {
    const name = await showing("send-permission-prompt", "tool-permission-prompt.txt");
    const receipt = await mcp.call("agent_send", { name, text: "1" });
    assert.equal(receipt.sent, false);
    assert.match(receipt.note, /waiting on a choice/);
    assert.match(receipt.tail, /Esc to cancel/);
    const { output } = await mcp.call("agent_output", { name });
    assert.match(
      output,
      /Esc to cancel/,
      "the dialog must still be up: an Enter reaching it would have chosen an option and cleared it",
    );
  });

  it("still sends text when the marker is grepped text, not a real dialog", async () => {
    const name = "send-grepped-marker";
    const spawn = await spawnShowing(name, printScreen(GREPPED_MARKER_STILL_READY));
    spawned.push(spawn.agent_id);
    const receipt = await mcp.call("agent_send", { name, text: "hello", submit: false });
    assert.equal(receipt.sent, true);
  });

  describe("control bytes in text (issue #150)", () => {
    it("refuses a control byte, names it and its offset, before any pane read", async () => {
      const name = await showing("send-control-byte", "ready-idle.txt");
      await assert.rejects(
        mcp.call("agent_send", { name, text: "zzsentinelzz" }),
        /ETX \(Ctrl-C\), 0x03.*at offset 10/,
      );
      const { output } = await mcp.call("agent_output", { name });
      assert.doesNotMatch(output, /zzsentinel/, "a refused text must never reach the pane");
    });

    it("names keys as the remedy for an actual keystroke, not embedding the byte in text", async () => {
      const name = await showing("send-control-byte-remedy", "ready-idle.txt");
      await assert.rejects(mcp.call("agent_send", { name, text: "xy" }), /use keys instead/);
    });

    it("still sends text containing a literal tab and newline - both are allowed", async () => {
      const name = await showing("send-tab-newline", "ready-idle.txt");
      const receipt = await mcp.call("agent_send", { name, text: "one\ttwo\nthree", submit: false });
      assert.equal(receipt.sent, true);
    });

    it("refuses CR specifically: it is the byte a literal Enter keypress sends", async () => {
      const name = await showing("send-cr", "ready-idle.txt");
      await assert.rejects(mcp.call("agent_send", { name, text: "one\rtwo" }), /CR, 0x0D/);
    });
  });

  describe("unsubmitted human text in the box", () => {
    it("refuses to submit onto real unsubmitted input, and nothing reaches the pane", async () => {
      const name = await showing("send-pending", "real-input.txt");
      const receipt = await mcp.call("agent_send", { name, text: "CLOBBERING TEXT" });
      assert.equal(receipt.sent, false);
      assert.match(receipt.note, /unsubmitted text/);

      assert.equal(receipt.input_box.state, "pending");
      assert.equal(receipt.input_box.text, "REAL UNSUBMITTED INPUT");
      const { output } = await mcp.call("agent_output", { name });
      assert.doesNotMatch(output, /CLOBBERING TEXT/, "the text must never have been typed");

    });

    it("still appends with submit=false, and the text really lands", async () => {
      const name = await showing("send-pending-nosubmit", "real-input.txt");
      const receipt = await mcp.call("agent_send", { name, text: "APPENDED ON PURPOSE", submit: false });
      assert.equal(receipt.sent, true);
      const { output } = await mcp.call("agent_output", { name });
      assert.match(output, /APPENDED ON PURPOSE/, "sent: true must mean the characters actually reached the pane");
    });

    it("refuses a SECOND submitting text call over a pending box, and keys:[\"Enter\"] is the way out", async () => {
      const name = await showing("send-compose-finish", "real-input.txt");

      const refused = await mcp.call("agent_send", { name, text: "SECOND HALF" });
      assert.equal(refused.sent, false);
      assert.match(refused.note, /keys: \["Enter"\]/, "the note must name the only way to finish a compose");
      const { output: before } = await mcp.call("agent_output", { name });
      assert.doesNotMatch(before, /SECOND HALF/);

      const finished = await mcp.call("agent_send", { name, keys: ["Enter"] });
      assert.equal(finished.sent, true);
    });

    for (const [file, why] of [
      ["ghost-suggestion.txt", "claude's own dim suggestion is not something a human typed"],
      ["queued-hint.txt", "the queued-messages hint is chrome, not input"],
      ["ready-idle.txt", "an empty box is the ordinary case and must always send"],
      ["busy-mid-turn.txt", "busy is not a hold condition and never has been"],
      ["drifted-prompt-glyph.txt", "\"unknown\" means the detector drifted; refusing on it would refuse every screen"],
    ]) {
      it(`still sends against ${file} (${why})`, async () => {

        const name = await showing(`send-nohold-${file.replace(/\.txt$/, "")}`, file);
        const receipt = await mcp.call("agent_send", { name, text: "ORDINARY SEND" });
        assert.equal(receipt.sent, true);
        const { output } = await mcp.call("agent_output", { name });
        assert.match(output, /ORDINARY SEND/, "sent: true must mean the text actually reached the pane");
      });
    }
  });

  it("still sends keys into a dialog, deliberately, on every fixture", async () => {
    for (const file of ["ready-idle.txt", "folder-trust-dialog.txt", "model-picker-dialog.txt", "busy-mid-turn.txt"]) {
      const name = await showing(`keys-${file}`, file);
      const receipt = await mcp.call("agent_send", { name, keys: ["Escape"] });
      assert.equal(receipt.sent, true, `keys must reach ${file} unconditionally`);
    }

  });

  it("agent_send wait_ms tail refuses a pane whose ownership changed during the wait", async () => {
    const name = "send-wait-owner-change";
    const otherName = "send-wait-foreign-pane";
    const sent = await spawnShowing(name, replayFixture("ready-idle.txt"));
    const foreign = await spawnShowing(otherName, replayFixture("ready-idle.txt"));
    spawned.push(sent.agent_id, foreign.agent_id);
    const original = db.prepare("SELECT tmux_target, pane_pid FROM agents WHERE id = ?").get(sent.agent_id);
    const foreignPane = db.prepare("SELECT tmux_target, pane_pid FROM agents WHERE id = ?").get(foreign.agent_id);

    try {
      const pending = mcp.call("agent_send", { name, keys: ["Escape"], wait_ms: 1000 });
      await sleep(150);
      db.prepare("UPDATE agents SET tmux_target = ?, pane_pid = ? WHERE id = ?").run(
        foreignPane.tmux_target,
        foreignPane.pane_pid,
        sent.agent_id,
      );

      const receipt = await pending;
      assert.equal(receipt.sent, true);
      assert.equal(receipt.tail, undefined);
      assert.match(receipt.note, /tail could not be read/);
    } finally {
      db.prepare("UPDATE agents SET tmux_target = ?, pane_pid = ? WHERE id = ?").run(
        original.tmux_target,
        original.pane_pid,
        sent.agent_id,
      );
    }
  });

  describe("refuses raw keys to a lead from a non-lead caller (does not touch a peer lead, or text)", () => {
    async function showingAsLead(name, file) {
      const receipt = await spawnShowing(name, replayFixture(file));
      spawned.push(receipt.agent_id);

      db.prepare("UPDATE agents SET kind = 'lead' WHERE id = ?").run(receipt.agent_id);
      return name;
    }

    it("refuses keys from an ordinary (non-lead) caller, and the keys never reach the pane", async () => {
      const name = await showingAsLead("send-lead-keys-refused", "ready-idle.txt");
      await assert.rejects(
        mcp.call("agent_send", { name, keys: ["C-c"] }),
        /this project's lead session.*no.*supervisor above it.*non-lead caller/s,
      );
      const { output } = await mcp.call("agent_output", { name });

      assert.doesNotMatch(output, /\^C/, "the C-c must never have reached the pane");
    });

    it("still sends text to a lead from a non-lead caller - the guard is keys-specific", async () => {
      const name = await showingAsLead("send-lead-text-still-works", "ready-idle.txt");
      const receipt = await mcp.call("agent_send", { name, text: "hello", submit: false });
      assert.equal(receipt.sent, true);
      const { output } = await mcp.call("agent_output", { name });
      assert.match(output, /hello/);
    });

    it("still sends keys to a lead from ANOTHER lead - the escape hatch survives for a peer", async () => {
      const name = await showingAsLead("send-lead-keys-from-lead", "folder-trust-dialog.txt");

      const peerLeadId = seedLeadRow(db, projectId, dirs.projectDir);
      spawned.push(peerLeadId);
      const leadMcp = new McpClient({
        cwd: dirs.projectDir,
        dataDir: dirs.dataDir,
        env: { HIVE_AGENT_ID: "lead:999" },
      });
      await leadMcp.start();
      try {
        const receipt = await leadMcp.call("agent_send", { name, keys: ["Escape"] });
        assert.equal(receipt.sent, true, "a lead caller must keep the keys escape hatch on another lead");
      } finally {
        await leadMcp.close();
      }
    });

    it("refuses keys from a caller whose HIVE_AGENT_ID merely LOOKS like a lead, with no row behind it", async () => {

      const name = await showingAsLead("send-lead-keys-from-fake-lead", "folder-trust-dialog.txt");
      const fakeLeadMcp = new McpClient({
        cwd: dirs.projectDir,
        dataDir: dirs.dataDir,
        env: { HIVE_AGENT_ID: "lead:999999" },
      });
      await fakeLeadMcp.start();
      try {
        await assert.rejects(
          fakeLeadMcp.call("agent_send", { name, keys: ["Escape"] }),
          /this project's lead session.*no.*supervisor above it.*non-lead caller/s,
        );
      } finally {
        await fakeLeadMcp.close();
      }
    });
  });
});

describe(
  "input_box omits text for a ghost suggestion on the three writers that can ever emit one (todo 554)",
  { skip: hasTmux ? false : "tmux is not installed" },
  () => {
    // A fourth writer builds input_box directly (agent_send's held-text refusal, above): it can never
    // carry a ghost, since it only fires when holdsHumanInput is true (state "pending"), pinned by
    // test/input-box.test.mjs:181.
    const spawned = [];
    after(async () => {
      for (const agent_id of spawned) await mcp.call("agent_close", { agent_id }).catch(() => {});
    });

    async function showingGhost(name) {
      const spawn = await spawnShowing(name, replayFixture("ghost-suggestion.txt"));
      spawned.push(spawn.agent_id);
      return name;
    }

    it("agent_output reports ghost state with no text, and still reports text for real unsubmitted input", async () => {
      const ghostName = await showingGhost("output-ghost");
      const ghostReceipt = await mcp.call("agent_output", { name: ghostName });
      assert.equal(ghostReceipt.input_box.state, "ghost");
      assert.ok(
        !("text" in ghostReceipt.input_box),
        "a model's own suggestion must not be reported as text a lead could mistake for a human's",
      );

      const pendingSpawn = await spawnShowing("output-pending", replayFixture("real-input.txt"));
      spawned.push(pendingSpawn.agent_id);
      const pendingReceipt = await mcp.call("agent_output", { name: "output-pending" });
      assert.equal(pendingReceipt.input_box.state, "pending");
      assert.equal(pendingReceipt.input_box.text, "REAL UNSUBMITTED INPUT");
    });

    it("agent_status reports ghost state with no text", async () => {
      const name = await showingGhost("status-ghost");
      const receipt = await mcp.call("agent_status", { name });
      assert.equal(receipt.input_box.state, "ghost");
      assert.ok(!("text" in receipt.input_box));
    });

    it("agent_send's wait_ms tail reports ghost state with no text", async () => {
      const name = await showingGhost("send-wait-ghost");
      const receipt = await mcp.call("agent_send", { name, keys: ["Escape"], wait_ms: 250 });
      assert.equal(receipt.sent, true);
      assert.equal(receipt.input_box.state, "ghost");
      assert.ok(!("text" in receipt.input_box));
    });
  },
);

describe(
  "a submitting agent_send reports the box it read before the paste (todo 1782)",
  { skip: hasTmux ? false : "tmux is not installed" },
  () => {
    const spawned = [];
    after(async () => {
      for (const agent_id of spawned) await mcp.call("agent_close", { agent_id }).catch(() => {});
    });

    async function sendShowing(name, file) {
      const spawn = await spawnShowing(name, replayFixture(file));
      spawned.push(spawn.agent_id);
      return mcp.call("agent_send", { name, text: "hello", wait_ms: 250 });
    }

    it("carries state, the box rows and the prompt's SGR run for an empty box", async () => {
      const receipt = await sendShowing("before-empty", "ready-idle.txt");
      assert.equal(receipt.sent, true);
      assert.equal(receipt.input_box_before.state, "empty");
      assert.ok(receipt.input_box_before.rows.some((row) => row.startsWith("❯")), "the prompt row is in the rows");
      assert.ok(receipt.input_box_before.rows.length <= 10);
      assert.match(receipt.input_box_before.rows[0], /^─×\d+/, "a rule is reported as a collapsed run, not 200 dashes");
    });

    it("omits a ghost suggestion's text and rows, as input_box does, but keeps the SGR run that made it a ghost", async () => {
      const receipt = await sendShowing("before-ghost", "ghost-suggestion.txt");
      assert.equal(receipt.input_box_before.state, "ghost");
      assert.ok(!("text" in receipt.input_box_before));
      assert.ok(!("rows" in receipt.input_box_before));
      assert.equal(receipt.input_box_before.prompt_sgr, "[2m");
    });

    it("reports an unclassifiable box as unknown with the rows it could not read", async () => {
      const receipt = await sendShowing("before-unknown", "drifted-prompt-glyph.txt");
      assert.equal(receipt.sent, true);
      assert.equal(receipt.input_box_before.state, "unknown");
      assert.ok(receipt.input_box_before.rows.length > 0);
    });

    it("reads the box once before the paste, so the refusal decision and the receipt share one read", async () => {
      const name = "before-one-read";
      const spawn = await spawnShowing(name, replayFixture("ready-idle.txt"));
      spawned.push(spawn.agent_id);
      const realTmux = execFileSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim();
      const shimDir = join(dirs.tmp, "count-captures");
      const log = join(shimDir, "calls.log");
      mkdirSync(shimDir, { recursive: true });
      writeFileSync(
        join(shimDir, "tmux"),
        `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(realTmux)} "$@"\n`,
      );
      chmodSync(join(shimDir, "tmux"), 0o755);
      writeFileSync(log, "");

      const counting = new McpClient({
        cwd: dirs.projectDir,
        dataDir: dirs.dataDir,
        env: { PATH: `${shimDir}:${process.env.PATH}` },
      });
      await counting.start();
      let receipt;
      try {
        receipt = await counting.call("agent_send", { name, text: "hello", wait_ms: 250 });
      } finally {
        await counting.close();
      }

      const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
      const paste = calls.findIndex((line) => /(^| )paste-buffer( |$)/.test(line));
      assert.ok(paste > 0, `no paste-buffer call reached tmux: ${JSON.stringify(calls)}`);
      const boxReads = calls.slice(0, paste).filter((line) => /(^| )capture-pane( |$)/.test(line) && /(^| )-e( |$)/.test(line));
      assert.equal(boxReads.length, 1, `the box was read ${boxReads.length} times before the paste: ${JSON.stringify(boxReads)}`);
      assert.equal(receipt.input_box_before.state, "empty");
    });

    it("omits rows from input_box_before when the classifier has no snapshot (codex)", async () => {
      const name = "before-codex";
      const created = execFileSync(
        "tmux",
        [
          "new-window", "-d", "-P", "-F", "#{pane_id} #{pane_pid}", "-t", `=${sessionName()}`,
          `cat '${fixturePath("codex-idle-empty-e.txt")}'; sleep 600`,
        ],
        { encoding: "utf8" },
      ).trim();
      const [pane, panePid] = created.split(" ");
      await until(() => execFileSync("tmux", ["capture-pane", "-p", "-t", pane], { encoding: "utf8" }).trim() !== "");
      const row = db
        .prepare(
          `INSERT INTO agents (project_id, actor_id, name, tmux_target, pane_pid, command, cwd, status, agent_state)
           VALUES (?, 'agent:before-codex', ?, ?, ?, 'codex', '/tmp', 'running', 'idle') RETURNING id`,
        )
        .get(projectId, name, pane, panePid);
      spawned.push(row.id);
      const receipt = await mcp.call("agent_send", { name, text: "hello", wait_ms: 250 });
      assert.equal(receipt.sent, true, JSON.stringify(receipt));
      assert.equal(receipt.input_box_before.state, "empty");
      assert.ok(!("rows" in receipt.input_box_before), "a classifier with no snapshot has no rows to report");
    });

    it("is absent from a refusal, whose input_box already is the read it refused on", async () => {
      const spawn = await spawnShowing("before-refused", replayFixture("real-input.txt"));
      spawned.push(spawn.agent_id);
      const receipt = await mcp.call("agent_send", { name: "before-refused", text: "x", wait_ms: 250 });
      assert.equal(receipt.sent, false);
      assert.ok(!("input_box_before" in receipt));
    });
  },
);

describe("Codex 0.180 input protection", { skip: hasTmux ? false : "tmux is not installed" }, () => {
  const spawned = [];
  let codexMcp;
  before(async () => {
    codexMcp = new McpClient({ cwd: dirs.projectDir, dataDir: dirs.dataDir, env: { HIVE_SPAWN_READY_MS: "10000" } });
    await codexMcp.start();
  });
  after(async () => {
    for (const agent_id of spawned) await codexMcp.call("agent_close", { agent_id }).catch(() => {});
    await codexMcp.close();
  });

  async function codexShowing(form, kind, suffix) {
    writeFileSync(join(dirs.projectDir, "hive.yml"), "agents: [claude, codex]\n");
    const name = `codex-0180-${form}-${kind}-${suffix}`;
    const bin = join(dirs.tmp, name);
    mkdirSync(bin);
    const command = join(bin, "codex");
    const clear = join(bin, "clear");
    const screen = join(bin, "screen");
    const raw = kind === "numbered-single"
      ? "› 1. first\n\n  enter select · esc back\n"
      : kind === "menu"
        ? `${"─".repeat(40)}\n› 1. Approve\n  2. Cancel\n${"─".repeat(40)}\n  model · context\n  helper\n`
        : kind === "stale"
          ? "› 1. already submitted\n\n" + readFileSync(fixturePath(`codex-0180-${form}-40-idle-e.txt`), "utf8").trimEnd().split("\n").slice(-8).join("\n").replace("Ask Codex to do anything", "")
          : readFileSync(fixturePath(`codex-0180-${form}-40-${kind === "numbered" ? "pending" : kind}-e.txt`), "utf8");
    writeFileSync(screen, kind === "numbered" ? raw.replace("Neutral draft text", "1. first") : raw);
    writeFileSync(command, `#!/bin/sh\ncat '${screen}'\nwhile [ ! -f '${clear}' ]; do sleep 0.05; done\nprintf '\\033[2J\\033[H'\ncat '${fixturePath(`codex-0180-${form}-40-idle-e.txt`)}'\nsleep 600\n`);
    chmodSync(command, 0o755);
    const receipt = await codexMcp.call("agent_spawn", { name, command, placement: "window" });
    spawned.push(receipt.agent_id);
    await until(() => execFileSync("tmux", ["capture-pane", "-p", "-t", receipt.tmux_target], { encoding: "utf8" }).includes(kind === "idle" ? "Ask Codex to do anything" : kind === "pending" ? "Neutral draft text" : kind === "paragraph" ? "Second paragraph" : kind.startsWith("numbered") ? "1. first" : kind === "menu" ? "2. Cancel" : kind === "stale" ? "already submitted" : "Third neutral line"), 15000);
    return { ...receipt, name, clear };
  }

  it("a single-footer numbered Codex screen is refused and held as a dialog while its box classifies null", async () => {
    const agent = await codexShowing("plain", "numbered-single", "dialog");
    assert.equal(codexInputBoxState(agent.tmux_target), null);
    const receipt = await codexMcp.call("agent_send", { name: agent.name, text: "MUST NOT SUBMIT" });
    assert.equal(receipt.sent, false, JSON.stringify(receipt));
    assert.match(receipt.note, /waiting on a choice/);
    assert.doesNotMatch(execFileSync("tmux", ["capture-pane", "-p", "-t", agent.tmux_target], { encoding: "utf8" }), /MUST NOT SUBMIT/);
    const wake = await codexMcp.call("wake_set", { delay_seconds: 1, body: "NUMBERED MUST NOT SUBMIT", deliver_to: agent.agent_id });
    let held;
    await until(async () => {
      held = (await codexMcp.call("wake_list")).wakes.find((row) => row.wake_id === wake.wake_id);
      return held?.held_at != null;
    }, 15000);
    assert.match(held.held_reason, /choice|dialog/);
    assert.equal(held.typed_at, null);
    assert.equal(held.fire_count, 0);
    await codexMcp.call("wake_cancel", { wake_id: wake.wake_id });
  });

  for (const form of ["plain", "bordered"]) {
    for (const title of ["idle", "busy"]) {
      it(`a ${form} numbered draft with ${title} title is pending, refuses a send and holds its wake`, async () => {
        const agent = await codexShowing(form, "numbered", title);
        execFileSync("tmux", ["select-pane", "-t", agent.tmux_target, "-T", title === "busy" ? "⠙ busy-codex" : "idle-codex"]);
        const box = codexInputBoxState(agent.tmux_target);
        const receipt = await codexMcp.call("agent_send", { name: agent.name, text: "NUMBERED MUST NOT SUBMIT" });
        assert.equal(receipt.sent, false, JSON.stringify(receipt));
        assert.deepEqual(box, { state: "pending", text: "1. first" });
        assert.equal(receipt.input_box.state, "pending");
        const wake = await codexMcp.call("wake_set", { delay_seconds: 1, body: "NUMBERED WAKE MUST NOT SUBMIT", deliver_to: agent.agent_id });
        let held;
        await until(async () => {
          held = (await codexMcp.call("wake_list")).wakes.find((row) => row.wake_id === wake.wake_id);
          return held?.held_at != null;
        }, 15000);
        assert.match(held.held_reason, /unsubmitted/);
        assert.equal(held.typed_at, null);
        assert.equal(held.fire_count, 0);
        assert.doesNotMatch(execFileSync("tmux", ["capture-pane", "-p", "-t", agent.tmux_target], { encoding: "utf8" }), /MUST NOT SUBMIT/);
        await codexMcp.call("wake_cancel", { wake_id: wake.wake_id });
      });
    }
  }

  it("a synthetic two-row menu reports ready but remains protected as pending input", async () => {
    const agent = await codexShowing("bordered", "menu", "ready");
    assert.equal(agent.ready, true);
    assert.deepEqual(codexInputBoxState(agent.tmux_target), { state: "pending", text: "1. Approve 2. Cancel" });
    const receipt = await codexMcp.call("agent_send", { name: agent.name, text: "MENU MUST NOT SUBMIT" });
    assert.equal(receipt.sent, false, JSON.stringify(receipt));
    assert.equal(receipt.input_box.state, "pending");
    const wake = await codexMcp.call("wake_set", { delay_seconds: 1, body: "MENU MUST NOT SUBMIT", deliver_to: agent.agent_id });
    let held;
    await until(async () => {
      held = (await codexMcp.call("wake_list")).wakes.find((row) => row.wake_id === wake.wake_id);
      return held?.held_at != null;
    }, 15000);
    assert.match(held.held_reason, /unsubmitted/);
    assert.equal(held.typed_at, null);
    assert.equal(held.fire_count, 0);
    await codexMcp.call("wake_cancel", { wake_id: wake.wake_id });
  });

  it("a busy pane with a submitted numbered prompt and an empty live box stays typeable", async () => {
    const agent = await codexShowing("plain", "stale", "busy");
    execFileSync("tmux", ["select-pane", "-t", agent.tmux_target, "-T", "⠙ busy-codex"]);
    assert.deepEqual(codexInputBoxState(agent.tmux_target), { state: "empty", text: "" });
    const receipt = await codexMcp.call("agent_send", { name: agent.name, text: "STALE PROMPT ALLOWS THIS", wait_ms: 250 });
    assert.equal(receipt.sent, true, JSON.stringify(receipt));
    assert.equal(receipt.input_box_before.state, "empty");
    assert.match(execFileSync("tmux", ["capture-pane", "-p", "-t", agent.tmux_target], { encoding: "utf8" }), /STALE PROMPT ALLOWS THIS/);
  });

  for (const form of ["plain", "bordered"]) {
    it(`agent_spawn reports ready on the ${form} Codex 0.180 box`, async () => {
      const receipt = await codexShowing(form, "idle", "ready");
      assert.equal(receipt.ready, true, JSON.stringify(receipt));
    });
    for (const kind of ["pending", "multiline", "paragraph"]) {
      it(`agent_send refuses the ${form} ${kind} Codex 0.180 draft`, async () => {
        const agent = await codexShowing(form, kind, "send");
        const receipt = await codexMcp.call("agent_send", { name: agent.name, text: "MUST NOT SUBMIT" });
        assert.equal(receipt.sent, false, JSON.stringify(receipt));
        assert.equal(receipt.input_box.state, "pending");
        assert.doesNotMatch(execFileSync("tmux", ["capture-pane", "-p", "-t", agent.tmux_target], { encoding: "utf8" }), /MUST NOT SUBMIT/);
      });
      it(`a wake holds on the ${form} ${kind} Codex 0.180 draft and delivers once cleared`, async () => {
        const agent = await codexShowing(form, kind, "wake");
        const wake = await codexMcp.call("wake_set", { delay_seconds: 1, body: "CODEX WAKE PROOF", deliver_to: agent.agent_id });
        let held;
        await until(async () => {
          held = (await codexMcp.call("wake_list")).wakes.find((row) => row.wake_id === wake.wake_id);
          return held?.held_at != null;
        }, 15000);
        assert.match(held.held_reason, /unsubmitted/);
        assert.equal(held.typed_at, null);
        writeFileSync(agent.clear, "");
        let delivered;
        await until(async () => {
          delivered = (await codexMcp.call("wake_list")).recently_delivered.find((row) => row.wake_id === wake.wake_id);
          return delivered?.typed_at != null;
        }, 15000);
        assert.equal(db.prepare("SELECT fire_count FROM wakes WHERE id = ?").get(wake.wake_id).fire_count, 1);
        assert.equal(delivered.held_at, null);
        assert.match(execFileSync("tmux", ["capture-pane", "-p", "-t", agent.tmux_target], { encoding: "utf8" }), /CODEX WAKE PROOF/);
      });
    }
  }
});
