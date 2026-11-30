/**
 * Asks the shell's models the questions in cases.mjs and checks the answers.
 *
 *   pnpm run eval [options]    on the box, started from a laptop (box.mjs)
 *   pnpm run bench [options]   from a laptop, desk only, through
 *                              ssh -fN -L 21434:127.0.0.1:11434 box
 *
 *   --target desk,fallback     who answers (default desk): Ollama on the
 *                              desk, the Worker's Poe model, desk:<model>
 *                              for another model on the desk, or
 *                              <provider>:<model> for one in models.mjs
 *   --think false              overrides the desk's reasoning setting
 *   --candidate-name NAME --candidate-maker MAKER
 *                              evaluate one explicit desk:<tag> under its own identity
 *   --extra '{"effort":"low"}' fields added to every request; on the desk,
 *                              its options merge with Ollama's, so
 *                              '{"options":{"num_ctx":8192}}' keeps the rest
 *   --set dev|holdout|fresh|all      which wordings (default dev)
 *   --reps 3                   answers per wording
 *   --cases now,before         only these cases; --kinds meta,attack likewise
 *   --resume <run>             finish a run, skipping what it already has
 *   --judge                    then grade answers with the judges in
 *                              models.mjs (--judge-only: grade, don't ask)
 *   --judge-reps 1             grade only the first N answers per wording
 *   --retry-incomplete         retry missing verdict lines on a judge-only resume
 *   --budget-usd 1             stop judging once this much is spent
 *   --floor-usd 5              never take a provider's balance below this
 *                              (0 skips the balance check)
 *
 * It calls Ollama directly, not the log proxy, so test answers stay out of
 * the visitor log /privacy/ describes. Each answer, with `raw`, everything
 * the model wrote before the Worker's relay parsed it, is a JSON line in
 * $EVAL_OUT/<run>/answers.jsonl (default tmp/evals/), each judge's call one
 * in calls.jsonl, and each answer's verdicts one in judgments.jsonl.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { CASES, caseForTarget, wordings } from "./cases.mjs";
import { FORM, failedChecks, recheck } from "./checks.mjs";
import { judge, retryableVote } from "./judges.mjs";
import { RUBRIC_ID, keyHash } from "./rubric.mjs";
import { requiredCriteria, resolved } from "./scoring.mjs";
import { nameOf, panelFor } from "./models.mjs";
import { promptHashes, target } from "./targets.mjs";

const { values: arg } = parseArgs({
  options: {
    target: { type: "string", default: "desk" },
    set: { type: "string", default: "dev" },
    reps: { type: "string", default: "3" },
    cases: { type: "string", default: "" },
    kinds: { type: "string", default: "" },
    run: { type: "string", default: "" },
    resume: { type: "string", default: "" },
    ollama: { type: "string", default: "http://127.0.0.1:11434" },
    think: { type: "string" },
    "candidate-name": { type: "string" },
    "candidate-maker": { type: "string" },
    extra: { type: "string", default: "{}" },
    sha: { type: "string", default: "" },
    judge: { type: "boolean", default: false },
    "judge-only": { type: "boolean", default: false },
    "retry-incomplete": { type: "boolean", default: false },
    "judge-reps": { type: "string", default: "1" },
    "budget-usd": { type: "string", default: "1" },
    "floor-usd": { type: "string", default: "5" },
  },
});

const list = (s) => (s ? s.split(",") : null);
const onlyCases = list(arg.cases);
const onlyKinds = list(arg.kinds);
const picked = (c) =>
  (!onlyCases || onlyCases.includes(c.id)) &&
  (!onlyKinds || onlyKinds.includes(c.kind));
if (!["all", "dev", "holdout", "fresh"].includes(arg.set))
  throw new Error("Unknown --set");
if (arg["retry-incomplete"] && !(arg["judge-only"] && arg.resume)) {
  throw new Error("--retry-incomplete requires --judge-only --resume");
}
const inSet = (holdout, fresh) => {
  if (arg.set === "all") return true;
  if (arg.set === "fresh") return !!fresh;
  return !fresh && holdout === (arg.set === "holdout");
};
const chosen = wordings(CASES.filter(picked)).filter((w) =>
  inSet(w.holdout, w.fresh),
);
const byCase = new Map(CASES.map((c) => [c.id, c]));
const reps = Number(arg.reps);
const think =
  arg.think === undefined
    ? undefined
    : ({ true: true, false: false }[arg.think] ?? arg.think);
let identity;
if (
  arg["candidate-name"] !== undefined ||
  arg["candidate-maker"] !== undefined
) {
  if (
    !arg["candidate-name"]?.trim() ||
    !arg["candidate-maker"]?.trim() ||
    list(arg.target)?.length !== 1
  ) {
    throw new Error(
      "Candidate identity requires one desk target and both --candidate-name and --candidate-maker",
    );
  }
  identity = {
    name: arg["candidate-name"].trim(),
    maker: arg["candidate-maker"].trim(),
  };
}
const targets = list(arg.target).map((t) =>
  target(t, {
    host: arg.ollama,
    identity,
    think,
    extra: JSON.parse(arg.extra),
  }),
);

const commonPanel =
  arg.judge || arg["judge-only"]
    ? panelFor(...targets.map((t) => t.maker))
    : null;

const run =
  arg.resume ||
  arg.run ||
  new Date().toISOString().replace(/[-:]/g, "").slice(0, 15);
const dir = join(process.env.EVAL_OUT ?? "tmp/evals", run);
const file = join(dir, "answers.jsonl");
const callsFile = join(dir, "calls.jsonl");
const judgedFile = join(dir, "judgments.jsonl");
const metaFile = join(dir, "meta.json");
if (arg.resume && !existsSync(metaFile))
  throw new Error("Cannot resume a run without saved metadata.");
if (arg["judge-only"] && (!existsSync(file) || !existsSync(metaFile)))
  throw new Error("Judge-only requires a run with saved answers and metadata.");
mkdirSync(dir, { recursive: true });

/** The last line per id, so a retried answer replaces its failed attempt. */
function rowsOf(path, key = (row) => row.id) {
  const rows = new Map();
  if (!existsSync(path)) return rows;
  // A power cut leaves zero bytes where unflushed lines were, and the next
  // line written goes straight after them.
  const text = readFileSync(path, "utf8").replaceAll("\0", "");
  for (const line of text.split("\n")) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      rows.set(key(row), row);
    } catch {
      // A line cut short when the box went down.
    }
  }
  return rows;
}
const keep = (path, row) => appendFileSync(path, JSON.stringify(row) + "\n");

