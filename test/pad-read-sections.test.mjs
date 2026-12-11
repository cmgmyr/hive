import assert from "node:assert/strict";
import { after, before, it } from "node:test";
import { McpClient, isolateTmux, scratchDirs } from "./helpers.mjs";

const { cleanup } = isolateTmux("the pad-read-sections tests");
after(() => cleanup());
const dirs = scratchDirs();
let mcp;
let sequence = 0;
before(async () => {
  mcp = new McpClient({ cwd: dirs.projectDir, dataDir: dirs.dataDir });
  await mcp.start();
});
after(async () => { await mcp.close(); });
const write = (content) => mcp.call("pad_write", { name: `sections-${++sequence}`, content });

it("heading index omits 150k characters of content and default reads remain uncapped", async () => {
  const content = `# Start\n${"a".repeat(150_000)}\n# End\nend`;
  const pad = await write(content);
  const normal = await mcp.call("pad_read", { pad_id: pad.pad_id });
  const disabled = await mcp.call("pad_read", { pad_id: pad.pad_id, headings: false });
  assert.deepEqual(disabled, normal);
  assert.equal(normal.content, content);
  assert.deepEqual(Object.keys(normal).sort(), ["content", "name", "pad_id", "revision", "tags", "updated_at", "updated_by"]);
  const index = await mcp.call("pad_read", { pad_id: pad.pad_id, headings: true });
  assert.equal("content" in index, false);
  assert.equal(index.total_length, content.length);
  assert.equal(index.sections.length, 2);
  assert.ok(JSON.stringify(index).length < 1000);
  assert.equal(index.revision, normal.revision);
});

it("markdown sections include descendants and offsets preserve emoji and CRLF exactly", async () => {
  const content = "intro 😀\r\n# Parent 😀\r\none\r\n## Child\r\ntwo\r\n# Next\r\nlast";
  const pad = await write(content);
  const index = await mcp.call("pad_read", { pad_id: pad.pad_id, headings: true });
  assert.deepEqual(index.sections, [
    { heading: "# Parent 😀", offset: content.indexOf("# Parent"), end_offset: content.indexOf("# Next") },
    { heading: "## Child", offset: content.indexOf("## Child"), end_offset: content.indexOf("# Next") },
    { heading: "# Next", offset: content.indexOf("# Next"), end_offset: content.length },
  ]);
  for (const entry of index.sections) {
    const read = await mcp.call("pad_read", { pad_id: pad.pad_id, section: `  ${entry.heading}  ` });
    assert.equal(read.content, content.slice(entry.offset, entry.end_offset));
    assert.equal(read.offset, entry.offset);
    assert.equal(read.end_offset, entry.end_offset);
    assert.equal(read.section, entry.heading);
    const range = await mcp.call("pad_read", { pad_id: pad.pad_id, offset: entry.offset, limit: entry.end_offset - entry.offset });
    assert.equal(read.content, range.content);
  }
});

it("ALL-CAPS headings reject indentation, mixed case and overlong lines without requiring blank neighbors", async () => {
  const content = ["OBJECTIVE", "", "body", "", "STEPS / PHASE-2:", "", "  INDENTED", "", "Mixed Case", "", "A".repeat(121), "", "x", "NO BLANK NEIGHBOR", "x", "", "\tINDENTED TOO", ""].join("\n");
  const pad = await write(content);
  const index = await mcp.call("pad_read", { pad_id: pad.pad_id, headings: true });
  assert.deepEqual(index.sections.map((s) => s.heading), ["OBJECTIVE", "STEPS / PHASE-2:", "NO BLANK NEIGHBOR"]);
  const section = await mcp.call("pad_read", { pad_id: pad.pad_id, section: "OBJECTIVE" });
  assert.equal(section.content, "OBJECTIVE\n\nbody\n\n");
});

it(">>> blocks index titles after separators, skip prose and end before ordinary text", async () => {
  const content = ">>> =====\n>>> FIRST TITLE\n>>> PROSE IS NOT A HEADING\n>>>\n>>> -----\n>>> Second title\n>>> body\nordinary tail\n\n>>> Third title\n>>> text";
  const pad = await write(content);
  const index = await mcp.call("pad_read", { pad_id: pad.pad_id, headings: true });
  assert.deepEqual(index.sections.map((s) => s.heading), [">>> FIRST TITLE", ">>> Second title", ">>> Third title"]);
  const section = await mcp.call("pad_read", { pad_id: pad.pad_id, section: ">>> Second title" });
  assert.equal(section.content, ">>> Second title\n>>> body\n");
  assert.equal(index.sections[1].end_offset, content.indexOf("ordinary tail"));
});

