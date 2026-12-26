import { validateRebuildJob } from "../contracts/pair.mjs";

export const profileTopics = {
  1: ["summary", "reputation"], 2: ["price"], 3: ["feature"], 4: ["integrations"],
  5: ["security"], 6: ["implementation"], 7: ["support"], 8: ["reputation"],
};
const unique = (items) => [...new Set(items)].sort();
const collect = (items, keyOf) => [...new Map(items.map((item) => [JSON.stringify(keyOf(item)), item])).entries()]
  .sort(([a], [b]) => a.localeCompare(b)).map(([, item]) => item);

export function mergeRebuildJobs(jobs) {
  const workspaceId = jobs[0]?.workspaceId;
  if (!workspaceId || jobs.some((job) => job.workspaceId !== workspaceId)) throw new TypeError("Rebuild workspace mismatch");
  const targets = new Map();
  for (const { materialKey, locators } of jobs.flatMap((job) => job.targets)) {
    targets.set(materialKey, [...(targets.get(materialKey) ?? []), ...locators]);
  }
  return validateRebuildJob({
    workspaceId, changeIds: unique(jobs.flatMap((job) => job.changeIds)),
    targets: [...targets.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([materialKey, locators]) => ({ materialKey, locators: unique(locators) })),
    reconsider: collect(jobs.flatMap((job) => job.reconsider), ({ competitorKey, topic, feature }) => [competitorKey, topic, feature]),
    unsafe: collect(jobs.flatMap((job) => job.unsafe), ({ materialKey, locator }) => [materialKey, locator]),
  });
}