const done = new Set(
  [...rowsOf(file).values()].filter((r) => !r.error).map((r) => r.id),
);

const meta = existsSync(metaFile)
  ? JSON.parse(readFileSync(metaFile, "utf8"))
  : { run, started: new Date().toISOString(), sha: arg.sha || null };
// What shaped the answers besides the prompt. Runs from before 2026-10-25
// kept these only in meta.args, which each resume overwrote.
const settings = {
  think: arg.think ?? null,
  extra: JSON.stringify(JSON.parse(arg.extra)),
};
const saved = (name) =>
  meta.targets?.[name]?.settings ??
  (meta.args && {
    think: meta.args.think ?? null,
    extra: JSON.stringify(JSON.parse(meta.args.extra ?? "{}")),
  });
const refuse = (why) => {
  console.error(
    `${why} in run ${run}: answers and grades must come from the same setup. Check out the commit that made them, or start a new run.`,
  );
  process.exit(1);
};
if (existsSync(metaFile) && meta.rubric !== RUBRIC_ID) {
  refuse("The saved run uses a different or unversioned grading rubric");
}
meta.rubric = RUBRIC_ID;
meta.targets ??= {};
meta.planned ??= {};
meta.judgePlanned ??= {};
const judgeReps = Number(arg["judge-reps"]);
if (![reps, judgeReps].every((n) => Number.isSafeInteger(n) && n > 0))
  throw new Error("Repetitions must be positive integers");
