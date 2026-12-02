/**
 * Turn a scan into a repair pass.
 *
 * A repair writes only from a manifest row's backup, only when the installed
 * version equals the row's baseline, and only for a file whose markers are
 * absent. Every write lands through a temporary file so a pnpm-owned hard link
 * is replaced rather than mutated in place, and every write is verified by
 * re-scanning afterwards.
 *
 * @module dsh-patch-guard/repair
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { backupOf } from "./manifest.mjs";
import { FILE_STATE, PACKAGE_STATE, describe, scanAll, scanFile, scanGuardedFile, summarize } from "./scan.mjs";

/** What one file write did. */
export const WRITE_STATE = {
  restored: "restored",
  blessed: "blessed",
  "dry-run": "dry-run",
  skipped: "skipped",
  failed: "failed",
};

/**
 * Replace a file atomically: copy to a sibling temp name, drop the original,
 * rename the copy into place. Never open the destination for writing.
 * @param {string} source - backup file.
 * @param {string} target - destination.
 * @returns {void}
 */
function replaceFile(source, target) {
  const temp = `${target}.patch-guard-${process.pid}-${Date.now()}`;
  copyFileSync(source, temp);
  rmSync(target, { force: true });
  renameSync(temp, target);
}

/**
 * How recently a file changed, in milliseconds.
 * @param {string[]} paths - absolute paths.
 * @returns {number} age of the freshest file, `Infinity` when none exist.
 */
export function freshestAge(paths) {
  let best = Infinity;
  const now = Date.now();
  for (const path of paths) {
    try {
      best = Math.min(best, now - statSync(path).mtimeMs);
    } catch {
      /* a missing file cannot be mid-write */
    }
  }
  return best;
}

/**
 * Repair one package.
 * @param {import("./manifest.mjs").PackageRow} row - package row.
 * @param {string} root - profile `node_modules`.
 * @param {{dryRun: boolean}} options - pass settings.
 * @returns {object} the repair result.
 */
function repairPackage(row, root, options) {
  const dir = join(root, row.id);
  const result = { id: row.id, writes: [], skipped: [] };
  if (row.files.length === 0) return result;
  for (const file of row.files) {
    const verdict = scanFile(dir, file);
    if (verdict.state === FILE_STATE.patched) continue;
    const backup = backupOf(row, file);
    if (!existsSync(backup)) {
      result.skipped.push({ path: file.path, reason: `备份不存在: ${backup}` });
      continue;
    }
    if (options.dryRun) {
      result.writes.push({ path: file.path, state: WRITE_STATE["dry-run"], bytes: statSync(backup).size });
      continue;
    }
    const target = join(dir, file.path.replaceAll("/", "\\"));
    try {
      replaceFile(backup, target);
      const after = scanFile(dir, file);
      const clean = after.state === FILE_STATE.patched;
      result.writes.push({
        path: file.path,
        state: clean ? WRITE_STATE.restored : WRITE_STATE.failed,
        bytes: after.bytes,
        sha: after.sha,
        ...(clean ? {} : { missing: after.missing }),
      });
    } catch (failure) {
      result.writes.push({ path: file.path, state: WRITE_STATE.failed, reason: String(failure) });
    }
  }
  return result;
}

/**
 * Copy a package's patched file into the live copy under `$DSH_HOME` and record
 * its new digest, so a plugin that tracks "did the user edit this?" keeps
 * treating that copy as ours instead of writing a `.new` sibling and leaving a
 * stale copy in force.
 * @param {import("./manifest.mjs").PackageRow} row - package row.
 * @param {string} root - profile `node_modules`.
 * @param {string} home - DSH home.
 * @param {{dryRun: boolean}} options - pass settings.
 * @returns {object[]} per-target results.
 */
function repairHomeSync(row, root, home, options) {
  const results = [];
  for (const sync of row.homeSync ?? []) {
    const source = join(root, row.id, sync.from.replaceAll("/", "\\"));
    const target = join(home, sync.to.replaceAll("/", "\\"));
    if (!existsSync(source)) {
      results.push({ path: sync.to, state: WRITE_STATE.skipped, reason: "source-missing" });
      continue;
    }
    const needsCopy = !existsSync(target) || readFileSync(source, "utf8") !== readFileSync(target, "utf8");
    if (!needsCopy) {
      results.push({ path: sync.to, state: WRITE_STATE.skipped, reason: "in-sync" });
      continue;
    }
    if (options.dryRun) {
      results.push({ path: sync.to, state: WRITE_STATE["dry-run"] });
      continue;
    }
    try {
      mkdirSync(join(target, ".."), { recursive: true });
      replaceFile(source, target);
      const digest = createHash("sha256").update(readFileSync(target, "utf8"), "utf8").digest("hex");
      if (sync.home !== undefined) {
        const stampDir = join(home, sync.home);
        mkdirSync(stampDir, { recursive: true });
        writeFileSync(join(stampDir, "charter.sha256"), digest, "utf8");
      }
      results.push({ path: sync.to, state: WRITE_STATE.restored, sha: digest.slice(0, 12) });
    } catch (failure) {
      results.push({ path: sync.to, state: WRITE_STATE.failed, reason: String(failure) });
    }
  }
  return results;
}

/**
 * Keep a guarded file and its backup each other's fallback.
 *
 * Some plugins rewrite a small registry whole; a crash mid-write leaves it
 * zero-filled, the owner silently falls back to an empty default, and the user's
 * configuration looks like it vanished. Two jobs here:
 *
 * - **valid but the backup is stale** → refresh the backup from the live file,
 *   so the fallback is worth having;
 * - **corrupt** → set the corrupt copy aside and restore the backup.
 *
 * @param {import("./manifest.mjs").WhaleRow} spec - the guarded file.
 * @param {{dryRun: boolean}} options - pass settings.
 * @returns {object|null} the result.
 */
