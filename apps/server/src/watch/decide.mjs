// What to do with one watched page after its read. Pure: no database, no network.
// The table is in docs/design/nightly-refresh.md («Решение по странице»). Rows are checked in order,
// the first matching row wins; `partial` has its own branch at the top.

// input:
//   outcome       — CheckAttempt outcome of this read: read, partial, unreachable, empty, blocked
//   state         — ops.watch_source.state: ok, pending, processing_failed
//   baselineHash  — ops.watch_source.baseline_hash, null before the first watcher read
//   textHash      — fingerprint of the new text
//   diffTooLarge  — changedExcerpt() returned null for this text change
//   excerpts      — [{ key, found }] for current and scheduled versions on this page;
//                   for `partial`, `found` is computed on the available part only
// result: { kind: "attempt_only" }
//       | { kind: "confirm", keys, moveBaseline }   keys — excerpts to confirm
//       | { kind: "recheck" }                      page goes to the model
//       | { kind: "triage" }                       page goes to the relevance sorting
export function decidePage(input) {
  const keys = input.excerpts.filter((excerpt) => excerpt.found).map((excerpt) => excerpt.key);
  const allFound = keys.length === input.excerpts.length;

  if (input.outcome === "partial") {
    return { kind: "confirm", keys, moveBaseline: false };
  }
  if (input.outcome !== "read") {
    return { kind: "attempt_only" };
  }
  if (input.baselineHash === null) {
    return allFound ? { kind: "confirm", keys, moveBaseline: true } : { kind: "recheck" };
  }
  if (input.state === "processing_failed") {
    return { kind: "recheck" };
  }
  if (input.textHash === input.baselineHash) {
    return { kind: "confirm", keys, moveBaseline: true };
  }
  if (!allFound || input.diffTooLarge) {
    return { kind: "recheck" };
  }
  return { kind: "triage" };
}
