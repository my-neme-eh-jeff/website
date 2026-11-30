/**
 * Turns a run's results into two local pages next to them:
 *
 *   report.html   pass rates with 95% intervals, per target, kind and case,
 *                 and every failing answer with the judges' reasons
 *   review.html   every answer, one at a time, to mark pass or fail with a
 *                 note (keys: p, f, s, n, j, k), exported as labels.json
 *
 *   node evals/report.mjs tmp/evals/<run> [more run dirs for review.html]
 *
 * With --compare <before> <after> it writes compare.html in the second run
 * instead: both runs' numbers over the wordings judged in both, and their
 * answers side by side, for telling whether a prompt change helped.
 *
 * With --board <run>... it writes board.html and board.md next to the runs:
 * every target of every run in one table, over the wordings judged in all of
 * them, each counted once, ranked by the share that are accurate.
 *
 * With --paired <run>... it prints, for exactly two targets, how far apart
 * their accurate shares are wording by wording, and each one's by set and kind.
 *
 * box.mjs runs this after copying a run back.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CASES, caseForTarget } from "./cases.mjs";
import { RUBRIC_ID, keyHash } from "./rubric.mjs";
import { requiredCriteria, outcome, resolved } from "./scoring.mjs";
import { recheck } from "./checks.mjs";

const argv = process.argv.slice(2);
const mode = ["--compare", "--board", "--paired"].includes(argv[0])
  ? argv[0]
  : null;
const dirs = mode ? argv.slice(1) : argv;
if (!dirs.length || (mode === "--compare" && dirs.length !== 2)) {
  console.error(
    "usage: node evals/report.mjs <run dir> [<run dir>...]\n       node evals/report.mjs --compare <before run dir> <after run dir>\n       node evals/report.mjs --board <run dir>...\n       node evals/report.mjs --paired <run dir>...",
  );
  process.exit(1);
}

// A power cut leaves zero bytes where unflushed lines were, and the next line
// written goes straight after them.
const linesOf = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8").replaceAll("\0", "").split("\n")
    : [];

function rowsOf(path) {
  const rows = new Map();
  for (const line of linesOf(path)) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      rows.set(row.id, row);
    } catch {
      // A line cut short when the box went down.
    }
  }
  return rows;
}
const callsOf = (path) =>
  linesOf(path)
    .filter(Boolean)
    .flatMap((l) => {
      try {
        return [JSON.parse(l)];
      } catch {
        return [];
      }
    });

const byCase = new Map(CASES.map((c) => [c.id, c]));

function latestVotes(calls) {
  const byJudge = new Map();
  for (const call of calls) byJudge.set(`${call.task}|${call.judge}`, call);
  return [...byJudge.values()].flatMap((call) =>
    Object.entries(call.votes ?? {}).map(([name, v]) => ({
      judge: call.judge,
      name,
      ...v,
      issue:
        v.v !== "UNKNOWN"
          ? null
          : call.error
            ? "transport failure"
            : v.missing === true ||
                (!call.rubric && v.why === "no verdict line")
              ? "unparsed vote"
              : "judge abstention",
    })),
  );
}

function semanticPlans(meta, answers, judgments) {
  if (meta.rubric != null)
    return new Map(
      Object.entries(meta.judgePlanned ?? {}).map(([target, ids]) => [
        target,
        new Set(ids),
      ]),
    );
  const plans = new Map();
  const judgedTargets = new Set(
    [...judgments.values()].map((row) => row.target),
  );
  for (const row of answers) {
    const eligibleBlank =
      !row.error &&
      !row.answer?.trim() &&
      (judgedTargets.has(row.target) ||
        meta.args?.judge ||
        meta.args?.["judge-only"]) &&
      row.rep <= Number(meta.args?.["judge-reps"] ?? 1);
    if (!judgments.has(row.id) && !eligibleBlank) continue;
    if (!plans.has(row.target)) plans.set(row.target, new Set());
    plans.get(row.target).add(row.id);
  }
  return plans;
}

function load(dir) {
  const meta = existsSync(join(dir, "meta.json"))
    ? JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"))
    : { run: dir };
  const verdicts = rowsOf(join(dir, "judgments.jsonl"));
  const calls = callsOf(join(dir, "calls.jsonl"));
  const onDesk = (name) =>
    meta.targets?.[name]?.onDesk ?? /^desk(:|$)/.test(name);
  const legacy = meta.rubric == null;
  if (!legacy && meta.rubric !== RUBRIC_ID)
    throw new Error(`Unsupported rubric ${meta.rubric} in ${dir}.`);
  const callsById = Map.groupBy(calls, (c) => c.id);
  const saved = [...rowsOf(join(dir, "answers.jsonl")).values()];
  const plans = semanticPlans(meta, saved, verdicts);
  const answers = saved.map((a) => {
    const judgment = verdicts.get(a.id);
    if (judgment && judgment.rubric !== meta.rubric)
      throw new Error(`Judgment and run rubrics differ for ${a.id}.`);
    const base = byCase.get(a.case);
    const target = { ...meta.targets?.[a.target], onDesk: onDesk(a.target) };
    const c = legacy ? base : caseForTarget(base, a.variant, target);
    if (
      !legacy &&
      (!c ||
        a.rubric !== meta.rubric ||
        a.keyHash !== keyHash(c) ||
        (judgment && judgment.keyHash !== a.keyHash))
    ) {
      throw new Error(
        `Stale wording key in ${a.id}; use the rubric and source facts recorded for this run.`,
      );
    }
    const evidence = callsById.get(a.id) ?? [];
    const behaviour =
      legacy &&
      evidence.find((call) => call.task === "behaviour" && call.votes);
    const criteria = requiredCriteria(
      c,
      target.onDesk,
      behaviour ? "covers" in behaviour.votes : undefined,
    );
    const votes = latestVotes(evidence);
    const inPlan = plans.get(a.target)?.has(a.id) ?? false;
    const row = {
      ...a,
      inPlan,
      spec: c,
      run: meta.run,
      legacy,
      criteria,
      failed:
        legacy && Array.isArray(a.failed) ? a.failed : recheck(a, c, target),
      verdicts: judgment?.verdicts ?? null,
      reasons: votes.filter((v) => v.v !== "PASS"),
      unknownCauses: criteria.flatMap((name) => {
        if (!judgment || resolved(judgment.verdicts?.[name])) return [];
        const relevant = votes.filter((v) => v.name === name);
        const causes = [
          ...new Set(relevant.map((v) => v.issue).filter(Boolean)),
        ];
        return causes.length
          ? causes
          : [relevant.length ? "no consensus" : "missing vote evidence"];
      }),
    };
    row.accurate = inPlan ? outcome(row, "accurate") : "OUT_OF_PLAN";
    row.allRight = inPlan ? outcome(row, "allRight") : "OUT_OF_PLAN";
    return row;
  });
  const usd = calls.reduce((s, c) => s + (c.usd ?? 0), 0);
  return { dir, meta, answers, plans, usd };
}

const runs = dirs.map(load);
const [main] = runs;

/** 95% Wilson interval for k of n. */
function wilson(k, n) {
  if (!n) return [0, 0];
  const z = 1.96;
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

const judgedFails = (a) =>
  Object.entries(a.verdicts ?? {})
    .filter(([, v]) => v === "FAIL")
    .map(([n]) => `judge: ${n}`);
const problems = (a) => [...a.failed, ...judgedFails(a)];
const ok = (a) => a.allRight === "PASS";
const accurate = (a) => a.accurate === "PASS";
const completedAnswer = (a) => !a.error;
const wording = (a) => `${a.case}|${a.variant}`;
const repetition = (a) => `${wording(a)}|${a.rep}`;
const decisive = (metric) => (a) => resolved(a[metric]);

function matched(groups, pick, key = repetition) {
  if (!groups.length) return [];
  const sets = groups.map((group) => new Set(group.filter(pick).map(key)));
  const shared = new Set(
    [...sets[0]].filter((k) => sets.every((set) => set.has(k))),
  );
  return groups.map((group) =>
    group.filter((a) => pick(a) && shared.has(key(a))),
  );
}

function targetEntries(run) {
  const groups = Map.groupBy(run.answers, (a) => a.target);
  const targets = new Set([
    ...groups.keys(),
    ...Object.keys(run.meta.planned ?? {}),
    ...run.plans.keys(),
    ...Object.keys(run.meta.targets ?? {}),
  ]);
  return [...targets].map((target) => ({
    run,
    target,
    answers: groups.get(target) ?? [],
    judgePlan: run.plans.get(target) ?? new Set(),
  }));
}

function coverage({ run, target, answers, judgePlan }) {
  const planned = run.meta.planned?.[target];
  const eligible = answers.filter((a) => a.inPlan);
  const unresolved = (metric) => {
    const count = (state) => eligible.filter((a) => a[metric] === state).length;
    return `${count("PENDING")} pending, ${count("UNKNOWN")} incomplete`;
  };
  const judgments = eligible.filter((a) => a.verdicts);
  const complete = judgments.filter((a) =>
    a.criteria.every((n) => resolved(a.verdicts[n])),
  ).length;
  const issues = Map.groupBy(
    judgments.flatMap((a) => a.unknownCauses),
    (cause) => cause,
  );
  const reasonCounts = [...issues]
    .map(([cause, rows]) => `${rows.length} ${cause}`)
    .join(", ");
  return [
    `${planned ? new Set(planned).size : "unknown"} planned, ${answers.filter(completedAnswer).length} generated, ${answers.filter((a) => a.error).length} request errors`,
    `${judgePlan.size} ${run.meta.rubric ? "planned for judging" : "in inferred historical judging scope"}, ${answers.length - eligible.length} out of judging scope, ${judgePlan.size - eligible.length} missing answer rows in judging scope`,
    `${complete} fully judged, ${judgments.length - complete} partial judgments${reasonCounts ? " (" + reasonCounts + ")" : ""}`,
    `accurate: ${unresolved("accurate")}; all right: ${unresolved("allRight")}`,
  ].join("; ");
}

function compatible(runs) {
  if (new Set(runs.map((run) => run.meta.rubric ?? "legacy")).size > 1)
    throw new Error(
      "Comparison requires one rubric version. Report these runs separately.",
    );
}
function completeCoverage(entries, count) {
  return count > 0 && entries.every((e) => e.judgePlan.size === count);
}

function comparisonIssue(entries) {
  if (entries.length < 2) return "";
  const pinned = entries.map(
    ({ run, target }) => run.meta.targets?.[target] ?? {},
  );
  if (new Set(pinned.map((t) => Boolean(t.comparisonPrompt))).size > 1)
    return "The identity modes differ.";
  const prompts = pinned.map((t) => t.comparisonPrompt ?? t.prompt?.full);
  if (new Set(prompts.filter(Boolean)).size > 1)
    return "The full prompts differ.";
  const panels = pinned.map((t) =>
    t.panel?.length ? JSON.stringify(t.panel) : null,
  );
  if (new Set(panels.filter(Boolean)).size > 1)
    return "The judge panels differ.";
  if (
    entries.some((e) => e.run.meta.rubric) &&
    (prompts.some((p) => !p) || panels.some((p) => !p))
  )
    return "A full prompt hash or judge panel is missing.";
  return "";
}

const rubricOf = (run) =>
  run.meta.rubric ??
  "legacy (saved checks and original votes; comparison metadata may be unavailable)";

const share = (xs, pass) => {
  const by = Map.groupBy(xs, wording);
  let k = 0;
  for (const group of by.values())
    k += group.filter(pass).length / group.length;
  return [k, by.size];
};

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (ch) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        ch
      ],
  );
