// Reading Brassring (IBM Kenexa) career sites. The search page holds a session token in
// hidden inputs; the job list and each job's text are JSON.

const ENTITIES = { quot: '"', amp: "&", lt: "<", gt: ">", apos: "'", nbsp: " " };
// One pass, so an entity inside the decoded text ("&amp;quot;") is not decoded twice.
export function decodeEntities(text) {
  return String(text ?? "").replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (all, dec, hex, name) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ENTITIES[name.toLowerCase()] ?? all);
}

export function hiddenInput(page, idOrName) {
  // Quoted values may contain ">".
  for (const [tag] of String(page).matchAll(/<input\b(?:"[^"]*"|[^>"])*>/gi)) {
    if (new RegExp(`\\b(?:id|name)="${idOrName}"`, "i").test(tag)) {
      return decodeEntities(tag.match(/\bvalue="([^"]*)"/i)?.[1] ?? "");
    }
  }
  return "";
}

// "Schweiz - Zürich", "Svizzera - Ticino" -> one country name, so the filters recognise it.
const country = (s) => s.replace(/\b(Schweiz|Suisse|Svizzera)\b/g, "Switzerland").replace(/\s+/g, " ").trim();

export function parseJobList(data) {
  return (data?.Jobs?.Job ?? []).map((job) => {
    const q = Object.fromEntries((job.Questions ?? []).map((x) => [x.QuestionName, x.Value]));
    return {
      id: String(q.reqid ?? ""),
      role: decodeEntities(q.jobtitle).trim(),
      location: country(decodeEntities(q.formtext23)).replace(/, (?=Switzerland|United|[A-Z][a-z]+ - )/g, "; "),
      link: job.Link ?? "",
      postedAt: isoDate(q.lastupdated),
      summary: q.jobdescription ?? ""
    };
  }).filter((j) => j.id && j.role);
}

function isoDate(text) {
  const d = new Date(`${String(text ?? "").replaceAll("-", " ")} UTC`);
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

// The text sections of one job page, without the employer boilerplate that ends every ad.
const BOILERPLATE = new Set(["formtext60", "formtext37", "formtext42", "formtext79"]);
export function parseJobPage(page) {
  let fields;
  try {
    fields = JSON.parse(hiddenInput(page, "preLoadJSON"))?.Jobdetails?.JobDetailQuestions;
  } catch { return null; }
  if (!fields?.length) return null;
  const value = (zone) => String(fields.find((f) => f.VerityZone === zone)?.AnswerValue ?? "").trim();
  return {
    city: value("formtext2"),
    reference: value("autoreq"),
    html: fields
      .filter((f) => f.QuestionName && !BOILERPLATE.has(f.VerityZone) && (f.VerityZone === "jobdescription" || String(f.AnswerValue ?? "").length > 80))
      .map((f) => `<p>${f.QuestionName}:</p>${f.AnswerValue}`)
      .join("\n")
  };
}
