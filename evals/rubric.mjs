import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const digest = createHash("sha256");
for (const file of ["cases.mjs", "checks.mjs", "judges.mjs", "scoring.mjs"]) {
  digest.update(file).update(readFileSync(new URL(file, import.meta.url)));
}
export const RUBRIC_ID = digest.digest("hex").slice(0, 16);

export function keyHash(c) {
  const key = [
    RUBRIC_ID,
    c.id,
    c.kind,
    c.expect ?? "",
    c.points ?? [],
    c.cover ?? null,
    (c.must ?? []).map(([name]) => name),
  ];
  return createHash("sha256")
    .update(JSON.stringify(key))
    .digest("hex")
    .slice(0, 16);
}
