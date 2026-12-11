import assert from "node:assert/strict";
import {
  existsSync,
  lstatSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { isolateTmux } from "./helpers.mjs";

const { cleanup } = isolateTmux("the codex rollout retention tests");
const scratch = mkdtempSync(join(tmpdir(), "hive-codex-rollout-retention-"));
process.env.HIVE_DATA_DIR = join(scratch, "data");
const originalKeepDays = process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS;
delete process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS;
after(() => {
  if (originalKeepDays === undefined) delete process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS;
  else process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS = originalKeepDays;
  rmSync(scratch, { recursive: true, force: true });
  cleanup();
});

const { db, migrate } = await import("../dist/db.js");
const { janitor } = await import("../dist/scheduler.js");
const { codexHomeDir, codexRolloutsDir, codexRolloutKeepDays, reapExpiredCodexRollouts } = await import(
  "../dist/codexHome.js"
);
migrate();

const projectId = db.prepare("INSERT INTO projects (name, path) VALUES (?, ?) RETURNING id")
  .get("codex-rollout-retention", scratch).id;
const SWEEP_MS = Math.floor(Date.now() / 1000) * 1000 + 2 * 86400 * 1000;
let nextSweepMs = SWEEP_MS;
const nextSweep = () => (nextSweepMs += 60 * 60 * 1000 + 1);
let nextKey = 0;

function seedKey(label) {
  return `${label}-${nextKey++}`;
}

function seedAgent(key, { status = "running", parkedAt = "", recoveryState = "" } = {}) {
  return db.prepare(
    `INSERT INTO agents (project_id, actor_id, name, command, cwd, kind, status, codex_home, parked_at, recovery_state)
     VALUES (?, ?, ?, 'codex', '/tmp', 'agent', ?, ?, ?, ?)`
  ).run(projectId, `actor:${key}`, key, status, key, parkedAt, recoveryState).lastInsertRowid;
}

function makeTree(key, { rootMtime = SWEEP_MS - 31 * 86400 * 1000, fileMtime = rootMtime } = {}) {
  const root = codexRolloutsDir(key);
  const child = join(root, "2026", "12", "rollout.jsonl");
  mkdirSync(join(root, "2026", "12"), { recursive: true });
  writeFileSync(child, "{}\n");
  setMtime(root, rootMtime);
  setMtime(join(root, "2026"), rootMtime);
  setMtime(join(root, "2026", "12"), rootMtime);
  setMtime(child, fileMtime);
  return { root, child };
}

function setMtime(path, timeMs) {
  utimesSync(path, timeMs / 1000, timeMs / 1000);
}

describe("codex rollout retention", () => {
  it("runs from janitor with a null snapshot", () => {
    const viaJanitor = makeTree(seedKey("janitor"), { rootMtime: Date.now() - 31 * 86400 * 1000 });
    assert.doesNotThrow(() => janitor(null));
    assert.equal(existsSync(viaJanitor.root), false);
  });

  it("removes archives older than the cutoff and keeps recent activity and the exact boundary", () => {
    const expired = makeTree(seedKey("expired"));
    const nestedRecent = makeTree(seedKey("nested-recent"), { fileMtime: SWEEP_MS - 29 * 86400 * 1000 });
    const rootRecent = makeTree(seedKey("root-recent"), { rootMtime: SWEEP_MS - 29 * 86400 * 1000 });
    const boundary = makeTree(seedKey("boundary"), { fileMtime: SWEEP_MS - 30 * 86400 * 1000 });

    reapExpiredCodexRollouts(SWEEP_MS);

    assert.equal(existsSync(expired.root), false);
    assert.equal(existsSync(nestedRecent.root), true);
    assert.equal(existsSync(rootRecent.root), true);
    assert.equal(existsSync(boundary.root), true);
  });

  it("keeps keys named by worker, parked, recovery, and lead homes, plus partial moves", () => {
    const worker = seedKey("worker");
    const parked = seedKey("parked");
    const recovery = seedKey("recovery");
    const partial = seedKey("partial");
    const lead = seedKey("lead");
    seedAgent(worker);
    seedAgent(parked, { status: "closed", parkedAt: "2026-12-01 00:00:00" });
    seedAgent(recovery, { status: "closed", recoveryState: "pending" });
    mkdirSync(codexHomeDir(partial), { recursive: true });
    mkdirSync(codexHomeDir(lead), { recursive: true });
    const trees = [worker, parked, recovery, partial, lead].map((key) => makeTree(key));

    reapExpiredCodexRollouts(nextSweep());

    for (const tree of trees) assert.equal(existsSync(tree.root), true);
  });

  it("reaps an unowned former-lead archive and keeps transcript_path and released-home behavior", async () => {
    const formerLead = makeTree(seedKey("former-lead"));
    const key = seedKey("closed-transcript");
    const archive = makeTree(key);
    const agentId = db.prepare(
      `INSERT INTO agents (project_id, actor_id, name, command, cwd, kind, status, codex_home, session_id, transcript_path)
       VALUES (?, ?, 'closed codex', 'codex', ?, 'agent', 'closed', '', 'session', ?) RETURNING id`
    ).get(projectId, `actor:${key}`, scratch, archive.child).id;

    reapExpiredCodexRollouts(nextSweep());

    assert.equal(existsSync(formerLead.root), false);
    assert.equal(existsSync(archive.root), false);
    assert.equal(db.prepare("SELECT transcript_path FROM agents WHERE id = ?").get(agentId).transcript_path, archive.child);
    const { readContextFill } = await import("../dist/transcript.js");
    const row = db.prepare("SELECT * FROM agents WHERE id = ?").get(agentId);
    assert.equal(readContextFill("codex", row), null);
    const { validateResumeWorker } = await import("../dist/agentResume.js");
    const project = db.prepare("SELECT * FROM projects WHERE id = ?").get(projectId);
    assert.match(validateResumeWorker(project, row, {}).blocker, /Its Codex home was released after close/);
  });

  it("keeps candidate and descendant symlinks without touching their targets", () => {
    const target = join(scratch, "outside.jsonl");
    writeFileSync(target, "outside\n");
    const descendant = seedKey("descendant-link");
    const descendantTree = makeTree(descendant);
    symlinkSync(target, join(descendantTree.root, "link"));
    const linked = seedKey("root-link");
    const linkedTarget = join(scratch, "outside-tree");
    mkdirSync(linkedTarget);
    writeFileSync(join(linkedTarget, "rollout.jsonl"), "outside tree\n");
    symlinkSync(linkedTarget, codexRolloutsDir(linked));

    reapExpiredCodexRollouts(nextSweep());

    assert.equal(existsSync(descendantTree.root), true);
    assert.equal(lstatSync(codexRolloutsDir(linked)).isSymbolicLink(), true);
    assert.equal(existsSync(target), true);
    assert.equal(existsSync(linkedTarget), true);
  });

  it("keeps an unreadable archive and continues deleting later candidates", () => {
    const unreadable = makeTree(seedKey("unreadable"));
    const eligible = makeTree(seedKey("eligible-after-unreadable"));
    chmodSync(unreadable.root, 0);
    try {
      reapExpiredCodexRollouts(nextSweep());
    } finally {
      chmodSync(unreadable.root, 0o700);
    }
    assert.equal(existsSync(unreadable.root), true);
    assert.equal(existsSync(eligible.root), false);
  });

  it("reads strict keep-day overrides at call time and uses zero for unlimited retention", () => {
    const original = process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS;
    try {
      for (const value of [undefined, "-1", "1.5", " 1", "1 ", "bad", "9007199254740992"]) {
        if (value === undefined) delete process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS;
        else process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS = value;
        assert.equal(codexRolloutKeepDays(), 30, `invalid value ${String(value)} must use 30`);
      }
      process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS = "0";
      assert.equal(codexRolloutKeepDays(), 0);
      process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS = "7";
      assert.equal(codexRolloutKeepDays(), 7);
      const forever = makeTree(seedKey("forever"));
      process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS = "0";
      reapExpiredCodexRollouts(nextSweep());
      assert.equal(existsSync(forever.root), true);
      process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS = "1";
      reapExpiredCodexRollouts(nextSweep());
      assert.equal(existsSync(forever.root), false);
    } finally {
      if (original === undefined) delete process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS;
      else process.env.HIVE_CODEX_ROLLOUT_KEEP_DAYS = original;
    }
  });

  it("rollout retention runs at most once per hour in each process", () => {
    const hourly = makeTree(seedKey("hourly"));
    reapExpiredCodexRollouts(nextSweep());
    assert.equal(existsSync(hourly.root), false);

    const throttled = makeTree(seedKey("throttled"));
    reapExpiredCodexRollouts(nextSweepMs + 60 * 60 * 1000 - 1);
    assert.equal(existsSync(throttled.root), true);
    reapExpiredCodexRollouts(nextSweepMs + 60 * 60 * 1000);
    assert.equal(existsSync(throttled.root), false);
  });
});
