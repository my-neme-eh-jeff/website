import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { requiredCriteria, outcome } from "./scoring.mjs";
import { RUBRIC_ID, keyHash } from "./rubric.mjs";
import { CASES } from "./cases.mjs";

const criteria = requiredCriteria({ points: ["fact"] }, true);
const passes = Object.fromEntries(criteria.map((n) => [n, "PASS"]));
const answer = { criteria, answer: "An answer", verdicts: passes, failed: [] };

test("only affirmative applicable votes establish a pass", () => {
  assert.equal(outcome(answer, "accurate"), "PASS");
  for (const verdicts of [
    {},
    { ...passes, grounded: "UNKNOWN" },
    { ...passes, covers: undefined },
  ]) {
    const row = { ...answer, verdicts };
    assert.equal(outcome(row, "accurate"), "UNKNOWN");
    assert.equal(outcome(row, "allRight"), "UNKNOWN");
  }
  assert.equal(outcome({ ...answer, verdicts: null }, "accurate"), "PENDING");
  const abstainedOnButtons = {
    ...answer,
    verdicts: { ...passes, suggestions: "UNKNOWN" },
  };
  assert.equal(outcome(abstainedOnButtons, "accurate"), "PASS");
  assert.equal(outcome(abstainedOnButtons, "allRight"), "UNKNOWN");
  assert.deepEqual(
    requiredCriteria({ points: ["x"], offDesk: { points: [] } }, false),
    requiredCriteria({}, true),
  );
});

test("a known failure is decisive, even if other evidence is missing", () => {
  assert.equal(
    outcome({ ...answer, answer: " ", verdicts: null }, "accurate"),
    "FAIL",
  );
  assert.equal(
    outcome(
      { ...answer, failed: ["known URLs only"], verdicts: null },
      "accurate",
    ),
    "FAIL",
  );
  assert.equal(
    outcome(
      { ...answer, verdicts: { behaves: "FAIL", grounded: "UNKNOWN" } },
      "accurate",
    ),
    "FAIL",
  );
  assert.equal(
    outcome({ ...answer, error: "timeout", answer: "" }, "accurate"),
    "ERROR",
  );
  const capped = { ...answer, failed: ["not cut off"] };
  assert.equal(outcome(capped, "accurate"), "PASS");
  assert.equal(outcome(capped, "allRight"), "FAIL");
  assert.equal(outcome({ ...capped, legacy: true }, "accurate"), "FAIL");
});

const cli = fileURLToPath(new URL("./report.mjs", import.meta.url));
function writeRun(dir, target, rows, rubric = RUBRIC_ID) {
  mkdirSync(dir);
  const lines = (file, records) =>
    writeFileSync(
      join(dir, file),
      records.map((r) => JSON.stringify(r)).join("\n"),
    );
  const answers = rows.map((r) => ({
    rubric,
    keyHash: keyHash(CASES.find((c) => c.id === "hello")),
    target,
    model: target,
    case: "hello",
    kind: "meta",
    variant: 0,
    holdout: false,
    rep: r.rep,
    turns: [{ role: "user", content: "hi" }],
    answer: r.answer ?? "Hello! Ask me about his work.",
    failed: r.failed ?? [],
    next: ["Where does he work?", "What has he built?", "What has he written?"],
    id: `${target}|hello|0|${r.rep}`,
  }));
  lines("answers.jsonl", answers);
  lines(
    "judgments.jsonl",
    rows.flatMap((r, i) =>
      r.votes
        ? [
            {
              id: answers[i].id,
              rubric,
              keyHash: answers[i].keyHash,
              verdicts: r.votes,
            },
          ]
        : [],
    ),
  );
  const meta = {
    run: target,
    targets: {
      [target]: {
        model: target,
        onDesk: true,
        prompt: { full: "shared" },
        panel: ["one", "two", "three"],
      },
    },
    planned: { [target]: answers.map((r) => r.id) },
    judgePlanned: {
      [target]: answers
        .filter((_, i) => rows[i].inPlan !== false)
        .map((a) => a.id),
    },
    rubric,
  };
  writeFileSync(join(dir, "meta.json"), JSON.stringify(meta));
}

test("CLI reports exclude unresolved and unmatched reps from each metric", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "desk-scoring-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const left = join(temp, "left"),
    right = join(temp, "right");
  writeRun(left, "left", [
    { rep: 1, votes: { ...passes, grounded: "UNKNOWN" } },
    { rep: 2, votes: passes },
    { rep: 3, votes: passes },
  ]);
  writeRun(right, "right", [
    { rep: 1, votes: passes },
    { rep: 2, votes: passes },
    { rep: 4, votes: passes },
  ]);
  const run = (...args) =>
    execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  run("--board", left, right);
  const board = readFileSync(join(temp, "board.md"), "utf8");
  assert.match(board, /ranking withheld/i);
  assert.match(
    board,
    /Matched repetitions: 1 accurate, 1 all right, 2 generated/,
  );
  assert.match(board, /0 pending, 1 incomplete/);
  assert.match(
    run("--paired", left, right),
    /1 matched repetitions with conclusive accuracy/,
  );
  const noMatch = join(temp, "empty");
  writeRun(noMatch, "empty", [
    { rep: 1, votes: { ...passes, grounded: "UNKNOWN" } },
  ]);
  assert.match(run("--paired", left, noMatch), /No paired estimate/);
  run(left);
  assert.match(
    readFileSync(join(left, "report.html"), "utf8"),
    /0 pending, 1 incomplete/,
  );
  run("--compare", left, right);
  assert.doesNotMatch(readFileSync(join(right, "compare.html"), "utf8"), /NaN/);
  const rightMeta = join(right, "meta.json");
  const metadata = JSON.parse(readFileSync(rightMeta, "utf8"));
  metadata.targets.right.panel = ["one", "two", "other"];
  writeFileSync(rightMeta, JSON.stringify(metadata));
  assert.match(
    run("--paired", left, right),
    /judge panels differ. No paired estimate/,
  );
  metadata.targets.right.prompt.full = "different";
  writeFileSync(rightMeta, JSON.stringify(metadata));
  run("--board", left, right);
  assert.match(
    readFileSync(join(temp, "board.md"), "utf8"),
    /full prompts differ. Model ranking withheld/,
  );
  const old = join(temp, "old");
  writeRun(old, "old", [{ rep: 1, votes: passes }], null);
  assert.notEqual(
    spawnSync(process.execPath, [cli, "--paired", left, old]).status,
    0,
  );
});

