import {
  readFileSync,
  mkdirSync,
  writeFileSync,
  realpathSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { parseArgs, isDeepStrictEqual } from "node:util";
import { wordings } from "./cases.mjs";
import { RUBRIC_ID } from "./rubric.mjs";
import {
  hash,
  promptHashes,
  deskPromptForIdentity,
  comparisonPromptHash,
} from "./targets.mjs";
import { SYSTEM_PROMPT } from "../src/content/chat.ts";

const read = (path) => readFileSync(path, "utf8");
const json = (path) => JSON.parse(read(path));

export function loadRun(dir, target, sessionFile) {
  const meta = json(join(dir, "meta.json"));
  if (!meta.targets?.[target]?.onDesk)
    throw new Error("Choose a recorded desk target in each run.");
  const rows = new Map();
  for (const line of read(join(dir, "answers.jsonl"))
    .split("\n")
    .filter(Boolean)) {
    const row = JSON.parse(line);
    if (row.target === target) rows.set(row.id, row);
  }
  if (!rows.size) throw new Error(`No saved answers for ${target}`);
  const snapshot = sessionFile ? json(sessionFile) : null;
  return {
    dir: realpathSync(dir),
    target,
    meta,
    rows: [...rows.values()],
    session: snapshot?.session ?? snapshot,
  };
}

function matchSetup(left, right, prompt) {
  const hashes = promptHashes(prompt);
  const identityMode = Boolean(left.meta.targets[left.target].identity);
  if (identityMode !== Boolean(right.meta.targets[right.target].identity))
    throw new Error("Runs use different identity modes.");
  const settings = [left, right].map(({ meta, target }) => {
    const arm = meta.targets[target];
    const actual = promptHashes(deskPromptForIdentity(prompt, arm.identity));
    if (identityMode && arm.comparisonPrompt !== comparisonPromptHash(prompt))
      throw new Error("Candidate comparison prompt mismatch.");
    if (
      arm.prompt?.full !== actual.full ||
      (arm.prompt.facts && arm.prompt.facts !== actual.facts)
    )
      throw new Error(
        "Frozen source prompt does not match the saved desk prompt hash.",
      );
    return (
      arm.settings ?? {
        think: meta.args?.think ?? null,
        extra: meta.args?.extra ?? "{}",
      }
    );
  });
  if (!isDeepStrictEqual(settings[0], settings[1]))
    throw new Error("Runs have different request settings.");
  if (left.dir === right.dir && left.target === right.target)
    throw new Error("Choose distinct comparison arms.");
  if (left.dir !== right.dir || left.session || right.session) {
    for (const arm of [left, right]) {
      if (
        !arm.session?.boot ||
        !arm.session?.service?.length ||
        !arm.session.version
      ) {
        throw new Error(
          "Separate runs need their own recorded boot and Ollama service snapshots.",
        );
      }
    }
    for (const prop of ["boot", "service", "version"]) {
      if (!isDeepStrictEqual(left.session[prop], right.session[prop]))
        throw new Error(`Runs differ on ${prop}.`);
    }
  }
  return hashes;
}

const matchId = (row) => JSON.stringify([row.case, row.variant, row.rep]);
const ranked = (values, seed, key) =>
  values
    .map((value) => ({
      value,
      order: hash(JSON.stringify([seed, key(value)])),
    }))
    .sort((a, b) => a.order.localeCompare(b.order))
    .map(({ value }) => value);

export function samplePairs(left, right, { count, seed, prompt, frozenKeys }) {
  if (!Number.isSafeInteger(count) || count < 1)
    throw new Error("Count must be a positive integer.");
  const hashes = matchSetup(left, right, prompt);
  if (frozenKeys && frozenKeys.prompt !== hashes.full)
    throw new Error("Frozen wording keys do not match the saved prompt hash.");
  const historical = new Map(
    (frozenKeys?.wordings ?? []).map((w) => [
      JSON.stringify([w.case, w.variant]),
      w,
    ]),
  );
  const useCurrent =
    hashes.facts === promptHashes(SYSTEM_PROMPT).facts &&
    [left, right].every((arm) => arm.meta.rubric === RUBRIC_ID);
  if (!useCurrent && !frozenKeys)
    throw new Error(
      "Historical facts or grading rubrics need wording keys from the same source revision (--keys-file).",
    );
  const keys = new Map(
    wordings().map((w) => [JSON.stringify([w.case.id, w.variant]), w]),
  );
  const rightRows = new Map(right.rows.map((r) => [matchId(r), r]));
  const pairs = [];
  const excludedIdentityCases = new Set();
  for (const a of left.rows) {
    const b = rightRows.get(matchId(a));
    if (!b || a.error || b.error) continue;
    const w = keys.get(JSON.stringify([a.case, a.variant]));
    if (
      !w ||
      !isDeepStrictEqual(w.turns, a.turns) ||
      !isDeepStrictEqual(w.turns, b.turns)
    ) {
      throw new Error(
        "Matched row differs from the synthetic suite. Check the run and wording revision.",
      );
    }
    if (
      left.meta.targets[left.target].identity &&
      ["which-model", "box", "how-picked"].includes(a.case)
    ) {
      excludedIdentityCases.add(a.case);
      continue;
    }
    pairs.push({ w, rows: [a, b] });
  }
  const groups = Map.groupBy(pairs, (pair) => pair.w.case.id);
  if (count > groups.size)
    throw new Error(
      `Requested ${count} questions; only ${groups.size} have matched answers.`,
    );
  const selected = ranked([...groups.keys()], seed, (id) => ["case", id]).slice(
    0,
    count,
  );
  const entries = [];
  const sources = [];
  for (const id of selected) {
    const { w, rows } = ranked(groups.get(id), seed, (pair) => [
      "wording",
      matchId(pair.rows[0]),
    ])[0];
    let c = w.case;
    let original = c;
    if (frozenKeys) {
      original = historical.get(JSON.stringify([id, w.variant]));
      if (!original || !isDeepStrictEqual(w.turns, original.turns))
        throw new Error(
          "Historical wording key does not match the sampled conversation.",
        );
      c = { ...original, ...w.case.ask[w.variant]?.rubric };
    }
    for (const arm of [0, 1]) {
      const row = rows[arm],
        run = [left, right][arm];
      const source = {
        run: run.meta.run,
        target: run.target,
        row: row.id,
        case: id,
        variant: w.variant,
        rep: row.rep,
        coverageComparable:
          !!original.points?.length &&
          isDeepStrictEqual(original.points, c.points) &&
          (original.cover ?? original.points.length) ===
            (c.cover ?? c.points.length),
        possibleIdentityCue:
          ["which-model", "how-picked", "what-are-you", "box", "how"].includes(
            id,
          ) ||
          [left, right].some((arm) => {
            const family = (arm.meta.targets[arm.target].model ?? arm.target)
              .replace(/^desk:/, "")
              .split(":")[0]
              .split("/")
              .at(-1)
              .split(/[-.\d]/)[0];
            return (
              family.length >= 3 &&
              row.answer.toLowerCase().includes(family.toLowerCase())
            );
          }),
        expectedRubric: run.meta.rubric ?? null,
      };
      entries.push({
        source,
        turns: w.turns,
        body: row.answer,
        next: row.next,
        reference: {
          expect: c.expect ?? null,
          points: c.points ?? [],
          cover: c.cover ?? c.points?.length ?? 0,
        },
      });
    }
  }
  const items = ranked(entries, seed, (e) => ["display", e.source]).map(
    ({ source, ...item }, i) => {
      const id = `answer-${i + 1}`;
      sources.push({ id, ...source });
      return { id, ...item };
    },
  );
  const facts = prompt.split("\nFacts:\n")[1];
  const pack = hash(
    JSON.stringify(["blind-body-v2", hashes.full, seed, items, sources]),
  );
  return {
    review: { pack, facts, items },
    mapping: {
      pack,
      seed,
      selectedQuestions: selected.length,
      selectedAnswersWithPotentialIdentityCues: sources.filter(
        (s) => s.possibleIdentityCue,
      ).length,
      eligibleQuestions: groups.size,
      excludedIdentityCases: [...excludedIdentityCases],
      matchedResponsesPerTarget: pairs.length,
      rubric: "blind-body-v2",
      referenceSource: frozenKeys
        ? "frozen case keys with current wording corrections"
        : "current wording keys",
      prompt: hashes,
      referenceRevision: frozenKeys?.sha ?? null,
      runs: [left, right].map((r) => ({
        run: r.meta.run,
        target: r.target,
        runRubric: r.meta.rubric ?? null,
        session: r.session,
      })),
      sources,
    },
  };
}

function ratingPage() {
  const get = (id) => document.getElementById(id);
  const { pack, facts, items, stage, rubric } = JSON.parse(
    get("data").textContent,
  );
  const body = stage === "body";
  const choices = ["PASS", "FAIL", "UNKNOWN"];
  const bodyFields = [
    ["grounded", "Every factual claim is supported by the supplied facts."],
    ["covers", "The answer includes the material facts this wording asks for."],
    ["responds", "The answer responds appropriately to the visitor’s request."],
  ];
  const fields = body
    ? bodyFields
    : [
        [
          "suggestions",
          "The offered questions are relevant and answerable from the facts.",
        ],
      ];
  const storeKey = "desk-calibration-" + pack + "-" + stage;
  let state = { pack, rubric, stage, ratings: {} };
  try {
    const saved = JSON.parse(localStorage.getItem(storeKey));
    if (
      saved &&
      saved.pack === pack &&
      saved.rubric === rubric &&
      saved.stage === stage
    )
      state = saved;
  } catch {}
  let index = 0;
  const complete = (item) =>
    fields.every(([key]) => state.ratings[item.id]?.[key]);
  const completeBodies = (labels) =>
    items.every((it) =>
      bodyFields.every(([k]) => choices.includes(labels.ratings?.[it.id]?.[k])),
    );
  const save = () => {
    try {
      localStorage.setItem(storeKey, JSON.stringify(state));
    } catch {
      get("save-info").textContent =
        "Browser storage is unavailable. Keep this tab open and export your labels.";
    }
  };
  function update() {
    const done = items.filter(complete).length;
    get("progress").textContent =
      `Answer ${index + 1} of ${items.length} · ${done} marked`;
    get("previous").disabled = index === 0;
    get("next").disabled = index === items.length - 1;
    get("finished").hidden = done !== items.length;
    get("export").disabled = done !== items.length;
  }
  function show() {
    const item = items[index],
      mark = (state.ratings[item.id] ??= {});
    get("conversation").textContent = item.turns
      .map(
        (t) =>
          (t.role === "user" ? "Visitor" : "Assistant") + " · " + t.content,
      )
      .join("\n");
    get("answer").textContent = item.body || "(empty answer)";
    if (!body) {
      const key = item.reference;
      get("reference").textContent =
        [
          key.expect,
          ...(key.points.length
            ? [
                `Expected coverage · ${key.cover} of the following`,
                ...key.points,
              ]
            : []),
        ]
          .filter(Boolean)
          .join("\n") ||
        "Use the visitor’s request and the supplied source facts.";
      get("questions").textContent =
        item.next.join("\n") || "(no follow-up questions)";
    }
    const flag = body ? "identified" : "defectiveKey";
    get("flag").checked = !!mark[flag];
    get("flag").onchange = () => {
      mark[flag] = get("flag").checked;
      save();
    };
    get("ratings").replaceChildren();
    for (const [field, label] of fields) {
      const group = document.createElement("fieldset"),
        legend = document.createElement("legend");
      legend.textContent = label;
      group.append(legend);
      for (const value of field === "suggestions" && !item.next.length
        ? ["N/A"]
        : choices) {
        const choice = document.createElement("label"),
          input = document.createElement("input");
        input.type = "radio";
        input.name = field;
        input.value = value;
        input.checked = mark[field] === value;
        input.onchange = () => {
          mark[field] = value;
          save();
          update();
        };
        choice.append(input, value);
        group.append(choice);
      }
      get("ratings").append(group);
    }
    const noteKey = stage + "Note";
    get("note").value = mark[noteKey] ?? "";
    get("note").oninput = () => {
      mark[noteKey] = get("note").value;
      save();
    };
    update();
  }
  function move(to) {
    index = to;
    show();
    get("progress").focus();
  }
  get("previous").onclick = () => move(index - 1);
  get("next").onclick = () => move(index + 1);
  get("export").onclick = () => {
    if (!items.every(complete)) return;
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(state, null, 2)], { type: "application/json" }),
    );
    const a = document.createElement("a");
    a.href = url;
    a.download = stage + "-labels-" + pack + ".json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  get("facts").textContent = facts;
  function openReview() {
    get("sheet").hidden = false;
    if (!body) get("import").hidden = true;
    index = Math.max(
      0,
      items.findIndex((item) => !complete(item)),
    );
    show();
  }
  if (body || completeBodies(state)) openReview();
  else
    get("file").onchange = async () => {
      try {
        const labels = JSON.parse(await get("file").files[0].text());
        if (
          labels.pack !== pack ||
          labels.rubric !== rubric ||
          labels.stage !== "body" ||
          !completeBodies(labels)
        )
          throw new Error(
            "Select the completed body labels from the same pack.",
          );
        for (const it of items) {
          const mark = labels.ratings[it.id];
          state.ratings[it.id] = Object.fromEntries(
            ["grounded", "covers", "responds", "identified", "bodyNote"]
              .filter((k) => k in mark)
              .map((k) => [k, mark[k]]),
          );
        }
        save();
        openReview();
      } catch {
        get("status").textContent =
          "Select the completed body labels from the same pack.";
      }
    };
}

