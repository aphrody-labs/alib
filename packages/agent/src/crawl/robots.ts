// robots.txt for one user agent: longest matching Allow/Disallow wins (RFC 9309), `*` and `$` patterns.
export type Robots = {
  allowed(path: string): boolean;
  sitemaps: string[];
  delayMs: number;
};

/** Path prefix pattern: `*` is any run of characters, a final `$` anchors the end; everything else is literal. */
const pattern = (p: string) => {
  const end = p.endsWith("$");
  const body = (end ? p.slice(0, -1) : p)
    .split("*")
    .map((s) => s.replaceAll(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}${end ? "$" : ""}`);
};

export function robots(txt: string, agent: string): Robots {
  type Rule = { allow: boolean; len: number; re: RegExp };
  const groups = new Map<string, Rule[]>();
  const delays = new Map<string, number>();
  const sitemaps: string[] = [];
  let current: string[] = [];
  let inRules = false;
  for (const raw of txt.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, "").trim();
    const i = line.indexOf(":");
    if (i < 0) continue;
    const key = line.slice(0, i).trim().toLowerCase();
    const value = line.slice(i + 1).trim();
    if (key === "sitemap") sitemaps.push(value);
    else if (key === "user-agent") {
      if (inRules) ((current = []), (inRules = false));
      current.push(value.toLowerCase());
      for (const a of current) if (!groups.has(a)) groups.set(a, []);
    } else if (key === "allow" || key === "disallow") {
      inRules = true;
      if (key === "disallow" && !value) continue;
      for (const a of current)
        groups.get(a)!.push({
          allow: key === "allow",
          len: value.length,
          re: pattern(value),
        });
    } else if (key === "crawl-delay") {
      inRules = true;
      for (const a of current) delays.set(a, Number(value) * 1000 || 0);
    }
  }
  const name = agent.toLowerCase();
  const key = [...groups.keys()].find((a) => a !== "*" && name.includes(a)) ?? "*";
  const rules = groups.get(key) ?? [];
  return {
    sitemaps,
    delayMs: delays.get(key) ?? 0,
    allowed(path) {
      let best: Rule | undefined;
      for (const r of rules)
        if (r.re.test(path) && (!best || r.len > best.len || (r.len === best.len && r.allow))) best = r;
      return best?.allow ?? true;
    },
  };
}
