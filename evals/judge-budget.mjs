import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { balanceUsd, chat, judgeRates } from "./llm.mjs";
import { EXTRA } from "./models.mjs";

export class JudgeBudgetError extends Error {
  budgetStop = true;
}

function stop(message) {
  throw new JudgeBudgetError(message);
}

function nanos(usd, round = Math.ceil) {
  const n = round(usd * 1e9);
  if (typeof usd !== "number" || usd < 0 || !Number.isSafeInteger(n))
    stop("Invalid USD amount for judge budget");
  return n;
}

function transaction(db, f) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = f();
    db.exec("COMMIT");
    return value;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function reserve(db, dir, provider, model, limit, floor, balance, maximum) {
  return transaction(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS limits (id INTEGER PRIMARY KEY CHECK(id=1), cap INTEGER NOT NULL, floor INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS account (provider TEXT PRIMARY KEY, opening INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS charges (id INTEGER PRIMARY KEY, provider TEXT NOT NULL, model TEXT NOT NULL, reserved INTEGER NOT NULL, settled INTEGER);`);
    const limits = db.prepare("SELECT cap,floor FROM limits WHERE id=1").get();
    if (!limits) {
      for (const file of ["calls.jsonl", "judgments.jsonl"]) {
        const path = join(dir, file);
        if (existsSync(path) && statSync(path).size)
          stop(
            "Existing judge records have no budget ledger. Cannot verify past spend.",
          );
      }
      db.prepare("INSERT INTO limits VALUES (1,?,?)").run(limit, floor);
    } else if (limits.cap !== limit || limits.floor !== floor)
      stop("The saved judge budget or floor differs from this invocation.");
    const totals = db
      .prepare(
        "SELECT COALESCE(SUM(settled),0) AS spent, COUNT(*) - COUNT(settled) AS outstanding FROM charges",
      )
      .get();
    if (totals.outstanding)
      stop("A prior judge request has an outstanding reservation.");
    if (maximum > limit - totals.spent)
      stop("Cumulative judge budget cannot cover the next reservation.");
    if (floor > 0) {
      db.prepare("INSERT OR IGNORE INTO account VALUES (?,?)").run(
        provider,
        balance,
      );
      const { opening } = db
        .prepare("SELECT opening FROM account WHERE provider=?")
        .get(provider);
      const { spent } = db
        .prepare(
          "SELECT COALESCE(SUM(settled),0) AS spent FROM charges WHERE provider=?",
        )
        .get(provider);
      if (maximum > Math.min(opening - spent, balance) - floor)
        stop("The next judge reservation would breach the account floor.");
    }
    return db
      .prepare("INSERT INTO charges (provider,model,reserved) VALUES (?,?,?)")
      .run(provider, model, maximum).lastInsertRowid;
  });
}

export function makeBudgetedJudge({
  dir,
  budget,
  floor,
  quote = judgeRates,
  balance = balanceUsd,
  send = chat,
}) {
  const limit = nanos(budget, Math.floor),
    reserveFloor = nanos(floor);
  const maxTokens = 2_000;
  let queue = Promise.resolve();
  async function dispatch(judge, messages) {
    const { provider, model } = judge;
    const extra = { ...EXTRA[`${provider}:${model}`], ...judge.extra };
    if (
      Object.entries(extra).some(
        ([k, v]) => k !== "web_search" || v !== false,
      ) ||
      !messages.every((m) => typeof m.content === "string") ||
      (provider === "poe" &&
        model.startsWith("claude") &&
        extra.web_search !== false)
    )
      stop("Unsupported billable judge options.");
    const rates = await quote(provider, model);
    if (
      !Number.isSafeInteger(rates.context) ||
      rates.context <= 0 ||
      ![rates.in, rates.out, rates.cached, rates.write, rates.request].every(
        (x) => Number.isFinite(x) && x >= 0,
      ) ||
      rates.in <= 0 ||
      rates.out <= 0
    )
      stop("Unverifiable judge rates.");
    const inputRate = Math.max(rates.in, rates.cached, rates.write);
    const upperCharge = (input, output) =>
      nanos(input * inputRate + output * rates.out + rates.request);
    const maximum = upperCharge(rates.context, maxTokens);
    const available =
      reserveFloor > 0 ? nanos(await balance(provider), Math.floor) : 0;
    const { DatabaseSync } = await import("node:sqlite");
    const db = new DatabaseSync(join(dir, "judge-budget.sqlite"));
    try {
      db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
      const id = reserve(
        db,
        dir,
        provider,
        model,
        limit,
        reserveFloor,
        available,
        maximum,
      );
      const result = await send(judge, messages, {
        maxTokens,
        retries: 0,
        quotedPrice: rates,
      });
      const input = result.usage?.in,
        output = result.usage?.out;
      if (
        result.error ||
        !Number.isSafeInteger(input) ||
        input <= 0 ||
        input > rates.context ||
        !Number.isSafeInteger(output) ||
        output < 0 ||
        output > maxTokens
      )
        stop(
          "Judge usage missing or outside reservation. The reservation is retained.",
        );
      const reported = result.reportedUsd;
      if (
        reported != null &&
        !(
          typeof reported === "number" ||
          (typeof reported === "string" && reported.trim())
        )
      )
        stop("Invalid reported judge charge. The reservation is retained.");
      const estimated = result.usd;
      const charge = Math.max(
        upperCharge(input, output),
        nanos(Number(reported ?? 0)),
        nanos(estimated ?? 0),
      );
      if (charge > maximum)
        stop("Judge charge exceeded reservation. The reservation is retained.");
      db.prepare(
        "UPDATE charges SET settled=? WHERE id=? AND settled IS NULL",
      ).run(charge, id);
      return {
        ...result,
        usd: reported == null ? (estimated ?? charge / 1e9) : Number(reported),
        budgetDebitUsd: charge / 1e9,
      };
    } finally {
      db.close();
    }
  }
  return (judge, messages) => {
    queue = queue
      .then(() => dispatch(judge, messages))
      .catch((e) => {
        if (e instanceof JudgeBudgetError) throw e;
        stop(
          "Unable to verify judge pricing, balance, dispatch or settlement. Any pending reservation is retained.",
        );
      });
    return queue;
  };
}
