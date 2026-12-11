import assert from "node:assert/strict";
import fs from "node:fs";
import { existsSync, mkdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { describe, it } from "node:test";
import { assertScratchStore, clearHiveEnv, isolateTmux, scratchDirs } from "./helpers.mjs";

isolateTmux("data-dir janitor sweep");
clearHiveEnv();
const dirs = scratchDirs();
process.env.HIVE_DATA_DIR = dirs.dataDir;
await assertScratchStore();

const { db, migrate } = await import("../dist/db.js");
await migrate();
const { janitor } = await import("../dist/scheduler.js");
const { sweepDataDirFiles } = await import("../dist/dataDirSweep.js");
db.prepare("INSERT INTO projects (name, path) VALUES (?, ?)").run("sweep", dirs.projectDir);
const projectId = db.prepare("SELECT id FROM projects WHERE name = 'sweep'").get().id;

function agent(status, kind = "agent") {
  return db.prepare(`INSERT INTO agents (project_id, name, command, cwd, status, kind)
    VALUES (?, ?, 'claude', ?, ?, ?) RETURNING id`).get(projectId, `worker-${Math.random()}`, dirs.projectDir, status, kind).id;
}

function handoff(state) {
  const leadId = agent("running", "lead");
  return db.prepare(`INSERT INTO lead_handoffs
    (project_id, lead_agent_id, pane_target, predecessor_pane_pid, predecessor_session_id, reason, state)
    VALUES (?, ?, '', 'pid', 'session', 'stop', ?) RETURNING id`).get(projectId, leadId, state).id;
}

function file(name, mtime) {
  const path = join(dirs.dataDir, name);
  writeFileSync(path, "log");
  utimesSync(path, mtime / 1000, mtime / 1000);
  return path;
}

describe("janitor data-dir sweep", () => {
  it("janitor sweep removes a closed worker's hooks file older than ten minutes", () => {
    const now = Date.now();
    const id = agent("closed");
    const oldHooks = file(`worker-${id}-hooks.json`, now - 10 * 60 * 1000);
    const freshId = agent("closed");
    const freshHooks = file(`worker-${freshId}-hooks.json`, now - 1000);
    const runningId = agent("running");
    const runningHooks = file(`worker-${runningId}-hooks.json`, now - 20 * 60 * 1000);
    const commandId = agent("closed", "command");
    const commandHooks = file(`worker-${commandId}-hooks.json`, now - 20 * 60 * 1000);
    const absentHooks = file(`worker-99999999-hooks.json`, now - 20 * 60 * 1000);
    const completedId = handoff("completed");
    const completedNonemptyId = handoff("completed");
    const failedId = handoff("failed");
    const activeId = handoff("started");
    const completedLog = file(`lead-handoff-${completedId}.log`, now);
    writeFileSync(completedLog, "");
    const completedNonemptyLog = file(`lead-handoff-${completedNonemptyId}.log`, now);
    const failedLog = file(`lead-handoff-${failedId}.log`, now);
    const activeLog = file(`lead-handoff-${activeId}.log`, now);
    const absentLog = file("lead-handoff-99999999.log", now);
    const sentinels = ["lead-1-hooks.json", "hooks.json", "update-check.json", "hive.yml", "restart-lead.log", "briefs", "context-windows"];
    for (const sentinel of sentinels) {
      const path = join(dirs.dataDir, sentinel);
      if (sentinel === "briefs" || sentinel === "context-windows") mkdirSync(path);
      else writeFileSync(path, "keep");
    }

    janitor(null);

    assert.equal(existsSync(oldHooks), false);
    for (const kept of [freshHooks, runningHooks, commandHooks, absentHooks, failedLog, activeLog, absentLog]) assert.equal(existsSync(kept), true);
    assert.equal(existsSync(completedLog), false);
    assert.equal(existsSync(completedNonemptyLog), false);
    for (const sentinel of sentinels) assert.equal(existsSync(join(dirs.dataDir, sentinel)), true, sentinel);
    janitor(null);
    assert.equal(existsSync(failedLog), true, "a repeat sweep keeps failed handoff logs");
  });

  it("janitor hooks sweep runs at most once per ten minutes", () => {
    const now = Date.now() + 12 * 60 * 1000;
    const id = agent("closed");
    const path = file(`worker-${id}-hooks.json`, now - 20 * 60 * 1000);
    sweepDataDirFiles(now);
    assert.equal(existsSync(path), false);

    const secondId = agent("closed");
    const secondPath = file(`worker-${secondId}-hooks.json`, now - 20 * 60 * 1000);
    sweepDataDirFiles(now + 9 * 60 * 1000);
    assert.equal(existsSync(secondPath), true);
    sweepDataDirFiles(now + 10 * 60 * 1000);
    assert.equal(existsSync(secondPath), false);
  });

  it("janitor hooks sweep survives a failed directory read and a null snapshot", () => {
    const now = Date.now() + 40 * 60 * 1000;
    const backup = `${dirs.dataDir}-moved`;
    renameSync(dirs.dataDir, backup);
    try {
      assert.doesNotThrow(() => janitor(null));
      sweepDataDirFiles(now);
    } finally {
      renameSync(backup, dirs.dataDir);
    }
    const id = agent("closed");
    const path = file(`worker-${id}-hooks.json`, now - 20 * 60 * 1000);
    assert.doesNotThrow(() => sweepDataDirFiles(now + 11 * 60 * 1000));
    assert.equal(existsSync(path), false);
  });

  it("janitor hooks sweep survives a failed unlink and continues with later candidates", () => {
    const now = Date.now() + 80 * 60 * 1000;
    const failedId = agent("closed");
    const failedPath = file(`worker-${failedId}-hooks.json`, now - 20 * 60 * 1000);
    const completedId = handoff("completed");
    const completedPath = file(`lead-handoff-${completedId}.log`, now);
    const originalUnlink = fs.unlinkSync;
    fs.unlinkSync = (path, ...args) => {
      if (path === failedPath) throw new Error("injected unlink failure");
      return originalUnlink(path, ...args);
    };
    syncBuiltinESMExports();
    try {
      assert.doesNotThrow(() => sweepDataDirFiles(now));
    } finally {
      fs.unlinkSync = originalUnlink;
      syncBuiltinESMExports();
    }
    assert.equal(existsSync(failedPath), true);
    assert.equal(existsSync(completedPath), false);
  });
});
