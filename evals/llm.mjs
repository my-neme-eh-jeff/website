/** One call to any OpenAI-compatible chat API, with its cost when known. */
import { EXTRA, PROVIDERS } from "./models.mjs";

const prices = new Map();

async function modelList(provider) {
  const response = await fetch(`${PROVIDERS[provider].url}/models`, {
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error("Provider prices unavailable");
  return (await response.json()).data;
}

const amount = (value) =>
  typeof value === "number" || (typeof value === "string" && value.trim())
    ? Number(value)
    : NaN;

export async function judgeRates(provider, model) {
  const entry = (await modelList(provider)).find((m) => m.id === model);
  const p = entry?.pricing;
  if (
    !p ||
    !Number.isSafeInteger(entry.context_length) ||
    entry.context_length <= 0
  )
    throw new Error("Missing model price or context length");
  const input = amount(p.prompt),
    output = amount(p.completion);
  const cached = amount(p.input_cache_read ?? p.prompt);
  const write = amount(p.input_cache_write ?? p.prompt);
  const request = amount(p.request ?? 0);
  const priced = new Set([
    "prompt",
    "completion",
    "request",
    "input_cache_read",
    "input_cache_write",
  ]);
  if (
    ![input, output, cached, write, request].every(
      (x) => Number.isFinite(x) && x >= 0,
    ) ||
    input <= 0 ||
    output <= 0 ||
    Object.entries(p).some(
      ([k, v]) => !priced.has(k) && v != null && amount(v) !== 0,
    )
  )
    throw new Error("Unsupported judge pricing");
  return {
    context: entry.context_length,
    in: input,
    out: output,
    cached,
    write,
    request,
  };
}

async function priceOf(provider, model) {
  if (!prices.has(provider))
    prices.set(
      provider,
      modelList(provider)
        .then(
          (entries) =>
            new Map(
              entries
                .filter(
                  (m) =>
                    m.pricing?.prompt != null && m.pricing?.completion != null,
                )
                .map((m) => [
                  m.id,
                  {
                    in: Number(m.pricing.prompt),
                    out: Number(m.pricing.completion),
                    cached: Number(
                      m.pricing.input_cache_read ?? m.pricing.prompt,
                    ),
                  },
                ]),
            ),
        )
        .catch(() => new Map()),
    );
  return (await prices.get(provider)).get(model) ?? null;
}

const keyOf = (provider) => {
  const name = PROVIDERS[provider]?.key;
  if (!name) return null;
  const key = process.env[name];
  if (!key) throw new Error(`${name} is not set`);
  return key;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function chat(
  { provider, model, extra = {} },
  messages,
  { maxTokens = 2_000, temperature = 0, retries = 4, quotedPrice } = {},
) {
  const p = PROVIDERS[provider];
  if (!p) throw new Error(`unknown provider ${provider}`);
  const key = keyOf(provider);
  for (let attempt = 0; ; attempt++) {
    const t0 = performance.now();
    const res = await fetch(`${p.url}/chat/completions`, {
      method: "POST",
      ...(quotedPrice && { redirect: "error" }),
      headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages,
        temperature,
        max_tokens: maxTokens,
        ...EXTRA[`${provider}:${model}`],
        ...extra,
      }),
      signal: AbortSignal.timeout(180_000),
    });
    if ((res.status === 429 || res.status >= 500) && attempt < retries) {
      const after = Number(res.headers.get("retry-after"));
      await sleep(
        after > 0 ? after * 1000 : 250 * 2 ** attempt + Math.random() * 250,
      );
      continue;
    }
    if (!res.ok) {
      throw new Error(
        `${provider}:${model} HTTP ${res.status} ${(await res.text()).slice(0, 200)}`,
      );
    }
    const body = await res.json();
    const usage = {
      in: body.usage?.prompt_tokens ?? null,
      out: body.usage?.completion_tokens ?? null,
      // Poe caches a repeated prompt prefix by itself for some models
      // (deepseek-v4.1-flash-1017, qwen3.8-flash, 2026-10-30).
      cached: body.usage?.prompt_tokens_details?.cached_tokens ?? 0,
    };
    const price = quotedPrice ?? (await priceOf(provider, model));
    return {
      text: body.choices?.[0]?.message?.content ?? "",
      usage,
      reportedUsd: body.usage?.cost_usd ?? body.usage?.cost ?? null,
      usd:
        price && usage.in != null && usage.out != null
          ? (usage.in - usage.cached) * price.in +
            usage.cached * (price.cached ?? price.in) +
            usage.out * price.out
          : null,
      ms: Math.round(performance.now() - t0),
    };
  }
}

/**
 * The provider's remaining balance in USD, or null if it has no such endpoint.
 * Throws when it has one but the figure can't be read, so a floor can't pass
 * on a failed check.
 */
export async function balanceUsd(provider) {
  const b = PROVIDERS[provider]?.balance;
  if (!b) return null;
  const key = keyOf(provider);
  const res = await fetch(b.url, {
    headers: key ? { authorization: `Bearer ${key}` } : {},
  });
  if (!res.ok) throw new Error(`balance check answered HTTP ${res.status}`);
  const usd = amount((await res.json())[b.usd]);
  if (!Number.isFinite(usd)) throw new Error(`balance has no ${b.usd}`);
  return usd;
}
