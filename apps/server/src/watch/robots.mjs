// robots.txt rules for the watcher (RFC 9309): the group that names our agent,
// otherwise the `*` group; the longest matching rule wins, Allow wins ties.

export const ROBOTS_AGENT = "battlecardswatcher";

export function parseRobots(text) {
  const groups = [];
  let current = null;
  let afterRule = false;

  for (const rawLine of text.split(/\r\n|\r|\n/)) {
    const line = rawLine.replace(/#.*/, "").trim();
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const field = line.slice(0, separator).trim().toLowerCase();
    const value = line.slice(separator + 1).trim();

    if (field === "user-agent") {
      if (!current || afterRule) {
        current = { agents: [], rules: [] };
        groups.push(current);
        afterRule = false;
      }
      current.agents.push(value.toLowerCase());
    } else if (field === "allow" || field === "disallow") {
      if (!current) continue;
      afterRule = true;
      if (value !== "") current.rules.push({ allow: field === "allow", path: value });
    }
  }

  const named = groups.filter((group) => group.agents.includes(ROBOTS_AGENT));
  const selected = named.length > 0 ? named : groups.filter((group) => group.agents.includes("*"));
  return selected.flatMap((group) => group.rules);
}

function escapeRegExp(text) {
  return text.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
}

function matches(pattern, path) {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const source = body.split("*").map(escapeRegExp).join(".*");
  return new RegExp(`^${source}${anchored ? "$" : ""}`).test(path);
}

// `url` is a URL object. No rules, or no matching rule, means allowed.
export function robotsAllow(rules, url) {
  const path = `${url.pathname}${url.search}`;
  let best = null;
  for (const rule of rules) {
    if (!matches(rule.path, path)) continue;
    if (!best || rule.path.length > best.path.length
        || (rule.path.length === best.path.length && rule.allow)) {
      best = rule;
    }
  }
  return !best || best.allow;
}
