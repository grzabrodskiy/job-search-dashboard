// Reading Microsoft Careers (apply.careers.microsoft.com). Its search page is backed by a
// JSON API that lists 10 jobs per page; the job text comes from a second call per job.

const ROOT = "https://apply.careers.microsoft.com";
export const MICROSOFT_PAGE = 10;

export const searchUrl = (location, start) =>
  `${ROOT}/api/pcsx/search?domain=microsoft.com&query=&location=${encodeURIComponent(location)}&start=${start}`;
export const detailUrl = (postingId) =>
  `${ROOT}/api/pcsx/position_details?domain=microsoft.com&hl=en&position_id=${encodeURIComponent(postingId)}`;

// "Switzerland, Zürich, Zürich" -> "Zürich, Switzerland"
function place(text) {
  const parts = String(text).split(",").map((s) => s.trim()).filter((s) => s && !/^multiple locations$/i.test(s));
  const [country, ...rest] = parts;
  return [rest.at(-1), country].filter(Boolean).join(", ");
}

// null when the answer is not a job list, so a changed API is reported as a failed source
// and never read as "no openings".
export function parseSearch(json) {
  const data = json?.data;
  if (!Array.isArray(data?.positions) || !Number.isFinite(data.count)) return null;
  return {
    count: data.count,
    jobs: data.positions.map((p) => ({
      role: String(p.name ?? "").trim(),
      location: [...new Set((p.locations ?? []).map(place))].join("; "),
      internalId: String(p.displayJobId || p.id),
      postingId: String(p.id),
      link: `${ROOT}/careers/job/${p.id}`,
      postedAt: p.postedTs ? new Date(p.postedTs * 1000).toISOString().slice(0, 10) : ""
    }))
  };
}