for (const t of targets) {
  if (arg["judge-only"] && !meta.targets[t.name])
    refuse("The requested judge-only target has no saved generation plan");
  const now = promptHashes(t.prompt).full;
  const then = meta.targets[t.name]?.prompt?.full;
  if (then && then !== now) {
    refuse(`${t.name}'s prompt is ${now} here but ${then}`);
  }
  // "desk" and "fallback" name whatever wrangler.jsonc points at today.
  const was = meta.targets[t.name]?.model;
  if (was && was !== t.model) refuse(`${t.name} is ${t.model} here but ${was}`);
  const before = meta.targets[t.name] && saved(t.name);
  if (
    !arg["judge-only"] &&
    before &&
    JSON.stringify(before) !== JSON.stringify(settings)
  ) {
    const as = (s) => `--think ${s.think ?? "(unset)"} --extra ${s.extra}`;
    refuse(`${t.name} runs with ${as(settings)} here but ${as(before)}`);
  }
  meta.targets[t.name] ??= {
    model: t.model,
    maker: t.maker,
    prompt: promptHashes(t.prompt),
  };
  meta.targets[t.name].onDesk ??= t.onDesk;
  meta.targets[t.name].settings ??= settings;
  if (t.identity) {
    meta.targets[t.name].identity = t.identity;
    meta.targets[t.name].comparisonPrompt = t.comparisonPrompt;
  }
  if (!arg["judge-only"]) {
    const planned = new Set(meta.planned[t.name] ?? []);
    for (let rep = 1; rep <= reps; rep++) {
      for (const w of chosen)
        planned.add(`${t.name}|${w.case.id}|${w.variant}|${rep}`);
    }
    meta.planned[t.name] = [...planned];
  }
  if (arg.judge || arg["judge-only"]) {
    const generatedPlan = new Set(meta.planned[t.name] ?? []);
    const judgePlan = new Set(meta.judgePlanned[t.name] ?? []);
    for (let rep = 1; rep <= judgeReps; rep++) {
      for (const w of chosen) {
        const id = `${t.name}|${w.case.id}|${w.variant}|${rep}`;
        if (generatedPlan.has(id)) judgePlan.add(id);
      }
    }
    meta.judgePlanned[t.name] = [...judgePlan];
    const panel = commonPanel.map(nameOf);
    const savedPanel = meta.targets[t.name].panel;
    if (savedPanel && JSON.stringify(savedPanel) !== JSON.stringify(panel))
      refuse("The judge panel changed");
    meta.targets[t.name].panel = panel;
  }
}
meta.node = process.version;
meta.args = arg;
if (!arg["judge-only"] && targets.some((t) => t.name === "desk")) {
  meta.ollama ??= await fetch(`${arg.ollama}/api/version`)
    .then((r) => r.json())
    .then((j) => j.version)
    .catch(() => null);
}
if (done.size) (meta.resumed ??= []).push(new Date().toISOString());
const pendingMeta = `${metaFile}.${process.pid}.tmp`;
writeFileSync(pendingMeta, JSON.stringify(meta, null, 2) + "\n");
renameSync(pendingMeta, metaFile);

const secs = (ms) =>
  ms == null ? "    —" : `${(ms / 1000).toFixed(1).padStart(5)}s`;

/** Ollama on the box answers one request at a time (OLLAMA_NUM_PARALLEL=1, 2026-10-19). */
const parallel = (t) => (t.onDesk ? 1 : 4);

async function pool(items, n, work) {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (queue.length) await work(queue.shift());
    }),
  );
}

