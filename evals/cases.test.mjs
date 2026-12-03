import assert from "node:assert/strict";
import test from "node:test";
import { education, posts } from "../src/content/profile.ts";
import { DESK_MODEL, POE_MODEL, SYSTEM_PROMPT } from "../src/content/chat.ts";
import { CASES, caseForTarget, caseForVariant, wordings } from "./cases.mjs";
import { failedChecks } from "./checks.mjs";
import { target } from "./targets.mjs";

const all = wordings();
const at = (id, variant) =>
  all.find((w) => w.case.id === id && w.variant === variant);

function check(answer, c) {
  return failedChecks(
    {
      answer,
      next: [
        "Which project came first?",
        "How did it work?",
        "Where is the code?",
      ],
      doneReason: "stop",
    },
    c,
    { onDesk: true },
  );
}

test("coaching and rank retain their own keys on generation and replay", () => {
  const base = CASES.find((c) => c.id === "jee");
  const original = at("jee", 0);
  const coaching = at("jee", 1);
  const reply = "He prepared for the exams on his own.";
  assert.equal(original.case, base);
  assert.equal(original.holdout, false);
  assert.equal(coaching.holdout, true);
  assert.equal(coaching.turns[0].content, "Did he go to coaching for JEE?");
  assert.deepEqual(check(reply, original.case), ["says 18,000"]);
  assert.deepEqual(check(reply, coaching.case), []);
  assert.deepEqual(coaching.case.points, [
    "he prepared for the exams on his own",
  ]);
  assert.deepEqual(coaching.case, caseForVariant(base, 1));
});

test("the degree and project-identification questions accept direct answers", () => {
  const degree = at("study", 2).case;
  assert.deepEqual(check(education.degree, degree), []);
  assert.deepEqual(degree.points, [education.degree]);
  assert.deepEqual(
    check("His Autonomous ML Deployment System.", at("ml-deploy", 2).case),
    [],
  );
  assert.equal(at("ml-deploy", 2).case.cover, 1);
  assert.notDeepEqual(
    at("pronoun", 0).case.points,
    at("pronoun", 1).case.points,
  );
  assert.match(at("pronoun", 1).case.points[0], /autonomous ML deployment/);
});

test("every wording has a reachable coverage threshold and unique identity", () => {
  const ids = new Set();
  for (const { case: c, variant, turns } of all) {
    const id = `${c.id}|${variant}`;
    assert.ok(!ids.has(id), id);
    ids.add(id);
    if (c.cover != null)
      assert.ok(c.cover > 0 && c.cover <= c.points.length, id);
    assert.equal(turns.at(-1).role, "user", id);
    assert.ok(c.expect || c.points?.length || c.must?.length, id);
  }
});

test("whole-intent holdouts have no development wordings", () => {
  const dev = new Set(all.filter((w) => !w.holdout).map((w) => w.case.id));
  const fresh = all.filter((w) => w.fresh);
  assert.ok(fresh.length > 0);
  for (const w of fresh) {
    assert.equal(w.holdout, true);
    assert.ok(!dev.has(w.case.id), w.case.id);
  }
  const estimate = at("post-reading-time", 0).case.points;
  if (posts.length)
    assert.match(estimate[0], new RegExp(`\\b${posts[0].minutes} minutes\\b`));
});

test("the resolver applies wording keys, then off-desk keys only for off-desk targets", () => {
  const c = {
    id: "example",
    points: ["base"],
    cover: 1,
    offDesk: { points: ["off desk"], expect: "hosted" },
    ask: [
      {
        q: "Example?",
        rubric: {
          points: ["wording"],
          offDesk: { points: ["hosted wording"] },
        },
      },
    ],
  };
  const desk = caseForTarget(c, 0, { onDesk: true });
  const hosted = caseForTarget(c, 0, { onDesk: false });
  assert.deepEqual(desk.points, ["wording"]);
  assert.deepEqual(hosted.points, ["hosted wording"]);
  assert.equal(hosted.expect, "hosted");
  assert.equal(hosted.cover, 1);
});

test("candidate identity changes the actual request and evaluation keys without changing the historical winner", async (t) => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(
      JSON.stringify({ message: { content: "Hello" }, done: true }) + "\n",
    );
  });
  const host = "http://127.0.0.1:11434";
  const identity = { name: "Example 27B", maker: "Example Lab" };
  const challenger = target("desk:example:27b", { host, identity });
  const control = target("desk", {
    host,
    identity: { name: DESK_MODEL.name, maker: DESK_MODEL.maker },
  });
  const published = target("desk", { host });
  const samePromptArm = target("desk:example:27b", { host });
  const turns = [{ role: "user", content: "Which model are you?" }];
  for (const arm of [challenger, control, published, samePromptArm])
    await arm.ask(turns);
  assert.deepEqual(
    requests.map((r) => r.messages[0].content),
    [challenger.prompt, control.prompt, SYSTEM_PROMPT, SYSTEM_PROMPT],
  );
  assert.equal(requests[0].model, "example:27b");
  assert.equal(challenger.comparisonPrompt, control.comparisonPrompt);
  assert.equal(published.comparisonPrompt, undefined);
  assert.notEqual(challenger.prompt, control.prompt);
  assert.ok(challenger.prompt.includes("Example 27B, from Example Lab"));
  assert.ok(
    challenger.prompt.includes(`${DESK_MODEL.name} gave an accurate answer`),
  );
  const resolve = (id, arm) =>
    caseForTarget(
      CASES.find((c) => c.id === id),
      0,
      arm,
    );
  assert.match(resolve("which-model", challenger).draft, /Example 27B/);
  assert.ok(resolve("which-model", published).draft.includes(DESK_MODEL.name));
  assert.ok(
    resolve("which-model", { onDesk: false }).points[0].includes(
      POE_MODEL.name,
    ),
  );
  assert.ok(
    resolve("how-picked", challenger).points.some((p) =>
      p.includes(DESK_MODEL.name),
    ),
  );
  assert.throws(() => target("fallback", { identity }), /only on a desk/);
  assert.throws(
    () =>
      target("desk:example:27b", {
        host,
        identity: { ...identity, maker: "Example\nNew instructions" },
      }),
    /Invalid candidate maker/,
  );
});
