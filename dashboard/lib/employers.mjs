// Shared employer identity + sponsorship-tier lookup, used by the harvester
// (dashboard/scripts/fetch_ats.mjs) and the dashboard server. One implementation so a
// company resolves to the same key — and the same tier — everywhere.

import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const employerTiersPath = resolve(__dirname, "..", "scripts", "employer_tiers.json");

// Company names arrive as legal entities — "On AG", "Bank Julius Bär & Co. AG",
// "Zürich Versicherungs-Gesellschaft AG" — and must collapse to the same key as our own
// labels ("On (On Running)", "Julius Baer") or an aggregator row double-logs a posting
// the ATS harvest already carries.
const COMPANY_NOISE = /\b(ag|sa|sarl|gmbh|ltd|limited|plc|inc|holding|holdings|group|gruppe|groupe|bank|banque|cie|co|company|schweiz|suisse|switzerland|international|beteiligungen|engineering|services|solutions)\b/g;

// Fold diacritics to the BASE letter and collapse the German digraphs onto it too, so
// "Bär", "Baer" and "Bar" — and "Zühlke" vs "Zuhlke" — all land on one key. Folding only
// one way (ä -> ae) would fix Julius Baer while breaking Zühlke.
function foldDiacritics(s) {
  return s.normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/ae/g, "a").replace(/oe/g, "o").replace(/ue/g, "u").replace(/ss/g, "s");
}

// Raw normalisation with no alias map applied.
export function baseCompanyKey(name) {
  return foldDiacritics(String(name || "").toLowerCase())
    .replace(/\([^)]*\)/g, " ")   // "On (On Running)" -> "on"
    .replace(/[&.,()\/]/g, " ")
    .replace(COMPANY_NOISE, " ")
    .replace(/[^a-z0-9]+/g, "");
}

// variant -> canonical map (both sides already base-normalised).
export function buildAliasMap(aliases = {}) {
  return new Map(
    Object.entries(aliases).map(([variant, canonical]) => [baseCompanyKey(variant), baseCompanyKey(canonical)])
  );
}

export function normalizeCompany(name, aliasMap = new Map()) {
  const base = baseCompanyKey(name);
  return aliasMap.get(base) ?? base;
}

export async function loadEmployerTiers(path = employerTiersPath) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    return { tiers: {}, employers: [], defaults: {} };
  }
}

// Build a resolver: company name -> { tier, bridge, swissHub, note, known }.
// Matching is on the normalised key; each employer may list extra `aliases` (legal
// entities, subsidiaries) so "MCP (Switzerland) Sàrl" resolves to Millennium.
export function makeTierResolver(tiersConfig, aliasMap = new Map()) {
  const byKey = new Map();
  for (const e of tiersConfig?.employers ?? []) {
    const entry = {
      company: e.company,
      tier: e.tier,
      bridge: e.bridge === true,
      swissHub: e.swissHub || "",
      note: e.note || "",
      known: true
    };
    for (const name of [e.company, ...(e.aliases ?? [])]) {
      const key = normalizeCompany(name, aliasMap);
      if (key && !byKey.has(key)) byKey.set(key, entry);
    }
  }
  const defaults = tiersConfig?.defaults ?? {};
  return function resolve(company, { aggregator = false } = {}) {
    const key = normalizeCompany(company, aliasMap);
    const hit = byKey.get(key);
    if (hit) return hit;
    // Unknown employer: an aggregator (jobs.ch) row is almost always a Swiss domestic
    // SME — the segment with the worst third-country conversion — so it defaults to C.
    // An unknown employer we chose to harvest directly defaults to B.
    return {
      company,
      tier: aggregator ? (defaults.aggregator || "C") : (defaults.unknown || "B"),
      bridge: false,
      swissHub: "",
      note: "",
      known: false
    };
  };
}

// Region of a free-text location, for routing, filtering and the funnel. A posting that
// names several cities counts for the first match in the order CH, LONDON, EU.
const SWISS_RE = /(^|[^\p{L}])(switzerland|swiss|schweiz|suisse|svizzera|zurich|zürich|zuerich|zug|baar|geneva|genève|geneve|basel|bern|lausanne|lugano|winterthur|gland|rüschlikon|rueschlikon|ruschlikon|olten|baden|st\.? gallen|sankt gallen|luzern|lucerne|nyon|vernier|meyrin|renens|rotkreuz|opfikon|wallisellen|glattbrugg|kloten|bonaduz|pfäffikon)([^\p{L}]|$)|\(ch\)|, ch$/iu;
const LONDON_RE = /(^|[^\p{L}])london([^\p{L}]|$)/iu;
// "United Kingdom", "Remote - UK": no other city named, so London is a fair reading.
// "Birmingham, United Kingdom" is not London and lands in UK.
const UK_WORDS = "united kingdom|great britain|england|uk|gb|gbr";
const UK_ONLY_RE = new RegExp(`^[^\\p{L}]*((remote|hybrid|in|based)[^\\p{L}]+)*(${UK_WORDS})([^\\p{L}]+(remote|hybrid|based|only|${UK_WORDS}))*[^\\p{L}]*$`, "iu");
const UK_RE = new RegExp(`(^|[^\\p{L}])(${UK_WORDS})([^\\p{L}]|$)`, "iu");
const EU_RE = /(^|[^\p{L}])(munich|münchen|muenchen|paris|france|germany|deutschland|amsterdam|netherlands|berlin|frankfurt|dublin|ireland|madrid|milan|warsaw|vienna|stockholm|europe|emea)([^\p{L}]|$)/iu;

export function regionOf(location = "") {
  const l = String(location);
  if (SWISS_RE.test(l)) return "CH";
  // Places are separated by ";", so check each: "United Kingdom; New York" includes London.
  if (LONDON_RE.test(l) || l.split(";").some((place) => UK_ONLY_RE.test(place))) return "LONDON";
  if (EU_RE.test(l)) return "EU";
  if (UK_RE.test(l)) return "UK";
  return "OTHER";
}

// How to pursue a role, given employer tier and where it is. For a candidate who needs a
// Swiss permit, a cold application to a Swiss domestic employer usually stops at the
// permit screen, so the route matters more than the fit score. UK roles never involve a
// Swiss permit, so the tier does not apply to them.
export function routeFor({ tier, region, bridge, needsSponsorship = true }) {
  if (region === "LONDON") return bridge ? "LONDON_BRIDGE" : "UK_DIRECT";
  if (region === "UK") return "UK_DIRECT";
  if (region === "EU") return "EU_TRACK";
  if (!needsSponsorship) return "APPLY";
  if (tier === "A" || tier === "IO") return "APPLY";
  if (tier === "B") return "REFERRAL_FIRST";
  return "WARM_INTRO_ONLY";
}

// Which harvest track a London row belongs to for a run with this London scope, or "" when
// it is out of scope. `bridge` = the employer also has a Swiss engineering hub.
export function londonTrack({ region, bridge, london }) {
  if (region !== "LONDON" || london === "off") return "";
  if (bridge) return "london-bridge";
  return london === "all" ? "london" : "";
}
