import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { judge, majority, retryableVote, votes } from "./judges.mjs";
import { panelFor } from "./models.mjs";
import { FORM } from "./checks.mjs";
import { KNOWN_HREFS } from "../src/content/chat.ts";

test("an abstaining panel cannot resolve a criterion with a single vote", () => {
  assert.equal(majority(["PASS", "UNKNOWN", "UNKNOWN"]), "UNKNOWN");
  assert.equal(majority(["FAIL", "UNKNOWN", "UNKNOWN"]), "UNKNOWN");
  assert.equal(majority(["FAIL", "FAIL", "PASS"]), "FAIL");
});

test("a repair keeps explicit abstentions and replaces a missing sibling verdict", async () => {
  const panel = panelFor("google");
  const names = ["grounded", "suggestions"];
  const cached = {
    task: "grounding",
    votes: votes("grounded: UNKNOWN — no verdict line", names),
  };
  assert.equal(retryableVote(cached, "grounded"), false);
  assert.equal(retryableVote(cached, "suggestions"), true);
  const key = (j) => `grounding|${j.provider}:${j.model}`;
  const calls = [];
  const previous = { behaves: "PASS", "in-role": "PASS", covers: "PASS" };
  const settled = {
    task: "grounding",
    votes: votes("grounded: UNKNOWN\nsuggestions: PASS", names),
  };
  const result = await judge(
    { id: "fixture", turns: [], answer: "Fixture", next: [] },
    { points: ["fact"] },
    { onDesk: true, prompt: "Facts" },
    panel,
    (c) => calls.push(c),
    {
      previous,
      priorCalls: new Map([
        [key(panel[0]), cached],
        [key(panel[1]), settled],
        [key(panel[2]), settled],
      ]),
      send: async () => ({ text: "grounded: PASS\nsuggestions: PASS", usd: 0 }),
    },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].votes.grounded, cached.votes.grounded);
  assert.deepEqual(result.verdicts, {
    ...previous,
    grounded: "UNKNOWN",
    suggestions: "PASS",
  });
});

test("a budget stop aborts judging before an aggregate verdict is recorded", async () => {
  const stopped = Object.assign(new Error("Spend guard blocked"), {
    budgetStop: true,
  });
  await assert.rejects(
    judge(
      { id: "fixture", turns: [], answer: "Fixture", next: [] },
      {},
      { onDesk: true, prompt: "Facts" },
      panelFor("google"),
      () => assert.fail("No paid receipt"),
      {
        send: async () => {
          throw stopped;
        },
      },
    ),
    (err) => err === stopped,
  );
});

test("repair reuses decisive judge votes, skips settled tasks and preserves other verdicts", async () => {
  const panel = panelFor("google", "alibaba");
  assert.deepEqual(panel, panelFor("google"));
  assert.deepEqual(panel, panelFor("alibaba"));
  const priorCalls = new Map([
    [
      `grounding|${panel[0].provider}:${panel[0].model}`,
      { votes: { grounded: { v: "PASS" } } },
    ],
  ]);
  const previous = {
    grounded: "UNKNOWN",
    suggestions: "FAIL",
    behaves: "PASS",
    "in-role": "PASS",
    covers: "PASS",
  };
  const calls = [];
  const result = await judge(
    { id: "r", turns: [], answer: "An answer.", next: [] },
    { points: ["a fact"] },
    { onDesk: true, prompt: "Facts" },
    panel,
    (call) => calls.push(call),
    {
      previous,
      priorCalls,
      send: async (j) => {
        assert.equal(j.model, panel[1].model);
        return { text: "grounded: PASS\nsuggestions: PASS", usd: 0 };
      },
    },
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(result.verdicts, { ...previous, grounded: "PASS" });
});

test("URL checks accept DNS case and preserve case-sensitive paths", () => {
  const u = new URL(
    [...KNOWN_HREFS].find(
      (s) =>
        s.startsWith("https://") &&
        new URL(s).pathname.length > 2 &&
        /[a-z]/.test(new URL(s).pathname),
    ),
  );
  const ok = FORM.find(([n]) => n === "known URLs only")[1];
  assert.ok(
    ok({ answer: u.href.replace(u.hostname, u.hostname.toUpperCase()) }),
  );
  assert.equal(
    ok({ answer: u.href.replace(u.pathname, u.pathname.toUpperCase()) }),
    false,
  );
});

test("fresh-only generation and judge-only resume use the normal runner without outbound calls", (t) => {
  const out = mkdtempSync(join(tmpdir(), "desk-run-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const mock = join(out, "mock.mjs"),
    log = join(out, "requests");
  writeFileSync(log, "");
  writeFileSync(
    mock,
    `import { appendFileSync } from 'node:fs';
    globalThis.fetch = async (url,opt) => {
      if (url !== 'http://127.0.0.1:11434/api/chat') throw Error('Unexpected request');
      appendFileSync(process.env.TEST_REQUESTS,'generation\\n');
      return new Response(JSON.stringify({message:{content:'An answer.'},done:true,done_reason:'stop'})+'\\n');
    };`,
  );
  const env = { ...process.env, EVAL_OUT: out, TEST_REQUESTS: log };
  const run = (...args) =>
    execFileSync(
      process.execPath,
      [
        "--import",
        mock,
        fileURLToPath(new URL("./run.mjs", import.meta.url)),
        ...args,
      ],
      { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  const base = [
    "--reps",
    "1",
    "--target",
    "desk:qwen-fixture",
    "--set",
    "fresh",
  ];
  assert.throws(
    () => run("--judge-only", "--resume", "missing", ...base),
    /without saved metadata/,
  );
  run("--run", "fixture", ...base);
  const read = (name) => readFileSync(join(out, "fixture", name), "utf8");
  const rows = read("answers.jsonl").trim().split("\n").map(JSON.parse);
  assert.equal(rows.length, 4);
  assert.ok(rows.every((r) => r.holdout && r.fresh));
  const meta = JSON.parse(read("meta.json"));
  assert.equal(meta.planned["desk:qwen-fixture"].length, 4);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 5);
  const judgments = rows.map((r) => ({
    id: r.id,
    rubric: meta.rubric,
    keyHash: r.keyHash,
    verdicts: { grounded: "UNKNOWN" },
  }));
  writeFileSync(
    join(out, "fixture", "judgments.jsonl"),
    judgments.map((r) => JSON.stringify(r)).join("\n") + "\n",
  );
  assert.match(
    run("--judge-only", "--resume", "fixture", ...base),
    /judging 0 answers/,
  );
  assert.match(
    run(
      "--judge-only",
      "--resume",
      "fixture",
      "--retry-incomplete",
      "--cases",
      "never",
      ...base,
    ),
    /judging 0 answers/,
  );
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 5);
});