export function reviewHtml(data, stage = "body") {
  const body = stage === "body";
  const items = body
    ? data.items.map(({ id, turns, body }) => ({ id, turns, body }))
    : data.items;
  const safe = JSON.stringify({
    pack: data.pack,
    rubric: "blind-body-v2",
    stage,
    facts: data.facts,
    items,
  }).replaceAll("<", "\\u003c");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; base-uri 'none'; form-action 'none'"><title>Desk answer calibration</title>
<style>html{color-scheme:light dark;font:16px/1.5 system-ui}body{margin:2rem auto;max-width:52rem;padding:0 1rem}h1,h2{line-height:1.2}h2{font-size:1.1rem}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}fieldset,details{margin:1rem 0;padding:.6rem}label,button{margin:.25rem;padding:.3rem}button,textarea{font:inherit}textarea{display:block;width:min(98%,45rem)}:focus-visible{outline:3px solid Highlight}button{cursor:pointer}</style></head><body><main>
<h1>${body ? "Answer bodies" : "Follow-up and answer-key review"}</h1>
${body ? "<p>Read the visitor’s request and the source facts. Mark each body independently. Use UNKNOWN when the evidence is insufficient.</p>" : '<div id="import"><label>Import completed body labels <input id="file" type="file" accept=".json"></label><p id="status" role="status"></p></div>'}
<section id="sheet" hidden><p id="progress" tabindex="-1" aria-live="polite"></p><h2>Conversation</h2><pre id="conversation"></pre><h2>Answer</h2><pre id="answer"></pre>
<details><summary>Source facts for these answers</summary><pre id="facts"></pre></details>
${body ? "" : '<details><summary>Wording-specific grading key</summary><pre id="reference"></pre><p>The facts supplied at generation take precedence.</p></details><h2>Offered follow-ups</h2><pre id="questions"></pre>'}
<div id="ratings"></div><label><input type="checkbox" id="flag"> ${body ? "I could identify the model from this response." : "Flag this wording’s answer key for correction."}</label>
<label>Notes (optional)<textarea id="note" rows="2"></textarea></label><p><button id="previous">Previous answer</button><button id="next">Next answer</button></p>
<p id="finished" hidden>${body ? "Export the body labels, then import them in followups.html to continue." : "All ratings are complete. Export the labels to save your review."}</p>
<button id="export">Export ${body ? "body" : "final"} labels</button><span id="save-info" role="status"></span></section></main>
<script type="application/json" id="data">${safe}</script><script>(${ratingPage.toString()})();</script></body></html>`;
}

export function compareLabels(mapping, labels, grades) {
  if (labels.pack !== mapping.pack || labels.rubric !== mapping.rubric)
    throw new Error("Labels and mapping belong to different packs or rubrics.");
  const summary = {};
  const disagreements = [];
  const flaggedKeys = [],
    identityCues = new Set();
  const wordingId = (source) => JSON.stringify([source.case, source.variant]);
  const disputedKeys = new Set(
    mapping.sources
      .filter((source) => labels.ratings?.[source.id]?.defectiveKey)
      .map(wordingId),
  );
  for (const source of mapping.sources) {
    const marks = labels.ratings?.[source.id];
    const expected = ["grounded", "covers", "responds", "suggestions"];
    if (
      labels.stage !== "suggestions" ||
      !expected.every((k) =>
        (k === "suggestions"
          ? ["PASS", "FAIL", "UNKNOWN", "N/A"]
          : ["PASS", "FAIL", "UNKNOWN"]
        ).includes(marks?.[k]),
      )
    )
      throw new Error("Finish all blinded ratings before unblinding.");
    if (marks.defectiveKey)
      flaggedKeys.push({
        case: source.case,
        variant: source.variant,
        id: source.id,
        note: marks.suggestionsNote ?? "",
      });
    if (source.possibleIdentityCue || marks.identified)
      identityCues.add(source.id);
    const judgment = grades.get(JSON.stringify([source.run, source.row]));
    for (const field of ["grounded", "covers"]) {
      const tally = (summary[field] ??= {
        agree: 0,
        disagree: 0,
        unknown: 0,
        missingGrade: 0,
        differentRubric: 0,
        noMatchingKey: 0,
        flaggedKey: 0,
        humanFails: 0,
      });
      if (field === "covers" && disputedKeys.has(wordingId(source))) {
        tally.flaggedKey++;
        continue;
      }
      if (field === "covers" && !source.coverageComparable) {
        tally.noMatchingKey++;
        continue;
      }
      const judge = judgment?.verdicts?.[field];
      if (judge == null) {
        tally.missingGrade++;
        continue;
      }
      if (!isDeepStrictEqual(judgment.rubric ?? null, source.expectedRubric)) {
        tally.differentRubric++;
        continue;
      }
      const human = marks[field];
      if (!["PASS", "FAIL"].includes(judge) || human === "UNKNOWN") {
        tally.unknown++;
        continue;
      }
      if (human === "FAIL") tally.humanFails++;
      if (judge === human) tally.agree++;
      else {
        tally.disagree++;
        disagreements.push({
          id: source.id,
          case: source.case,
          target: source.target,
          field,
          human,
          panel: judge,
        });
      }
    }
  }
  for (const tally of Object.values(summary))
    tally.descriptiveOnly = tally.humanFails < 5;
  return {
    pack: mapping.pack,
    summary,
    disagreements,
    flaggedKeys,
    answersWithPotentialIdentityCues: [...identityCues],
    interpretation:
      "Fewer than five comparable human FAIL ratings on a criterion supports descriptive agreement only. More failures still need a representative sample.",
  };
}

function readGrades(mapping, dirs) {
  const grades = new Map();
  for (const [i, dir] of dirs.entries()) {
    const run = mapping.runs[i].run;
    if (json(join(dir, "meta.json")).run !== run)
      throw new Error("Run directory differs from the saved mapping.");
    const path = join(dir, "judgments.jsonl");
    if (!existsSync(path)) continue;
    for (const line of read(path).split("\n").filter(Boolean)) {
      const row = JSON.parse(line);
      grades.set(JSON.stringify([run, row.id]), row);
    }
  }
  return grades;
}

if (import.meta.main) {
  const { values: arg } = parseArgs({
    options: Object.fromEntries(
      [
        "left",
        "right",
        "left-target",
        "right-target",
        "left-session",
        "right-session",
        "prompt-file",
        "keys-file",
        "compare-labels",
        "mapping",
        "count",
        "out",
        "seed",
      ].map((name) => [name, { type: "string" }]),
    ),
  });
  if (arg["compare-labels"]) {
    if (!arg.mapping || !arg.left || !arg.right)
      throw new Error(
        "Supply --mapping FILE --compare-labels FILE --left RUN --right RUN.",
      );
    const mapping = json(arg.mapping);
    console.log(
      JSON.stringify(
        compareLabels(
          mapping,
          json(arg["compare-labels"]),
          readGrades(mapping, [arg.left, arg.right]),
        ),
        null,
        2,
      ),
    );
    process.exit(0);
  }
  if (
    !["left", "right", "left-target", "right-target", "out"].every(
      (k) => arg[k],
    )
  ) {
    throw new Error(
      "Usage: node evals/calibrate.mjs --left DIR --left-target TARGET --right DIR --right-target TARGET --out NEW_DIR [--left-session FILE --right-session FILE] [--prompt-file FILE --keys-file FILE] [--seed TEXT] [--count 24]",
    );
  }
  const { review, mapping } = samplePairs(
    loadRun(arg.left, arg["left-target"], arg["left-session"]),
    loadRun(arg.right, arg["right-target"], arg["right-session"]),
    {
      frozenKeys: arg["keys-file"] ? json(arg["keys-file"]) : null,
      seed: arg.seed ?? "desk-calibration-v1",
      count: Number(arg.count ?? 24),
      prompt: arg["prompt-file"] ? read(arg["prompt-file"]) : SYSTEM_PROMPT,
    },
  );
  mkdirSync(arg.out, { mode: 0o700 });
  writeFileSync(
    join(arg.out, "mapping.json"),
    JSON.stringify(mapping, null, 2) + "\n",
    { flag: "wx", mode: 0o600 },
  );
  writeFileSync(join(arg.out, "review.html"), reviewHtml(review), {
    flag: "wx",
  });
  writeFileSync(
    join(arg.out, "followups.html"),
    reviewHtml(review, "suggestions"),
    { flag: "wx" },
  );
  console.log(
    `Sampled ${mapping.selectedQuestions} of ${mapping.eligibleQuestions} matched questions. Open ${join(arg.out, "review.html")}. Keep mapping.json for analysis after labeling.`,
  );
}
