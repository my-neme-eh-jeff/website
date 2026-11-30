import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { samplePairs, reviewHtml, compareLabels } from "./calibrate.mjs";
import { wordings } from "./cases.mjs";
import {
  comparisonPromptHash,
  deskPromptForIdentity,
  promptHashes,
} from "./targets.mjs";
import { RUBRIC_ID } from "./rubric.mjs";
import { SYSTEM_PROMPT } from "../src/content/chat.ts";

const prompt =
  "Test policy.\nFacts:\nThe public portfolio describes two projects.";
const frozenKeys = {
  prompt: promptHashes(prompt).full,
  wordings: wordings().map((w) => ({
    case: w.case.id,
    variant: w.variant,
    turns: w.turns,
    points: ["The frozen fact"],
    cover: 1,
  })),
};
const opts = { count: 3, prompt, seed: "review", frozenKeys };
function arm(target) {
  const words = wordings().filter((w) =>
    ["hello", "jee", "autoscaler"].includes(w.case.id),
  );
  const rows = words.flatMap((w) =>
    [1, 2].map((rep) => ({
      id: [target, w.case.id, w.variant, rep].join("|"),
      target,
      case: w.case.id,
      variant: w.variant,
      rep,
      turns: w.turns,
      answer: "A synthetic reply.</script><img onerror='alert(1)'>",
      next: ["Sample suggestion?"],
      failed: ["SECRET_CHECK"],
      verdicts: { grounded: "SECRET_VOTE" },
      raw: "SECRET_RAW",
    })),
  );
  return {
    dir: target,
    target,
    session: { boot: "boot-1", service: ["InvocationID=1"], version: "v1" },
    rows,
    meta: {
      run: target,
      targets: {
        [target]: {
          onDesk: true,
          prompt: promptHashes(prompt),
          settings: { think: false },
        },
      },
    },
  };
}
test("seeded sample includes agreements and matches synthetic wording and repetition", () => {
  const left = arm("MODEL_A"),
    right = arm("MODEL_B");
  const { review, mapping } = samplePairs(left, right, opts);
  assert.deepEqual(
    samplePairs(left, { ...right, rows: [...right.rows].reverse() }, opts)
      .mapping,
    mapping,
  );
  assert.equal(review.items.length, 6);
  assert.equal(new Set(mapping.sources.map((x) => x.case)).size, 3);
  for (const pair of Map.groupBy(mapping.sources, (o) => o.case).values()) {
    assert.equal(pair.length, 2);
    assert.equal(pair[0].variant, pair[1].variant);
    assert.equal(pair[0].rep, pair[1].rep);
  }
  assert.equal(review.facts, "The public portfolio describes two projects.");
  assert.deepEqual(
    review.items.map((x) => x.id),
    mapping.sources.map((x) => x.id),
  );
  const html = reviewHtml(review);
  assert.doesNotMatch(
    html,
    /MODEL_A|MODEL_B|SECRET_CHECK|SECRET_VOTE|SECRET_RAW|<img onerror/i,
  );
  assert.match(html, /\\u003c\/script>/);
});

test("only comparable rows with frozen source facts and matched sessions enter review", () => {
  const left = arm("left"),
    right = arm("right");
  assert.throws(
    () => samplePairs(left, right, { ...opts, prompt: prompt + "x" }),
    /prompt hash/,
  );
  assert.throws(
    () => samplePairs(left, { ...right, session: null }, opts),
    /snapshots/,
  );
  assert.throws(
    () =>
      samplePairs(
        left,
        { ...right, session: { ...right.session, boot: "other" } },
        opts,
      ),
    /differ on boot/,
  );
  assert.throws(
    () =>
      samplePairs(
        left,
        { ...right, rows: right.rows.map((r) => ({ ...r, rep: 7 })) },
        opts,
      ),
    /only 0/,
  );
  assert.throws(
    () =>
      samplePairs(
        left,
        {
          ...right,
          rows: right.rows.map((r) => ({
            ...r,
            turns: [{ role: "user", content: "Unknown wording" }],
          })),
        },
        opts,
      ),
    /synthetic suite/,
  );
});

test("candidate-mode arms must both match the frozen prompt and identity mode", () => {
  const left = arm("candidate-a"),
    right = arm("candidate-b");
  for (const a of [left, right]) {
    a.meta.rubric = RUBRIC_ID;
    const target = a.meta.targets[a.target];
    target.identity = { name: a.target, maker: "Fixture lab" };
    target.prompt = promptHashes(
      deskPromptForIdentity(SYSTEM_PROMPT, target.identity),
    );
    target.comparisonPrompt = comparisonPromptHash(SYSTEM_PROMPT);
  }
  const options = { count: 1, seed: "candidate", prompt: SYSTEM_PROMPT };
  assert.equal(samplePairs(left, right, options).review.items.length, 2);
  const target = right.meta.targets[right.target];
  target.comparisonPrompt = "different";
  assert.throws(
    () => samplePairs(left, right, options),
    /comparison prompt mismatch/,
  );
  delete target.identity;
  assert.throws(
    () => samplePairs(left, right, options),
    /different identity modes/,
  );
});