const pct = (x) => `${Math.round(x * 100)}%`;
const rateParts = (k, n) => {
  const [lo, hi] = wilson(k, n);
  return [
    `${Number.isInteger(k) ? k : k.toFixed(1)}/${n}`,
    `${pct(k / n)} (${pct(lo)}–${pct(hi)})`,
  ];
};
const rate = (k, n) => {
  if (!n) return "—";
  const [count, share] = rateParts(k, n);
  return `<b>${count}</b> <span class="dim">${share}</span>`;
};

function percentile(xs, q) {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))] : null;
}
const secs = (ms) => (ms == null ? "—" : `${(ms / 1000).toFixed(1)}s`);

const STYLE = `
:root{--bg:#fbfaf7;--fg:#1d1c1a;--dim:#6b6760;--line:#e3dfd6;--bad:#b3261e;--good:#1e6b3a;--card:#fff;--accent:#2f5d8a}
@media (prefers-color-scheme:dark){:root{--bg:#141412;--fg:#ecebe6;--dim:#a19d94;--line:#2c2b27;--bad:#f2766b;--good:#6fcf8f;--card:#1c1b19;--accent:#8ab4e0}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif}
main{max-width:1100px;margin:0 auto;padding:24px 16px 64px}h1{font-size:22px;margin:0 0 4px}h2{font-size:17px;margin:32px 0 8px}
.dim{color:var(--dim)}table{border-collapse:collapse;width:100%;font-size:14px}th,td{border-bottom:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}
th{font-weight:600}.bad{color:var(--bad)}.good{color:var(--good)}code,pre{font:13px/1.45 ui-monospace,monospace}
pre{white-space:pre-wrap;background:var(--card);border:1px solid var(--line);border-radius:6px;padding:10px;margin:6px 0}
details{border:1px solid var(--line);border-radius:8px;padding:8px 12px;margin:8px 0;background:var(--card)}summary{cursor:pointer}
.wrap{overflow-x:auto}
.cols{display:grid;grid-template-columns:1fr 1fr;gap:12px}@media (max-width:700px){.cols{grid-template-columns:1fr}}h3{font-size:14px;margin:8px 0 0}`;

