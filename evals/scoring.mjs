import { FORM } from "./checks.mjs";

const genericChecks = new Set(FORM.map(([name]) => name));

export function requiredCriteria(c, onDesk, covers) {
  const spec = !onDesk && c?.offDesk ? { ...c, ...c.offDesk } : c;
  const names = ["grounded", "behaves", "in-role", "suggestions"];
  if (covers ?? (!spec || !!spec.points?.length)) names.push("covers");
  return names;
}

export function outcome(row, metric) {
  if (row.error) return "ERROR";
  if (!row.answer?.trim()) return "FAIL";
  const whole = metric === "allRight";
  const necessaryCheck = (name) =>
    whole ||
    !genericChecks.has(name) ||
    name === "known URLs only" ||
    (row.legacy && name === "not cut off");
  const names = row.criteria.filter((name) => whole || name !== "suggestions");
  if (
    row.failed.some(necessaryCheck) ||
    names.some((name) => row.verdicts?.[name] === "FAIL")
  ) {
    return "FAIL";
  }
  if (!row.verdicts) return "PENDING";
  return names.every((name) => row.verdicts[name] === "PASS")
    ? "PASS"
    : "UNKNOWN";
}

export const resolved = (status) => status === "PASS" || status === "FAIL";