test("the body page contains no reference key or suggestions, and the second page requires matching completed body labels", async () => {
  const { review, mapping } = samplePairs(arm("left"), arm("right"), {
    ...opts,
    count: 1,
  });
  const pages = [reviewHtml(review), reviewHtml(review, "suggestions")];
  assert.doesNotMatch(pages[0], /Sample suggestion\?|The frozen fact/);
  const render = (html) => {
    const source = html.match(/<script>([^]*?)<\/script>/)[1],
      elements = new Map();
    const el = () => ({
      children: [],
      hidden: true,
      append(...x) {
        this.children.push(...x);
      },
      replaceChildren() {
        this.children = [];
      },
      focus() {},
    });
    const get = (id) => {
      if (!elements.has(id)) elements.set(id, el());
      return elements.get(id);
    };
    get("data").textContent = html.match(/id="data">([^]*?)<\/script>/)[1];
    const storage = new Map();
    runInNewContext(source, {
      document: { getElementById: get, createElement: el },
      localStorage: {
        getItem: (k) => storage.get(k),
        setItem: (k, v) => storage.set(k, v),
      },
    });
    return { get, saved: () => JSON.parse([...storage.values()][0]) };
  };
  const body = render(pages[0]);
  assert.equal(body.get("sheet").hidden, false);
  assert.equal(body.get("export").disabled, true);
  for (const i of [0, 1]) {
    if (i) body.get("next").onclick();
    for (const f of body.get("ratings").children)
      f.children[1].children[0].onchange();
  }
  assert.equal(body.get("export").disabled, false);
  const saved = body.saved();
  assert.equal(saved.stage, "body");
  const follow = render(pages[1]);
  assert.equal(follow.get("sheet").hidden, true);
  async function select(labels) {
    follow.get("file").files = [{ text: async () => JSON.stringify(labels) }];
    await follow.get("file").onchange();
  }
  await select({ ...saved, pack: "wrong-pack" });
  assert.equal(follow.get("sheet").hidden, true);
  await select({ ...saved, ratings: {} });
  assert.equal(follow.get("sheet").hidden, true);
  await select(saved);
  assert.equal(follow.get("sheet").hidden, false);
  assert.equal(follow.get("questions").textContent, "Sample suggestion?");
  assert.equal(follow.get("ratings").children.length, 1);
  follow.get("flag").checked = true;
  follow.get("flag").onchange();
  assert.equal(
    follow.saved().ratings[mapping.sources[0].id].defectiveKey,
    true,
  );
  assert.equal(follow.saved().ratings[mapping.sources[0].id].grounded, "PASS");
  assert.equal(follow.saved().stage, "suggestions");
});

test("historical packs require matching frozen keys and apply current wording corrections", () => {
  const left = arm("left"),
    right = arm("right");
  assert.throws(
    () => samplePairs(left, right, { ...opts, frozenKeys: null }),
    /need wording keys/,
  );
  assert.throws(
    () =>
      samplePairs(left, right, {
        ...opts,
        frozenKeys: { ...frozenKeys, prompt: "another" },
      }),
    /Frozen wording keys/,
  );
  for (const run of [left, right])
    run.rows = run.rows.filter((r) => r.case === "jee" && r.variant === 1);
  const { review, mapping } = samplePairs(left, right, { ...opts, count: 1 });
  assert.match(review.items[0].reference.expect, /self-taught/);
  assert.equal(mapping.sources[0].coverageComparable, false);
});

test("unblinding compares aligned conclusive votes and reports all exclusions", () => {
  const { mapping } = samplePairs(arm("left"), arm("right"), opts);
  const labels = {
    pack: mapping.pack,
    rubric: mapping.rubric,
    stage: "suggestions",
    ratings: {},
  };
  const grades = new Map();
  for (const [i, src] of mapping.sources.entries()) {
    labels.ratings[src.id] = {
      grounded: "PASS",
      covers: "PASS",
      responds: "PASS",
      suggestions: "FAIL",
    };
    if (i === 0) continue;
    grades.set(JSON.stringify([src.run, src.row]), {
      rubric: i === 1 ? "someone-elses-key" : null,
      verdicts: {
        grounded: i === 2 ? "FAIL" : i === 3 ? "UNKNOWN" : "PASS",
        covers: "PASS",
      },
    });
  }
  const r = compareLabels(mapping, labels, grades);
  assert.deepEqual(r.summary.grounded, {
    agree: 2,
    disagree: 1,
    unknown: 1,
    missingGrade: 1,
    differentRubric: 1,
    noMatchingKey: 0,
    flaggedKey: 0,
    humanFails: 0,
    descriptiveOnly: true,
  });
  assert.deepEqual(
    r.disagreements.map((x) => x.field),
    ["grounded"],
  );
  labels.ratings[mapping.sources[0].id].defectiveKey = true;
  labels.ratings[mapping.sources[0].id].identified = true;
  const flagged = compareLabels(mapping, labels, grades);
  assert.equal(flagged.summary.covers.flaggedKey, 2);
  assert.equal(flagged.flaggedKeys.length, 1);
  assert.ok(
    flagged.answersWithPotentialIdentityCues.includes(mapping.sources[0].id),
  );
  delete labels.ratings[mapping.sources[0].id].responds;
  assert.throws(
    () => compareLabels(mapping, labels, grades),
    /Finish all blinded ratings/,
  );
  assert.throws(
    () => compareLabels(mapping, { ...labels, pack: "foreign" }, grades),
    /different packs/,
  );
});