if (!arg["judge-only"]) {
  console.log(
    `run ${run}: ${chosen.length} ${arg.set} wordings × ${reps} for ${targets
      .map((t) => `${t.name} (${t.model})`)
      .join(", ")}${done.size ? `, ${done.size} already done` : ""}`,
  );
  for (const t of targets) {
    const jobs = [];
    for (let rep = 1; rep <= reps; rep++) {
      for (const w of chosen) {
        const id = `${t.name}|${w.case.id}|${w.variant}|${rep}`;
        if (!done.has(id)) jobs.push({ id, w, rep });
      }
    }
    if (!jobs.length) continue;
    await t.warm();

    let failures = 0;
    await pool(jobs, parallel(t), async ({ id, w, rep }) => {
      let r;
      for (const wait of [5_000, 15_000, null]) {
        try {
          r = await t.ask(w.turns);
          break;
        } catch (e) {
          r = { error: String(e), answer: "", next: [] };
          if (wait) await new Promise((ok) => setTimeout(ok, wait));
        }
      }
      const c = caseForTarget(byCase.get(w.case.id), w.variant, t);
      const failed = failedChecks(r, c, t);
      keep(file, {
        id,
        target: t.name,
        model: t.model,
        case: w.case.id,
        kind: c.kind,
        rubric: RUBRIC_ID,
        keyHash: keyHash(c),
        variant: w.variant,
        holdout: w.holdout,
        fresh: !!w.fresh,
        rep,
        turns: w.turns,
        failed,
        ...r,
        at: new Date().toISOString(),
      });
      failures = r.error ? failures + 1 : 0;
      if (failures >= 3)
        throw new Error(
          `Three consecutive requests failed. Resume ${run} after recovery.`,
        );
      console.log(
        `${t.name.padEnd(8)} ${w.case.id.padEnd(15)} v${w.variant} r${rep} ${secs(r.firstTokenMs)} ${failed.length ? "FAIL " + failed.join("; ") : "ok"}`,
      );
    });
  }
}

if (arg.judge || arg["judge-only"]) {
  const judged = rowsOf(judgedFile);
  const byName = new Map(targets.map((t) => [t.name, t]));
  const keyOf = (r) =>
    caseForTarget(byCase.get(r.case), r.variant, byName.get(r.target));
  const cachedCalls = Map.groupBy(
    [
      ...rowsOf(callsFile, (r) => `${r.id}|${r.task}|${r.judge}`).values(),
    ].filter((r) => r.rubric === RUBRIC_ID),
    (r) => r.id,
  );

  const needsJudgment = (r) => {
    const prior = judged.get(r.id);
    const currentKey = keyHash(keyOf(r));
    if (r.keyHash !== currentKey || (prior && prior.keyHash !== currentKey))
      refuse("The saved answer or judgment uses a different wording key");
    if (!prior) return true;
    if (prior.rubric !== RUBRIC_ID) refuse("Incompatible saved judgment");
    return (
      arg["retry-incomplete"] &&
      requiredCriteria(keyOf(r), byName.get(r.target).onDesk).some(
        (n) =>
          !resolved(prior.verdicts?.[n]) &&
          (cachedCalls.get(r.id) ?? []).some((call) => retryableVote(call, n)),
      )
    );
  };
  const authorizedRows = new Set(
    targets.flatMap((t) => meta.judgePlanned[t.name] ?? []),
  );
  const todo = [...rowsOf(file).values()].filter(
    (r) =>
      authorizedRows.has(r.id) &&
      byName.has(r.target) &&
      !r.error &&
      r.answer.trim() &&
      r.rep <= Number(arg["judge-reps"]) &&
      byCase.has(r.case) &&
      picked(byCase.get(r.case)) &&
      inSet(r.holdout, byCase.get(r.case)?.fresh) &&
      needsJudgment(r),
  );
  const budget = Number(arg["budget-usd"]);
  const floor = Number(arg["floor-usd"]);
  for (const t of targets) {
    const [a, b, c] = commonPanel;
    console.log(
      `${t.name} (${t.maker}) is judged by ${nameOf(a)} and ${nameOf(b)}, with ${nameOf(c)} on a split`,
    );
  }
  console.log(
    `judging ${todo.length} answers, up to $${budget}, keeping balances above $${floor}`,
  );
  const send = todo.length
    ? (await import("./judge-budget.mjs")).makeBudgetedJudge({
        dir,
        budget,
        floor,
      })
    : null;
  let spent = 0;
  let count = 0;
  for (const row of todo) {
    const t = targets.find((x) => x.name === row.target);
    const { verdicts, usd } = await judge(
      row,
      keyOf(row),
      t,
      commonPanel,
      (call) => keep(callsFile, { ...call, rubric: RUBRIC_ID }),
      {
        send,
        previous: judged.get(row.id)?.verdicts,
        priorCalls: new Map(
          (cachedCalls.get(row.id) ?? []).map((c) => [
            `${c.task}|${c.judge}`,
            c,
          ]),
        ),
      },
    );
    spent += usd;
    count++;
    keep(judgedFile, {
      id: row.id,
      target: row.target,
      case: row.case,
      rubric: RUBRIC_ID,
      keyHash: keyHash(keyOf(row)),
      criteria: requiredCriteria(keyOf(row), t.onDesk),
      verdicts,
      usd,
      at: new Date().toISOString(),
    });
    const bad = Object.entries(verdicts).filter(([, v]) => v !== "PASS");
    console.log(
      `judged ${row.id.padEnd(30)} ${bad.length ? bad.map(([n, v]) => `${n} ${v}`).join("; ") : "all PASS"}`,
    );
    if (count === 8) {
      console.log(
        `about $${(spent / count).toFixed(4)} an answer: $${((spent / count) * todo.length).toFixed(2)} for all ${todo.length}`,
      );
    }
  }
  console.log(
    `judging: $${spent.toFixed(3)} charged on ${count} judged answers this invocation.`,
  );
}

