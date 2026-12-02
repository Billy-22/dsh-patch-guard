/**
 * Ask a running host to recompose one loader entry.
 *
 * Writing a patched file back is only half a repair: the host keeps the module
 * generation it loaded, so the file on disk and the code in memory disagree
 * until something reconciles. Appending a comment to the profile's
 * `cordis.patch.yml` and removing it again re-runs composition, which reloads
 * anything whose patch file changed — a "nudge". It is deliberately narrow: it
 * touches nothing but one comment line, waits, and restores the exact bytes.
 *
 * A client-side file (`client.js`) is *not* fixed by this: the browser still
 * holds its module, and only a page refresh reloads it.
 *
 * @module dsh-patch-guard/reload
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Marker appended to the patch file; restored away after the wait. */
const NUDGE = "# patch-guard: reload-nudge";

/**
 * Append the marker, wait, then restore the original bytes.
 * @param {string} profileDir - the profile directory holding `cordis.patch.yml`.
 * @param {{waitMs?: number}} [options] - how long to leave the marker in place.
 * @returns {Promise<{nudged: boolean, reason?: string}>} whether composition was asked to re-run.
 */
export async function nudge(profileDir, options = {}) {
  const patchPath = join(profileDir, "cordis.patch.yml");
  const waitMs = options.waitMs ?? 8000;
  let original;
  let mtimeBefore;
  try {
    original = readFileSync(patchPath, "utf8");
    mtimeBefore = statSync(patchPath).mtimeMs;
  } catch (failure) {
    return { nudged: false, reason: `读不到 ${patchPath}: ${String(failure)}` };
  }
  if (original.includes(NUDGE)) {
    return { nudged: false, reason: "上一次 nudge 还没收尾" };
  }
  const trimmed = original.endsWith("\n") ? original : `${original}\n`;
  try {
    writeFileSync(patchPath, `${trimmed}${NUDGE}\n`, "utf8");
  } catch (failure) {
    return { nudged: false, reason: `写不进 ${patchPath}: ${String(failure)}` };
  }
  await new Promise((resolve) => setTimeout(resolve, waitMs));
  try {
    const current = readFileSync(patchPath, "utf8");
    if (!current.includes(NUDGE)) {
      // Something else rewrote the file while the marker was in place; keep the
      // newer content instead of restoring stale bytes over it.
      return { nudged: false, reason: "等待期间 patch 文件被别的东西改写过，保留新内容" };
    }
    const temp = `${patchPath}.patch-guard-restore-${process.pid}`;
    writeFileSync(temp, original, "utf8");
    renameSync(temp, patchPath);
    return { nudged: statSync(patchPath).mtimeMs !== mtimeBefore };
  } catch (failure) {
    return { nudged: false, reason: `还原失败: ${String(failure)}` };
  }
}

/**
 * Record a nudge attempt next to the guard's own state.
 * @param {string} home - DSH home.
 * @param {object} result - the {@link nudge} result.
 * @param {string} reason - why a nudge was requested.
 * @returns {void}
 */
export function recordNudge(home, result, reason) {
  const dir = join(home, "patch-guard");
  try {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "nudges.log");
    const line = `${new Date().toISOString()} ${result.nudged ? "OK" : "NO"} ${reason}${result.reason === undefined ? "" : ` — ${result.reason}`}\n`;
    const previous = (() => {
      try {
        return readFileSync(path, "utf8");
      } catch {
        return "";
      }
    })();
    const lines = `${previous}${line}`.split("\n").filter((entry) => entry.length > 0);
    writeFileSync(path, `${lines.slice(-50).join("\n")}\n`, "utf8");
  } catch {
    /* a log that cannot be written must not fail the pass */
  }
}
