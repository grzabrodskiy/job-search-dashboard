// JSON files on disk: strict reads, atomic writes, and one-at-a-time updates.

import { readFile, writeFile, rename, mkdir, unlink } from "node:fs/promises";
import { dirname, basename } from "node:path";

// A missing file is normal (first run) and yields the fallback. An unreadable or corrupt
// file is NOT: treating it as empty meant the next save replaced the whole tracker with
// that empty value. Agents edit these files directly, so a half-written one does happen.
export async function readJson(path, fallback) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return fallback;
    throw error;
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${basename(path)} is not valid JSON (${error.message}). It may be mid-write; try again, or fix the file.`);
  }
}

// For optional, read-only inputs (harvest, model config) where a fallback is always safe.
export async function readJsonLenient(path, fallback) {
  try { return await readJson(path, fallback); } catch { return fallback; }
}

export async function writeJsonAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  // Unique temp name per write: a shared `${path}.tmp` lets two concurrent writers
  // interleave, so one renames the other's half-written file into place.
  const temp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(value, null, 2) + "\n", "utf8");
    await rename(temp, path);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

// Serialise read-modify-write cycles per file within this process, so two requests that
// arrive together cannot both read the old version and lose one another's change.
const tails = new Map();
export function withLock(path, fn) {
  const run = (tails.get(path) ?? Promise.resolve()).then(fn, fn);
  tails.set(path, run.catch(() => {}));
  return run;
}