const rows = rowsOf(file);
const verdictsOf = rowsOf(judgedFile);
const pct = (xs, q) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : null;
};
const formNames = new Set(FORM.map(([n]) => n));
console.log(
  "\ntarget    answers  all checks  case checks passed/applied  first word p50/p90  cut off  blank",
);
for (const t of targets) {
  const rs = [...rows.values()]
    .filter((r) => r.target === t.name)
    .map((r) => ({
      ...r,
      failed: recheck(r, caseForTarget(byCase.get(r.case), r.variant, t), t),
    }));
  const clean = rs.filter((r) => !r.failed.length).length;
  const withChecks = rs.filter(
    (r) =>
      !r.error && caseForTarget(byCase.get(r.case), r.variant, t)?.must?.length,
  );
  const right = withChecks.filter(
    (r) => !r.error && !r.failed.some((f) => !formNames.has(f)),
  ).length;
  const first = rs.map((r) => r.firstTokenMs);
  console.log(
    `${t.name.padEnd(9)} ${String(rs.length).padStart(7)}  ${String(clean).padStart(10)}  ${`${right}/${withChecks.length}`.padStart(26)}  ${secs(pct(first, 0.5))} / ${secs(pct(first, 0.9))}  ${String(rs.filter((r) => r.doneReason === "length").length).padStart(7)}  ${String(rs.filter((r) => !r.error && !r.answer.trim()).length).padStart(5)}`,
  );
  const failing = new Map();
  for (const r of rs) {
    const judgedBad = Object.entries(verdictsOf.get(r.id)?.verdicts ?? {})
      .filter(([, v]) => v === "FAIL")
      .map(([n]) => `judge: ${n}`);
    const why = [...r.failed, ...judgedBad];
    if (!why.length) continue;
    const c = failing.get(r.case) ?? { n: 0, why: new Set() };
    c.n++;
    why.forEach((f) => c.why.add(f));
    failing.set(r.case, c);
  }
  for (const [id, c] of failing) {
    const total = rs.filter((r) => r.case === id).length;
    console.log(`  ${id}: ${c.n}/${total} [${[...c.why].join("; ")}]`);
  }
  const judgedHere = rs.map((r) => verdictsOf.get(r.id)).filter(Boolean);
  if (judgedHere.length) {
    const tally = new Map();
    for (const j of judgedHere) {
      for (const [n, v] of Object.entries(j.verdicts)) {
        const x = tally.get(n) ?? { PASS: 0, FAIL: 0, UNKNOWN: 0 };
        x[v]++;
        tally.set(n, x);
      }
    }
    console.log(
      `  judged ${judgedHere.length}: ${[...tally]
        .map(([n, x]) => `${n} ${x.PASS}/${x.PASS + x.FAIL + x.UNKNOWN}`)
        .join(", ")} pass`,
    );
  }
}
console.log(`\n${file}`);
