#!/usr/bin/env node
/**
 * Standalone CLI for dsh-patch-guard: the same scan and repair the plugin runs,
 * usable without a Harness — which is exactly what a boot-time wrapper needs,
 * because a plugin that is not loaded cannot check itself.
 *
 *   node bin/patch-guard.mjs status [--manifest <path>]
 *   node bin/patch-guard.mjs repair [--dry-run] [--manifest <path>]
 *   node bin/patch-guard.mjs report
 *
 * Exit codes: 0 = everything in place, 2 = something is missing or needs
 * porting, 1 = the pass itself failed.
 *
 * @module dsh-patch-guard/bin
 */
import { describe, scanAll } from "../lib/scan.mjs";
import { repairAll } from "../lib/repair.mjs";
import { homeDir, loadManifest, manifestPath, packagesDir, profileDir } from "../lib/manifest.mjs";
import { lastReport, record } from "../lib/report.mjs";

const argv = process.argv.slice(2);
const verb = argv.find((word) => !word.startsWith("-")) ?? "status";
const dryRun = argv.includes("--dry-run") || argv.includes("-n");
const quiet = argv.includes("--quiet") || argv.includes("-q");

/**
 * Read a `--flag value` pair.
 * @param {string} flag - the flag name, without dashes.
 * @returns {string|undefined} the value.
 */
function option(flag) {
  for (const form of [`--${flag}`, `-${flag}`]) {
    const index = argv.indexOf(form);
    if (index >= 0) {
      const value = argv[index + 1];
      if (value !== undefined && !value.startsWith("-")) return value;
      const inline = form.length > 0 ? argv.find((word) => word.startsWith(`${form}=`)) : undefined;
      if (inline !== undefined) return inline.slice(form.length + 1);
    }
  }
  return undefined;
}

const home = homeDir();
const loaded = loadManifest({ path: manifestPath(home, option("manifest") ?? "") });

/**
 * Print, unless the caller asked for silence.
 * @param {string} line - what to say.
 */
const say = (line) => {
  if (!quiet) console.log(line);
};

if (verb === "report") {
  const stored = lastReport(home);
  if (stored === null) {
    say("还没有跑过一次修复。");
    process.exit(2);
  }
  say(`${new Date(stored.at).toISOString()}  trigger=${stored.trigger}  changed=${stored.changed}  ok=${stored.ok}`);
  say(JSON.stringify(stored.summary));
  process.exit(stored.ok === true ? 0 : 2);
}

if (verb === "status") {
  const scan = scanAll({
    root: packagesDir(),
    home,
    rows: loaded.rows,
    whale: loaded.whale,
    manifestErrors: loaded.errors,
    manifestPath: loaded.path,
  });
  say(`${describe(scan, { home: true, manifestErrors: loaded.errors })}\n\nprofile: ${profileDir()}`);
  exitAfter(scan);
}

if (verb !== "repair") {
  console.error(`未知参数 "${verb}"，用 status / repair / report。`);
  process.exit(1);
}

const pass = repairAll({
  root: packagesDir(),
  home,
  rows: loaded.rows,
  whale: loaded.whale,
  manifestErrors: loaded.errors,
  manifestPath: loaded.path,
  dryRun,
  checkGuardedFiles: true,
});
const stored = record(home, pass, { trigger: "boot", quiet });
say(`${dryRun ? "dry run" : pass.changed ? "已改写" : "无需改写"}`);
say(pass.after.report);
if (stored.wrote) say(`\n记录: ${stored.summaryPath}`);
exitAfter(pass.after);

/**
 * Set the exit code from a scan, treating a plain "nothing configured" as
 * success: a fresh install with an empty manifest has nothing wrong with it.
 * @param {{summary: {ok: boolean, hasManifest?: boolean, manifestErrors?: number}}} scan - a scan or a pass's `after`.
 * @returns {void}
 */
function exitAfter(scan) {
  process.exit(scan.summary.ok === true || (scan.summary.hasManifest === false && (scan.summary.manifestErrors ?? 0) === 0) ? 0 : 2);
}
