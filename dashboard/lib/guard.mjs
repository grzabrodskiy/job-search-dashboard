// The server listens on localhost only, but any web page open in the browser can still
// send requests to localhost. Without this check a page could start an agent run with its
// own instructions (cross-site request), or read the tracker (DNS rebinding).

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

// Returns "" when the request is allowed, otherwise the reason it is refused.
export function refuseReason({ method, headers }) {
  const host = String(headers.host || "").toLowerCase();
  if (!LOCAL_HOSTS.has(host.replace(/:\d+$/, ""))) return "Only local addresses are served";
  if (method === "GET" || method === "HEAD") return "";
  const origin = headers.origin;
  if (origin !== undefined && String(origin).toLowerCase() !== `http://${host}`) return "Cross-site request refused";
  return "";
}