it("backtick and tilde fenced code suppress all heading forms until a valid closing fence", async () => {
  const content = ["# Visible", "```js", "# Hidden", "", "CAPS HIDDEN", "", ">>> Hidden title", "``", "## Still hidden", "```", "~~~", "# Also hidden", "```", "# Still tilde hidden", "~~~~", "# Last", "````", "# Unclosed hidden"].join("\n");
  const pad = await write(content);
  const index = await mcp.call("pad_read", { pad_id: pad.pad_id, headings: true });
  assert.deepEqual(index.sections.map((s) => s.heading), ["# Visible", "# Last"]);
});

it("duplicate exact headings error and their index bounds select each occurrence", async () => {
  const content = "CLAIMS\n\nfirst\n\nCLAIMS\n\nsecond";
  const pad = await write(content);
  await assert.rejects(mcp.call("pad_read", { pad_id: pad.pad_id, section: "CLAIMS" }), /matches 2 headings.*headings=true.*offset\/limit/);
  for (const section of ["claims", "CLAIM", "missing", ""]) {
    await assert.rejects(mcp.call("pad_read", { pad_id: pad.pad_id, section }), /No section matches.*headings=true/);
  }
  const index = await mcp.call("pad_read", { pad_id: pad.pad_id, headings: true });
  assert.equal(index.sections.length, 2);
  const parts = [];
  for (const entry of index.sections) {
    parts.push((await mcp.call("pad_read", { pad_id: pad.pad_id, offset: entry.offset, limit: entry.end_offset - entry.offset })).content);
  }
  assert.deepEqual(parts, ["CLAIMS\n\nfirst\n\n", "CLAIMS\n\nsecond"]);
});

it("heading index returns no sections for empty pads and ordinary prose", async () => {
  for (const content of ["", "ordinary prose\nwithout headings"]) {
    const pad = await write(content);
    const read = await mcp.call("pad_read", { pad_id: pad.pad_id, headings: true });
    assert.deepEqual(read.sections, []);
    assert.equal(read.total_length, content.length);
  }
});

it("section modes reject mixed coordinates and unknown keys while headings=false permits ranges", async () => {
  const pad = await write("# Heading\nbody");
  for (const args of [
    { headings: true, section: "# Heading" },
    { headings: true, offset: 0 }, { headings: true, limit: 0 },
    { section: "# Heading", offset: 0 }, { section: "# Heading", limit: 0 },
  ]) {
    await assert.rejects(mcp.call("pad_read", { pad_id: pad.pad_id, ...args }), /mutually exclusive|cannot combine/);
  }
  await assert.rejects(mcp.call("pad_read", { pad_id: pad.pad_id, headings: true, typo: true }), /typo/);
  const read = await mcp.call("pad_read", { pad_id: pad.pad_id, headings: false, offset: 0, limit: 3 });
  assert.equal(read.content, "# H");
});

it("plan headings retain lowercase parenthetical and dash tails without adjacent blank lines", async () => {
  const headings = [
    "REVISION SUMMARY - 2026-12-10 (planning worker)",
    "PLAN - move files into object storage.",
    "OBJECTIVE (lead)",
    "OUT OF SCOPE (lead)",
    "REQUEST ASSUMPTIONS (lead) - the planner confirms each item",
    "SOURCES FOR THE PLANNER",
    "GLOBAL CONSTRAINTS (verbatim values and prohibitions)",
    "CLAIMS",
  ];
  const content = headings.map((heading) => `${heading}\r\nBody text 😀`).join("\r\n");
  const pad = await write(content);
  const index = await mcp.call("pad_read", { pad_id: pad.pad_id, headings: true });
  assert.deepEqual(index.sections.map((entry) => entry.heading), headings);
  for (let i = 0; i < headings.length; i++) {
    const read = await mcp.call("pad_read", { pad_id: pad.pad_id, section: headings[i] });
    const expectedEnd = i + 1 < headings.length ? content.indexOf(headings[i + 1]) : content.length;
    assert.equal(read.offset, content.indexOf(headings[i]));
    assert.equal(read.end_offset, expectedEnd);
    assert.equal(read.content, `${headings[i]}\r\nBody text 😀${i + 1 < headings.length ? "\r\n" : ""}`);
  }
  const negatives = await write("AB (lead)\nMixed CASE - tail\n  OBJECTIVE (lead)\n" + "A".repeat(120) + " - tail");
  assert.deepEqual((await mcp.call("pad_read", { pad_id: negatives.pad_id, headings: true })).sections, []);
});