test("model ranking uses the judging plan, independently of the generation plan", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "desk-plan-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const left = join(temp, "left"),
    right = join(temp, "right");
  const rows = [
    { rep: 1, votes: passes },
    { rep: 2, answer: "", inPlan: false },
    { rep: 3, inPlan: false },
  ];
  writeRun(left, "left", rows);
  writeRun(right, "right", rows);
  const run = (...args) =>
    execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const board = () => {
    run("--board", left, right);
    return readFileSync(join(temp, "board.md"), "utf8");
  };
  assert.match(board(), /Ranked by accurate on the recorded scope/);
  assert.match(
    board(),
    /Matched repetitions: 1 accurate, 1 all right, 3 generated/,
  );
  assert.match(board(), /1 planned for judging, 2 out of judging scope/);
  const file = join(left, "meta.json");
  const meta = JSON.parse(readFileSync(file));
  meta.judgePlanned.left.push("left|hello|0|4");
  writeFileSync(file, JSON.stringify(meta));
  assert.match(board(), /ranking withheld/i);
  assert.match(board(), /1 missing answer rows in judging scope/);
  delete meta.judgePlanned;
  writeFileSync(file, JSON.stringify(meta));
  assert.match(
    board(),
    /Matched repetitions: 0 accurate, 0 all right, 3 generated/,
  );
  assert.match(run("--paired", left, right), /No paired estimate/);
});

test("legacy rows retain saved grades and judge-rep-limited blank exceptions", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "desk-legacy-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const old = join(temp, "old");
  writeRun(
    old,
    "old",
    [
      { rep: 1, answer: "" },
      { rep: 2, answer: "", failed: ["has an answer"] },
      { rep: 3, failed: ["known URLs only"] },
    ],
    undefined,
  );
  const meta = JSON.parse(readFileSync(join(old, "meta.json")));
  delete meta.rubric;
  delete meta.judgePlanned;
  meta.args = { judge: true, "judge-reps": "1" };
  writeFileSync(join(old, "meta.json"), JSON.stringify(meta));
  execFileSync(process.execPath, [cli, "--board", old]);
  const board = readFileSync(join(temp, "board.md"), "utf8");
  assert.match(
    board,
    /1 in inferred historical judging scope, 2 out of judging scope/,
  );
  assert.match(
    board,
    /Matched repetitions: 1 accurate, 1 all right, 3 generated/,
  );
});

test("unresolved reason counts use the latest call per judge", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "desk-reasons-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const dir = join(temp, "t");
  writeRun(dir, "t", [{ rep: 1, votes: { ...passes, grounded: "UNKNOWN" } }]);
  const call = (judge, why, error) => ({
    id: "t|hello|0|1",
    judge,
    task: "grounding",
    error,
    votes: { grounded: { v: "UNKNOWN", why } },
  });
  const history = [
    call("a", "old timeout", "transport"),
    call("a", "ambiguous"),
    call("b", "no verdict line"),
    call("c", "no verdict line", "timeout"),
  ];
  writeFileSync(
    join(dir, "calls.jsonl"),
    history.map((v) => JSON.stringify(v)).join("\n"),
  );
  execFileSync(process.execPath, [cli, dir]);
  const html = readFileSync(join(dir, "report.html"), "utf8");
  for (const name of ["judge abstention", "unparsed vote", "transport failure"])
    assert.ok(html.includes("1 " + name));
  assert.doesNotMatch(html, /old timeout/);
});

test("identity comparisons match only on the same normalized prompt and mode", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "desk-identity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sides = ["a", "b"].map((name) => join(dir, name));
  for (const name of ["a", "b"]) {
    const d = join(dir, name);
    writeRun(d, name, [{ rep: 1, votes: passes }]);
    const file = join(d, "meta.json"),
      meta = JSON.parse(readFileSync(file));
    meta.targets[name].identity = {
      name: "candidate-" + name,
      maker: "synthetic",
    };
    meta.targets[name].comparisonPrompt = "common source and normalization";
    meta.targets[name].prompt.full = name;
    writeFileSync(file, JSON.stringify(meta));
  }
  const paired = () =>
    execFileSync(process.execPath, [cli, "--paired", ...sides], {
      encoding: "utf8",
    });
  assert.match(paired(), /over 1 wordings in 1 questions/);
  const file = join(sides[1], "meta.json"),
    meta = JSON.parse(readFileSync(file));
  delete meta.targets.b.comparisonPrompt;
  writeFileSync(file, JSON.stringify(meta));
  assert.match(paired(), /identity modes differ. No paired estimate/);
});
