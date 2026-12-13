import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { it } from "node:test";
import { scratchDirs, scratchGit } from "./helpers.mjs";

const dirs = scratchDirs();
process.env.HIVE_DATA_DIR = dirs.dataDir;
const { normalizeWritablePaths, writablePathsSchema } = await import("../dist/writablePaths.js");
const { storedLaunchOptions } = await import("../dist/spawn.js");

it("writable paths resolve symlinks and dot segments before deduplicating canonical directories", () => {
  const output = join(dirs.tmp, "output");
  const alias = join(dirs.tmp, "alias");
  mkdirSync(output);
  symlinkSync(output, alias);

  assert.deepEqual(normalizeWritablePaths(dirs.projectDir, true, [alias, `${output}/../output`]), [realpathSync(output)]);
  assert.deepEqual(writablePathsSchema.parse([output]), [output]);
  assert.equal(writablePathsSchema.safeParse([]).success, false);
});

it("writable paths reject invalid types, modes, roots, missing directories, files and symmetric boundary overlap", () => {
  const cwd = realpathSync(dirs.projectDir);
  const file = join(dirs.tmp, "file");
  writeFileSync(file, "file");

  assert.throws(() => normalizeWritablePaths(cwd, false, [dirs.tmp]), /read_only/);
  assert.throws(() => normalizeWritablePaths(cwd, true, []), /nonempty/);
  assert.throws(() => normalizeWritablePaths(cwd, true, ["relative"]), /absolute/);
  assert.throws(() => normalizeWritablePaths(cwd, true, [join(dirs.tmp, "missing")]), /existing directory/);
  assert.throws(() => normalizeWritablePaths(cwd, true, [file]), /existing directory/);
  assert.throws(() => normalizeWritablePaths(cwd, true, ["/"]), /filesystem root/);
  assert.throws(() => normalizeWritablePaths(cwd, true, [cwd]), /overlaps/);
  assert.throws(() => normalizeWritablePaths(cwd, true, [dirname(cwd)]), /overlaps/);

  const prefixSibling = `${cwd}-output`;
  mkdirSync(prefixSibling);
  assert.deepEqual(normalizeWritablePaths(cwd, true, [prefixSibling]), [realpathSync(prefixSibling)]);
});

it("writable paths reject a linked worktree's shared Git directory and its ancestors", () => {
  const root = mkdtempSync(join(tmpdir(), "hive-writable-paths-git-"));
  try {
    const repository = join(root, "repository");
    const worktree = join(root, "worktree");
    mkdirSync(repository);
    scratchGit(repository, "init", "-q");
    scratchGit(repository, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-q", "-m", "root");
    execFileSync("git", ["-C", repository, "worktree", "add", "--detach", "-q", worktree, "HEAD"]);
    const commonDir = realpathSync(join(repository, ".git"));

    assert.throws(() => normalizeWritablePaths(worktree, true, [commonDir]), /overlaps/);
    assert.throws(() => normalizeWritablePaths(worktree, true, [repository]), /overlaps/);
    assert.throws(() => normalizeWritablePaths(worktree, true, [root]), /overlaps/);
    const outside = join(root, "output");
    mkdirSync(outside);
    assert.deepEqual(normalizeWritablePaths(worktree, true, [outside]), [realpathSync(outside)]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("omitted writable paths keep legacy launch option JSON and malformed stored paths fail closed", () => {
  assert.deepEqual(storedLaunchOptions(null), { args: [], readOnly: false });
  assert.deepEqual(storedLaunchOptions('["--effort","medium"]'), { args: ["--effort", "medium"], readOnly: false });
  assert.deepEqual(storedLaunchOptions('{"args":["--effort","medium"],"read_only":true}'), {
    args: ["--effort", "medium"],
    readOnly: true,
  });
  assert.deepEqual(storedLaunchOptions('{"args":[],"read_only":true,"writable_paths":["/tmp/out"]}'), {
    args: [],
    readOnly: true,
    writablePaths: ["/tmp/out"],
  });
  for (const value of [
    '{"args":[],"read_only":true,"writable_paths":[]}',
    '{"args":[],"read_only":true,"writable_paths":[1]}',
  ]) {
    assert.throws(() => storedLaunchOptions(value), /Invalid stored worker launch options/);
  }
});