function syncGuardedFile(spec, options) {
  const target = spec;
  const verdict = scanGuardedFile(spec);
  if (verdict.state === "absent") return null;
  if (verdict.state === "ok") {
    if (options.dryRun) return { path: target.path, state: WRITE_STATE.skipped, reason: "only-if-needed" };
    try {
      const live = readFileSync(target.path, "utf8");
      const backupText = existsSync(target.backup) ? readFileSync(target.backup, "utf8") : null;
      if (backupText !== null && backupText === live) {
        return { path: target.path, state: WRITE_STATE.skipped, reason: "in-sync" };
      }
      mkdirSync(join(target.backup, ".."), { recursive: true });
      replaceFile(target.path, target.backup);
      return {
        path: target.path,
        state: WRITE_STATE.blessed,
        bytes: live.length,
        sha: createHash("sha256").update(live, "utf8").digest("hex").slice(0, 12),
      };
    } catch (failure) {
      return { path: target.path, state: WRITE_STATE.failed, reason: `刷新备份失败: ${String(failure)}` };
    }
  }
  if (!existsSync(target.backup)) {
    return { path: target.path, state: WRITE_STATE.skipped, reason: `损坏且备份不存在: ${target.backup}` };
  }
  if (options.dryRun) return { path: target.path, state: WRITE_STATE["dry-run"], reason: "corrupt" };
  try {
    // Keep the broken copy: it may still hold rows the backup predates, and a
    // human can read it even when JSON.parse cannot.
    const aside = `${target.path}.corrupt-${new Date().toISOString().replaceAll(/[:.]/g, "-")}`;
    try {
      copyFileSync(target.path, aside);
    } catch {
      /* setting it aside is best-effort; restoring is the point */
    }
    replaceFile(target.backup, target.path);
    const after = scanGuardedFile(spec);
    return {
      path: target.path,
      state: after.state === "ok" ? WRITE_STATE.restored : WRITE_STATE.failed,
      backedUpTo: aside,
    };
  } catch (failure) {
    return { path: target.path, state: WRITE_STATE.failed, reason: String(failure) };
  }
}

/**
 * One repair pass over the manifest.
 * @param {object} [options] - overrides.
 * @param {boolean} [options.dryRun] - report without writing.
 * @param {string} [options.root] - profile `node_modules`.
 * @param {string} [options.home] - DSH home.
 * @param {import("./manifest.mjs").PackageRow[]} [options.rows] - manifest rows.
 * @param {import("./manifest.mjs").WhaleRow|null} [options.whale] - guarded file.
 * @param {{path: string, message: string}[]} [options.manifestErrors] - schema complaints.
 * @param {string|null} [options.manifestPath] - where the rows came from.
 * @param {number} [options.quietMs] - skip a package whose files changed more recently than this.
 * @param {boolean} [options.checkGuardedFiles] - include the guarded-file invariant.
 * @returns {object} the pass result.
 */
export function repairAll(options = {}) {
  const root = options.root ?? "";
  const home = options.home ?? "";
  const rows = options.rows ?? [];
  const whale = options.whale ?? null;
  const manifestErrors = options.manifestErrors ?? [];
  const manifestPath = options.manifestPath ?? null;
  const dryRun = options.dryRun !== false;
  const quietMs = options.quietMs ?? 3000;
  const scanOptions = { root, home, rows, whale, manifestErrors, manifestPath };
  const pass = { at: Date.now(), dryRun, root, home, manifestPath, packages: [], homeSync: [], whale: null };
  const before = scanAll(scanOptions);

  for (const row of rows) {
    const scanned = before.byName[row.id];
    if (scanned === undefined || row.files.length === 0) continue;
    if (scanned.state === PACKAGE_STATE.notInstalled || scanned.state === PACKAGE_STATE.unreadable) {
      pass.packages.push({ id: row.id, state: scanned.state, writes: [], skipped: [{ reason: scanned.state }] });
      continue;
    }
    if (scanned.state === PACKAGE_STATE.needsPorting) {
      // The installed build moved past the row's baseline: a patched file from
      // the old build would roll the new build's own fixes back. Report only.
      pass.packages.push({ id: row.id, state: PACKAGE_STATE.needsPorting, writes: [], skipped: [{ reason: "version-moved" }], porting: row.porting });
      continue;
    }
    const paths = row.files.map((file) => join(root, row.id, file.path.replaceAll("/", "\\")));
    if (!dryRun && freshestAge(paths) < quietMs) {
      // Someone is writing: an in-place update is mid-flight. Try again next pass.
      pass.packages.push({ id: row.id, state: "busy", writes: [], skipped: [{ reason: "写盘刚发生（可能正在更新）" }] });
      continue;
    }
    const repaired = repairPackage(row, root, { dryRun });
    pass.packages.push({ id: row.id, state: repaired.writes.length > 0 ? "touched" : "clean", ...repaired });
    if (row.homeSync !== undefined) pass.homeSync.push({ id: row.id, targets: repairHomeSync(row, root, home, { dryRun }) });
  }

  if (options.checkGuardedFiles === true && whale !== null) {
    pass.whale = syncGuardedFile(whale, { dryRun });
  }

  const after = scanAll(scanOptions);
  pass.after = {
    summary: summarize(after, manifestErrors),
    report: describe(after, { home: options.checkGuardedFiles === true, manifestErrors }),
  };
  const wrote = pass.packages.some((entry) => entry.writes.some((write) => write.state === WRITE_STATE.restored));
  pass.changed = wrote || pass.homeSync.some((group) => group.targets.some((target) => target.state === WRITE_STATE.restored)) || (pass.whale?.state === WRITE_STATE.restored);
  return pass;
}
