// Regenerate reports/search_results.md from tracking/search_results.json with the same
// generator the dashboard uses. The report is never hand-edited.
import { writeFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { generateMarkdown } from "../lib/report.mjs";
import { loadEmployerTiers, makeTierResolver, buildAliasMap, regionOf } from "../lib/employers.mjs";
import { readJson } from "../lib/store.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..", "..");
const data = await readJson(resolve(root, "tracking/search_results.json"), { roles: [] });
const sources = await readJson(resolve(here, "ats_sources.json"), {});
const tierOf = makeTierResolver(await loadEmployerTiers(), buildAliasMap(sources.companyAliases ?? {}));
const roleMeta = Object.fromEntries((data.roles ?? []).map((r) => {
  const t = tierOf(r.company, { aggregator: /jobs\.ch|jobup\.ch/i.test(String(r.link || "")) });
  return [r.id, { tier: t.tier, bridge: t.bridge, region: regionOf(r.location) }];
}));
const md = generateMarkdown(data, roleMeta);
await writeFile(resolve(root, "reports/search_results.md"), md, "utf8");
console.log("regenerated reports/search_results.md, length", md.length);
