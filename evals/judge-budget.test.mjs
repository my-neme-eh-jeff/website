import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { JudgeBudgetError, makeBudgetedJudge } from "./judge-budget.mjs";
import { chat, judgeRates } from "./llm.mjs";

const judge = { provider: "test", model: "model" },
  messages = [{ role: "user", content: "Synthetic test" }];
const rates = {
  context: 10,
  in: 0.001,
  cached: 0.0005,
  write: 0.001,
  out: 0.000001,
  request: 0,
};
const valid = {
  text: "PASS",
  usage: { in: 1, out: 2 },
  reportedUsd: 0.0005,
  usd: 0.001002,
};
function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "budget-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let calls = 0;
  const args = {
    dir,
    budget: 0.0131,
    floor: 1,
    quote: async () => rates,
    balance: async () => 2,
    send: async (j, m, opts) => {
      calls++;
      assert.equal(opts.retries, 0);
      return valid;
    },
    ...options,
  };
  return {
    dir,
    args,
    resumed: (overrides = {}) => makeBudgetedJudge({ ...args, ...overrides }),
    count: () => calls,
  };
}
const rejectsBudget = (promise, re) =>
  assert.rejects(
    promise,
    (e) => e instanceof JudgeBudgetError && e.budgetStop && re.test(e.message),
  );

test("a conservative full-context reservation and prior debits survive process restarts", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 2; i++) {
    const answer = await f.resumed()(judge, messages);
    assert.ok(answer.budgetDebitUsd >= valid.usd);
    assert.equal(answer.usd, valid.reportedUsd);
  }
  await rejectsBudget(f.resumed()(judge, messages), /Cumulative judge budget/);
  assert.equal(f.count(), 2);
  await rejectsBudget(f.resumed({ budget: 1 })(judge, messages), /differs/);
});

test("account floor includes settled debits even if the balance has not updated", async (t) => {
  const f = fixture(t, { budget: 1, balance: async () => 1.0121 });
  await f.resumed()(judge, messages);
  await rejectsBudget(f.resumed()(judge, messages), /account floor/);
  assert.equal(f.count(), 1);
});

test("a concurrent caller cannot dispatch against another process's reservation", async (t) => {
  const f = fixture(t);
  let signal, release;
  const started = new Promise((resolve) => (signal = resolve)),
    finish = new Promise((resolve) => (release = resolve));
  const first = f.resumed({
    send: async () => {
      signal();
      await finish;
      return valid;
    },
  })(judge, messages);
  await started;
  try {
    await rejectsBudget(
      f.resumed()(judge, messages),
      /outstanding reservation/,
    );
  } finally {
    release();
    await first;
  }
  assert.equal(f.count(), 0);
});

test("an ambiguous charge blocks queued calls and a restart", async (t) => {
  const f = fixture(t);
  let dispatched = 0;
  const send = f.resumed({
    send: async () => {
      dispatched++;
      throw Error("lost response");
    },
  });
  await Promise.all([
    rejectsBudget(send(judge, messages), /reservation/),
    rejectsBudget(send(judge, messages), /reservation/),
  ]);
  assert.equal(dispatched, 1);
  await rejectsBudget(f.resumed()(judge, messages), /outstanding reservation/);
  const db = new DatabaseSync(join(f.dir, "judge-budget.sqlite"));
  try {
    const r = db.prepare("SELECT reserved,settled FROM charges").get();
    assert.equal(r.settled, null);
    assert.ok(r.reserved >= 12_000_000);
  } finally {
    db.close();
  }
});

test("unverifiable rates, unbudgeted options and historical calls prevent dispatch", async (t) => {
  const f = fixture(t);
  await rejectsBudget(
    f.resumed({ quote: async () => ({ ...rates, context: null }) })(
      judge,
      messages,
    ),
    /rates/,
  );
  await rejectsBudget(
    f.resumed({ balance: async () => null })(judge, messages),
    /amount/,
  );
  await rejectsBudget(
    f.resumed()({ ...judge, extra: { max_tokens: 8000 } }, messages),
    /options/,
  );
  writeFileSync(join(f.dir, "calls.jsonl"), '{"usd":0.05}\n');
  await rejectsBudget(f.resumed()(judge, messages), /no budget ledger/);
  assert.equal(f.count(), 0);
});

test("bad usage and charges above the reservation retain the reservation", async (t) => {
  for (const response of [
    { usage: {} },
    { ...valid, reportedUsd: 1 },
    { ...valid, reportedUsd: "unknown" },
  ]) {
    const f = fixture(t);
    await rejectsBudget(
      f.resumed({ send: async () => response })(judge, messages),
      /reservation|amount/,
    );
    await rejectsBudget(
      f.resumed()(judge, messages),
      /outstanding reservation/,
    );
  }
});

test("published token prices and context bound a single HTTP attempt", async (t) => {
  const listing = {
    id: "stub",
    context_length: 5000,
    pricing: {
      prompt: "0.0001",
      completion: "0.001",
      request: "0",
      input_cache_read: "0.00001",
    },
  };
  let completions = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.endsWith("/models")) return Response.json({ data: [listing] });
    completions++;
    return new Response("", { status: 429 });
  });
  const q = await judgeRates("ollama", "stub");
  assert.equal(q.context, 5000);
  assert.equal(q.cached, 0.00001);
  await assert.rejects(
    chat({ provider: "ollama", model: "stub" }, messages, {
      retries: 0,
      quotedPrice: q,
    }),
    /429/,
  );
  assert.equal(completions, 1);
  listing.pricing.special_surcharge = "1";
  await assert.rejects(
    judgeRates("ollama", "stub"),
    /Unsupported judge pricing/,
  );
});