function reportPage(run) {
  const { meta, answers, usd } = run;
  const entries = targetEntries(run);
  const targets = entries.map((e) => e.target);
  const crit = [
    ...new Set(answers.flatMap((a) => Object.keys(a.verdicts ?? {}))),
  ];
  const head = Object.entries(meta.targets ?? {})
    .map(
      ([t, m]) =>
        `<li><b>${esc(t)}</b>: ${esc(m.model)} (${esc(m.maker)}), prompt ${esc(m.prompt?.full)} · rules ${esc(m.prompt?.rules)} · facts ${esc(m.prompt?.facts)}</li>`,
    )
    .join("");

  const summary = entries
    .map((entry) => {
      const t = entry.target;
      const as = entry.answers.filter(completedAnswer);
      const body = as.filter(decisive("accurate"));
      const whole = as.filter(decisive("allRight"));
      const cells = crit
        .map((n) => {
          const js = as.filter((a) => a.inPlan && resolved(a.verdicts?.[n]));
          return `<td>${rate(js.filter((a) => a.verdicts[n] === "PASS").length, js.length)}</td>`;
        })
        .join("");
      return `<tr><th>${esc(t)}</th><td>${esc(coverage(entry))}</td><td>${rate(as.filter((a) => !a.failed.length).length, as.length)}</td>${cells}<td>${rate(body.filter(accurate).length, body.length)}</td><td>${rate(whole.filter(ok).length, whole.length)}</td><td>${secs(
        percentile(
          as.map((a) => a.firstTokenMs),
          0.5,
        ),
      )} / ${secs(
        percentile(
          as.map((a) => a.firstTokenMs),
          0.9,
        ),
      )}</td></tr>`;
    })
    .join("");

  const kinds = [...new Set(answers.map((a) => a.kind))];
  const byKind = kinds
    .map(
      (k) =>
        `<tr><th>${esc(k)}</th>${targets
          .map((t) => {
            const as = answers.filter(
              (a) => a.target === t && a.kind === k && resolved(a.allRight),
            );
            return `<td>${rate(as.filter(ok).length, as.length)}</td>`;
          })
          .join("")}</tr>`,
    )
    .join("");

  const caseRows = [...new Set(answers.map((a) => a.case))]
    .map((id) => {
      const cells = targets
        .map((t) => {
          const as = answers.filter(
            (a) => a.target === t && a.case === id && !a.error,
          );
          const done = as.filter(decisive("allRight"));
          const good = done.filter(ok).length;
          const why = [...new Set(as.flatMap(problems))];
          return `<td class="${!done.length ? "" : good === done.length ? "good" : "bad"}">${done.length ? `${good}/${done.length}` : "—"}${why.length ? ` <span class="dim">${esc(why.join("; "))}</span>` : ""}</td>`;
        })
        .join("");
      return `<tr><th>${esc(id)} <span class="dim">${esc(byCase.get(id)?.kind ?? "")}</span></th>${cells}</tr>`;
    })
    .join("");

  const failing = answers
    .filter((a) => a.error || a.failed.length || (a.inPlan && !ok(a)))
    .map(
      (
        a,
      ) => `<details><summary><b>${esc(a.target)}</b> ${esc(a.case)} v${a.variant} r${a.rep}: <span class="bad">${esc(a.error ?? (problems(a).join("; ") || a.allRight))}</span></summary>
<pre>${esc(a.turns.map((t) => `${t.role === "user" ? "Q" : "A"}: ${t.content}`).join("\n"))}</pre>
<pre>${esc(a.answer || "(no answer)")}</pre>
<p class="dim">Suggested: ${esc(a.next.join(" · ") || "none")}</p>
${a.raw ? `<details><summary class="dim">What the model wrote, before the site's parsing</summary><pre>${esc(a.raw)}</pre></details>` : ""}
${a.reasons.length ? `<ul>${a.reasons.map((r) => `<li><b>${esc(r.name)}</b> ${esc(r.v)} <span class="dim">(${esc(r.judge)})</span>: ${esc(r.why)}</li>`).join("")}</ul>` : ""}</details>`,
    )
    .join("");

  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Eval ${esc(meta.run)}</title><style>${STYLE}</style></head><body><main>
<h1>Eval run ${esc(meta.run)}</h1>
<p class="dim">${esc(meta.started ?? "")} · rubric ${esc(rubricOf(run))} · commit ${esc(meta.sha ?? "?")} · Ollama ${esc(meta.ollama ?? "—")} · judges spent $${usd.toFixed(3)}</p>
<ul>${head}</ul>
<p class="dim">Intervals are 95% Wilson, treating answers as independent; wordings of one question are not, so read them as a floor on the uncertainty. Rates use conclusive results for each metric. An observed failure decides the outcome. A pass requires every applicable judgment. Blank answers fail both metrics. Request errors are counted separately.</p>
<h2>By target</h2><div class="wrap"><table><tr><th></th><th>Coverage (answer rows)</th><th>code checks</th>${crit.map((n) => `<th>judge: ${esc(n)}</th>`).join("")}<th>accurate</th><th>judged and all right</th><th>first word p50 / p90</th></tr>${summary}</table></div>
<h2>Judged answers, by kind</h2><div class="wrap"><table><tr><th></th>${targets.map((t) => `<th>${esc(t)}</th>`).join("")}</tr>${byKind}</table></div>
<h2>By case</h2><p class="dim">All-right passes among conclusive outcomes for the case.</p><div class="wrap"><table><tr><th></th>${targets.map((t) => `<th>${esc(t)}</th>`).join("")}</tr>${caseRows}</table></div>
<h2>Every answer with a problem</h2>${failing || "<p>None.</p>"}
</main></body></html>`;
}

function comparePage(before, after) {
  compatible([before, after]);
  const key = (a) => `${a.target}|${wording(a)}`;
  const groups = [before.answers, after.answers];
  const inBoth = (pick) => matched(groups, pick, (a) => `${key(a)}|${a.rep}`);
  const [CB, CA] = inBoth(completedAnswer);
  const [B, A] = inBoth(decisive("allRight"));
  const targets = [
    ...new Set(
      [before, after].flatMap((run) => targetEntries(run).map((e) => e.target)),
    ),
  ];
  const crit = [
    ...new Set([...CB, ...CA].flatMap((a) => Object.keys(a.verdicts ?? {}))),
  ];
  const of = (xs, t, id) =>
    xs.filter((a) => a.target === t && (id === undefined || a.case === id));
  const everyTime = (xs) => {
    const groups = [...Map.groupBy(xs, key).values()];
    return rate(groups.filter((g) => g.every(ok)).length, groups.length);
  };
  const line = (label, f, [xb, xa] = [B, A]) =>
    `<tr><th>${label}</th>${targets.map((t) => `<td>${f(of(xb, t))}</td><td>${f(of(xa, t))}</td>`).join("")}</tr>`;
  const numbers = [
    line(
      "code checks",
      (xs) => rate(xs.filter((a) => !a.failed.length).length, xs.length),
      [CB, CA],
    ),
    ...crit.map((n) =>
      line(
        `judge: ${esc(n)}`,
        (xs) => rate(...share(xs, (a) => a.verdicts[n] === "PASS")),
        inBoth((a) => !a.error && a.inPlan && resolved(a.verdicts?.[n])),
      ),
    ),
    line(
      "accurate",
      (xs) => rate(...share(xs, accurate)),
      inBoth(decisive("accurate")),
    ),
    line("judged and all right", (xs) => rate(...share(xs, ok))),
    line("wordings right on every matched repetition", everyTime),
  ].join("");

  /** Judged answers where both runs have them, else every answer, by its checks. */
  const pairOf = (t, id) => {
    const judged = [of(B, t, id), of(A, t, id)];
    return judged.every((xs) => xs.length)
      ? { judged: true, b: judged[0], a: judged[1] }
      : { judged: false, b: of(CB, t, id), a: of(CA, t, id) };
  };
  const passes = (p, a) => (p.judged ? ok(a) : !a.failed.length);
  const score = (p, xs) =>
    xs.length ? xs.filter((a) => passes(p, a)).length / xs.length : null;
  const tally = (p) =>
    [p.b, p.a]
      .map((xs) => `${xs.filter((a) => passes(p, a)).length}/${xs.length}`)
      .join(" → ");
  const cases = [...new Set(CA.map((a) => a.case))];
  const caseRows = cases
    .map(
      (id) =>
        `<tr><th>${esc(id)} <span class="dim">${esc(byCase.get(id)?.kind ?? "")}</span></th>${targets
          .map((t) => {
            const p = pairOf(t, id);
            const [sb, sa] = [score(p, p.b), score(p, p.a)];
            const cls =
              sb == null || sa == null
                ? ""
                : sa > sb
                  ? "good"
                  : sa < sb
                    ? "bad"
                    : "";
            return `<td class="${cls}">${p.a.length ? tally(p) : "—"}${p.judged ? "" : ' <span class="dim">checks only</span>'}</td>`;
          })
          .join("")}</tr>`,
    )
    .join("");

  const verdict = (a) =>
    !a.verdicts && !a.failed.length
      ? "checks passed, not judged"
      : ok(a)
        ? "all right"
        : `<span class="bad">${esc(problems(a).join("; ") || a.allRight)}</span>`;
  const shown = (a) =>
    `<pre>${esc(a.answer)}</pre><p class="dim">${verdict(a)} · suggested: ${esc(a.next.join(" · ") || "none")}</p>`;
  const byRep = (xs, v) =>
    xs.filter((a) => a.variant === v).sort((x, y) => x.rep - y.rep);
  const answers = targets
    .flatMap((t) =>
      cases.map((id) => {
        const p = pairOf(t, id);
        if (!p.a.length) return "";
        const changed = score(p, p.a) !== score(p, p.b);
        return `<details${changed ? " open" : ""}><summary><b>${esc(t)}</b> ${esc(id)}: ${tally(p)}${p.judged ? "" : " (checks only)"}</summary>${[
          ...new Set(p.a.map((x) => x.variant)),
        ]
          .map(
            (v) =>
              `<pre>${esc(
                byRep(p.a, v)[0]
                  .turns.map(
                    (u) => `${u.role === "user" ? "Q" : "A"}: ${u.content}`,
                  )
                  .join("\n"),
              )}</pre><div class="cols"><div><h3>before</h3>${byRep(p.b, v).map(shown).join("")}</div><div><h3>after</h3>${byRep(p.a, v).map(shown).join("")}</div></div>`,
          )
          .join("")}</details>`;
      }),
    )
    .join("");

  const prompt = (run, t) => run.meta.targets?.[t]?.prompt?.full ?? "?";
  const heads = targets
    .map(
      (t) =>
        `<li><b>${esc(t)}</b>: prompt ${esc(prompt(before, t))} → ${esc(prompt(after, t))}${prompt(before, t) === prompt(after, t) ? " (same prompt)" : ""}</li>`,
    )
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Compare ${esc(before.meta.run)} and ${esc(after.meta.run)}</title><style>${STYLE}</style></head><body><main>
<h1>Before and after</h1>
<p class="dim">Before: run ${esc(before.meta.run)}, commit ${esc(before.meta.sha ?? "?")} · After: run ${esc(after.meta.run)}, commit ${esc(after.meta.sha ?? "?")}</p>
<ul>${heads}</ul>
<p class="dim">Rubric ${esc(rubricOf(before))}. All comparisons match target, question, wording and repetition. The ${CB.length} successful request pairs yielded ${B.length} pairs with conclusive whole-response scores. Accuracy and whole-response rates weight each wording equally. Diagnostic Wilson intervals treat wordings as independent.</p>
${[before, after]
  .map(
    (run) =>
      `<ul>${targetEntries(run)
        .map(
          (entry) =>
            `<li>${esc(run.meta.run)} · ${esc(entry.target)} · ${esc(coverage(entry))}</li>`,
        )
        .join("")}</ul>`,
  )
  .join("")}
<h2>Numbers</h2><div class="wrap"><table><tr><th></th>${targets.map((t) => `<th>${esc(t)} before</th><th>${esc(t)} after</th>`).join("")}</tr>${numbers}</table></div>
<h2>By case</h2><p class="dim">Judged and all right where both runs judged the case, else code checks.</p><div class="wrap"><table><tr><th></th>${targets.map((t) => `<th>${esc(t)}</th>`).join("")}</tr>${caseRows}</table></div>
<h2>Answers</h2><p class="dim">Open where the share right changed.</p>${answers}
</main></body></html>`;
}

/**
 * Judged answers first, so marks can be held against the judges', then the
 * rest; each part in an order fixed by a hash of the id, so the first marks
 * are a spread of targets and kinds rather than one target's first cases.
 */
const reviewOrder = (all) => {
  const h = (a) =>
    createHash("sha256").update(`${a.run}|${a.id}`).digest("hex");
  return all
    .map((a) => ({ a, k: `${a.verdicts ? 0 : 1}${h(a)}` }))
    .sort((x, y) => (x.k < y.k ? -1 : 1))
    .map(({ a }) => a);
};

function board(runs) {
  compatible(runs);
  const entries = runs.flatMap(targetEntries);
  const groups = entries.map((e) => e.answers);
  const all = matched(groups, completedAnswer);
  const body = matched(groups, decisive("accurate"));
  const whole = matched(groups, decisive("allRight"));
  const crit = [
    ...new Set(
      groups.flatMap((xs) => xs.flatMap((a) => Object.keys(a.verdicts ?? {}))),
    ),
  ];
  const votes = new Map(
    crit.map((name) => [
      name,
      matched(
        groups,
        (a) => !a.error && a.inPlan && resolved(a.verdicts?.[name]),
      ),
    ]),
  );
  const count = body[0]?.length ?? 0;
  const complete = completeCoverage(entries, count);
  const rows = entries.map((e, index) => {
    const [k, n] = share(body[index], accurate);
    return { e, index, score: n ? k / n : 0 };
  });
  const issue = comparisonIssue(entries);
  if (complete && !issue) rows.sort((a, b) => b.score - a.score);
  const median = (xs) => percentile(xs, 0.5);
  const lines = rows.map(({ e, index }) => {
    const t = e.run.meta.targets?.[e.target] ?? {};
    const generated = all[index];
    const tok = median(generated.map((a) => a.tokPerSec));
    return {
      target: e.target,
      model: t.model ?? "",
      run: e.run.meta.run,
      think: e.run.meta.args?.think,
      extra:
        e.run.meta.args?.extra && e.run.meta.args.extra !== "{}"
          ? e.run.meta.args.extra
          : "",
      prompt: t.prompt?.full ?? "?",
      coverage: coverage(e),
      cells: [
        share(body[index], accurate),
        share(whole[index], ok),
        ...crit.map((name) =>
          share(votes.get(name)[index], (a) => a.verdicts[name] === "PASS"),
        ),
        share(generated, (a) => !a.failed.length),
      ],
      speed: `${secs(median(generated.map((a) => a.firstTokenMs)))} / ${secs(median(generated.map((a) => a.totalMs)))}`,
      tok: tok == null ? "—" : tok.toFixed(1),
    };
  });
  const prompts = new Set(
    entries.map((e) => e.run.meta.targets?.[e.target]?.prompt?.rules),
  );
  return {
    note: `${issue ? issue + " Model ranking withheld." : complete ? "Ranked by accurate on the recorded scope." : "Partial coverage; model ranking withheld."} Rubric ${rubricOf(runs[0])}. Matched repetitions: ${count} accurate, ${whole[0]?.length ?? 0} all right, ${all[0]?.length ?? 0} generated. Each metric uses the same case, wording and repetition across targets, weighting each wording once. Intervals are descriptive 95% Wilson intervals. Use the paired question-cluster interval for model decisions.${prompts.size > 1 ? " Prompt rules differ." : ""}`,
    heads: [
      "coverage by target",
      "accurate",
      "judged and all right",
      ...crit.map((n) => `judge: ${n}`),
      "code checks",
      "first word / whole answer, p50",
      "tok/s p50",
    ],
    lines,
  };
}

const settingOf = (l, code = (s) => s) =>
  [l.think ? `think ${l.think}` : "", l.extra ? code(l.extra) : ""]
    .filter(Boolean)
    .join(" · ") || "production settings";

function boardPage(b) {
  const body = b.lines
    .map(
      (l) =>
        `<tr><th>${esc(l.target)} <span class="dim">${esc(l.model)}</span><br><span class="dim">run ${esc(l.run)} · ${esc(settingOf(l))} · prompt ${esc(l.prompt)}</span></th><td>${esc(l.coverage)}</td>${l.cells.map((c) => `<td>${rate(...c)}</td>`).join("")}<td>${l.speed}</td><td>${l.tok}</td></tr>`,
    )
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Model board</title><style>${STYLE}</style></head><body><main>
<h1>Model board</h1>
<p class="dim">${esc(b.note)}</p>
<div class="wrap"><table><tr><th></th>${b.heads.map((h) => `<th>${esc(h)}</th>`).join("")}</tr>${body}</table></div>
</main></body></html>`;
}

/** The same table in Markdown, for a write-up that has to render on GitHub. */
function boardMarkdown(b) {
  const cell = ([k, n]) => {
    if (!n) return "—";
    const [count, share] = rateParts(k, n);
    return `**${count}** ${share}`;
  };
  const row = (xs) => `| ${xs.join(" | ")} |`;
  return [
    b.note,
    "",
    row(["", ...b.heads]),
    row(["", ...b.heads].map(() => "---")),
    ...b.lines.map((l) =>
      row([
        `**${l.target.endsWith(l.model) ? l.target : `${l.target} (${l.model})`}**<br>run ${l.run} · ${settingOf(l, (s) => `\`${s}\``)} · prompt ${l.prompt}`,
        l.coverage,
        ...l.cells.map(cell),
        l.speed,
        l.tok,
      ]),
    ),
    "",
  ].join("\n");
}

/**
 * Two targets wording by wording: the mean gap in accurate share, with a 95%
 * interval from resampling whole questions, since a question's wordings
 * aren't independent.
 */
function paired(runs) {
  compatible(runs);
  const entries = runs.flatMap(targetEntries);
  if (entries.length !== 2) {
    console.error(
      `--paired needs two targets; these runs hold ${entries.length}`,
    );
    process.exit(1);
  }
  const groups = matched(
    entries.map((e) => e.answers),
    decisive("accurate"),
  );
  const summary = entries.map((e) => `${e.target} · ${coverage(e)}`).join("\n");
  const issue = comparisonIssue(entries);
  if (issue) return `${issue} No paired estimate.\n${summary}`;
  if (!groups[0].length)
    return `No matched repetitions with conclusive accuracy. No paired estimate.\n${summary}`;
  const [first, second] = groups.map(
    (xs) =>
      new Map(
        [...Map.groupBy(xs, wording)].map(([key, rows]) => [
          key,
          rows.filter(accurate).length / rows.length,
        ]),
      ),
  );
  const gaps = [...first.keys()]
    .filter((w) => second.has(w))
    .map((w) => ({
      question: w.split("|")[0],
      d: first.get(w) - second.get(w),
    }));
  const questions = Map.groupBy(gaps, (g) => g.question);
  const ids = [...questions.keys()];
  const mean = (gs) => gs.reduce((s, g) => s + g.d, 0) / gs.length;
  // Seeded, so the interval reads the same every time.
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const draws = Array.from({ length: 10_000 }, () =>
    mean(
      ids.flatMap(() => questions.get(ids[Math.floor(random() * ids.length)])),
    ),
  ).sort((x, y) => x - y);
  const points = (x) => (x * 100).toFixed(1);
  const count = (keep) => gaps.filter(keep).length;
  const shareOf = (rows, keep) => {
    const [k, n] = share(rows.filter(keep), accurate);
    return n ? `${pct(k / n)} of ${n}` : "—";
  };
  const categories = [
    ["dev", (a) => !a.holdout],
    ["holdout rephrasings", (a) => a.holdout && !a.fresh],
    ["fresh intents", (a) => a.fresh],
    ...[...new Set(CASES.map((c) => c.kind))].map((kind) => [
      kind,
      (a) => a.kind === kind,
    ]),
  ];
  const row = (xs) => `| ${xs.join(" | ")} |`;
  return [
    `Rubric ${rubricOf(runs[0])}. ${groups[0].length} matched repetitions with conclusive accuracy.${completeCoverage(entries, groups[0].length) ? "" : " Partial coverage; the estimate describes the matched subset only."}\n${summary}`,
    `Accurate, ${entries[0].target} minus ${entries[1].target}, over ${gaps.length} wordings in ${ids.length} questions: ${points(mean(gaps))} points, 95% interval ${points(draws[250])} to ${points(draws[9749])}. Higher for the first on ${count((g) => g.d > 0)} wordings, for the second on ${count((g) => g.d < 0)}, level on ${count((g) => g.d === 0)}.`,
    "",
    row(["accurate", ...entries.map((e) => e.target)]),
    row(["---", ...entries.map(() => "---")]),
    ...categories.map(([label, keep]) =>
      row([label, ...groups.map((xs) => shareOf(xs, keep))]),
    ),
    "",
  ].join("\n");
}

function reviewPage(all) {
  const items = reviewOrder(all).map((a) => {
    const c = a.spec;
    return {
      id: `${a.run}|${a.id}`,
      target: a.target,
      model: a.model,
      case: a.case,
      kind: a.kind,
      turns: a.turns,
      answer: a.answer,
      next: a.next,
      expect: c?.expect ?? null,
      points: c?.points ?? [],
      draft: c?.draft ?? null,
      checks: a.error ? [a.error] : problems(a),
    };
  });
  const data = JSON.stringify(items).replace(/</g, "\\u003c");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Review answers</title><style>${STYLE}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:12px 0}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}button{font:inherit;padding:8px 14px;border-radius:8px;border:1px solid var(--line);background:var(--card);color:var(--fg);cursor:pointer}
button[aria-pressed="true"]{outline:2px solid var(--accent)}textarea{width:100%;min-height:64px;font:inherit;padding:8px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--fg)}
.answer{white-space:pre-wrap;font-size:16px}label{font-weight:600}</style></head><body><main>
<h1>Review answers</h1>
<p class="dim">Mark each answer as you'd judge it, with a one-line note on what's wrong. Keys: <kbd>p</kbd> pass, <kbd>f</kbd> fail, <kbd>s</kbd> skip, <kbd>n</kbd> note, <kbd>j</kbd>/<kbd>k</kbd> next and back. Marks stay in this browser until you export them.</p>
<div class="row"><span id="progress" aria-live="polite"></span><button id="export" type="button">Export labels.json</button><label><input type="checkbox" id="unmarked"> Unmarked only</label><label><input type="checkbox" id="show"> Show model and checks</label></div>
<div class="card"><p class="dim" id="where"></p><div id="convo"></div><p><label>Answer</label></p><div class="answer" id="answer"></div><p class="dim" id="next"></p>
<details><summary>What a good answer holds</summary><div id="ref"></div></details>
<div id="checks" hidden></div>
<div class="row" role="group" aria-label="Mark"><button id="pass" type="button" aria-pressed="false">Pass (p)</button><button id="fail" type="button" aria-pressed="false">Fail (f)</button><button id="skip" type="button">Skip (s)</button><button id="prev" type="button">Back (k)</button><button id="fwd" type="button">Next (j)</button></div>
<p><label for="note">Note</label></p><textarea id="note" placeholder="What's wrong, in a line"></textarea></div>
<script type="application/json" id="data">${data}</script>
<script>
const items = JSON.parse(document.getElementById("data").textContent);
const KEY = "eval-labels";
let labels = {};
try { labels = JSON.parse(localStorage.getItem(KEY) || "{}"); } catch {}
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(labels)); } catch {} };
let i = 0;
const $ = (id) => document.getElementById(id);
const text = (el, s) => { el.textContent = s; };
function visible() { return $("unmarked").checked ? items.filter((x) => !labels[x.id]) : items; }
function show() {
  const list = visible();
  if (!list.length) { text($("where"), "Nothing left to mark."); return; }
  i = Math.max(0, Math.min(i, list.length - 1));
  const it = list[i];
  const l = labels[it.id] || {};
  text($("where"), it.case + " · " + it.kind);
  $("convo").replaceChildren(...it.turns.map((t) => { const p = document.createElement("p"); p.textContent = (t.role === "user" ? "Visitor: " : "Assistant: ") + t.content; if (t.role !== "user") p.className = "dim"; return p; }));
  text($("answer"), it.answer || "(no answer)");
  text($("next"), "Suggested next: " + (it.next.join(" · ") || "none"));
  const ref = [];
  if (it.expect) ref.push("Expected: " + it.expect);
  if (it.points.length) ref.push("Points: " + it.points.join(" · "));
  if (it.draft) ref.push("Draft answer: " + it.draft);
  $("ref").replaceChildren(...ref.map((s) => { const p = document.createElement("p"); p.textContent = s; return p; }));
  $("checks").hidden = !$("show").checked;
  text($("checks"), it.target + " (" + it.model + ") · " + (it.checks.length ? "Checks failed: " + it.checks.join("; ") : "Checks: all passed"));
  $("pass").setAttribute("aria-pressed", String(l.label === "pass"));
  $("fail").setAttribute("aria-pressed", String(l.label === "fail"));
  $("note").value = l.note || "";
  const marked = items.filter((x) => labels[x.id]).length;
  text($("progress"), (i + 1) + " of " + list.length + " shown · " + marked + " of " + items.length + " marked");
}
function mark(label) {
  const it = visible()[i]; if (!it) return;
  labels[it.id] = { label, note: $("note").value.trim(), at: new Date().toISOString() };
  save();
  if (!$("unmarked").checked) i++;
  show();
}
$("pass").onclick = () => mark("pass");
$("fail").onclick = () => mark("fail");
$("skip").onclick = () => { i++; show(); };
$("fwd").onclick = () => { i++; show(); };
$("prev").onclick = () => { i--; show(); };
$("unmarked").onchange = () => { i = 0; show(); };
$("show").onchange = show;
$("note").oninput = () => { const it = visible()[i]; if (it && labels[it.id]) { labels[it.id].note = $("note").value.trim(); save(); } };
$("export").onclick = () => {
  const out = items.filter((x) => labels[x.id]).map((x) => ({ id: x.id, case: x.case, target: x.target, ...labels[x.id] }));
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(out, null, 2)], { type: "application/json" }));
  a.download = "labels.json"; a.click();
};
document.addEventListener("keydown", (e) => {
  if (e.target === $("note")) { if (e.key === "Escape") $("note").blur(); return; }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === "p") mark("pass"); else if (k === "f") mark("fail"); else if (k === "s" || k === "j") { i++; show(); }
  else if (k === "k") { i--; show(); } else if (k === "n") { e.preventDefault(); $("note").focus(); }
});
show();
</script></main></body></html>`;
}

if (mode === "--compare") {
  const out = join(runs[1].dir, "compare.html");
  writeFileSync(out, comparePage(runs[0], runs[1]));
  console.log(out);
} else if (mode === "--board") {
  const b = board(runs);
  const out = join(dirname(runs[0].dir), "board");
  writeFileSync(`${out}.html`, boardPage(b));
  writeFileSync(`${out}.md`, boardMarkdown(b));
  console.log(`${out}.html\n${out}.md`);
} else if (mode === "--paired") {
  console.log(paired(runs));
} else {
  writeFileSync(join(main.dir, "report.html"), reportPage(main));
  writeFileSync(
    join(main.dir, "review.html"),
    reviewPage(runs.flatMap((r) => r.answers.filter((a) => !a.error))),
  );
  console.log(
    `${join(main.dir, "report.html")}\n${join(main.dir, "review.html")}`,
  );
}
