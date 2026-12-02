/**
 * Read-only inspection: does every patched file still carry its markers, and is
 * the package still on the version the patch was written against?
 *
 * Nothing here writes. `lib/repair.mjs` turns a scan into a repair pass, and
 * `index.js` decides whether that is allowed to run.
 *
 * @module dsh-patch-guard/scan
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAX_FILE_BYTES } from "./manifest.mjs";

/** Per-file verdicts used in reports. */
export const FILE_STATE = {
  patched: "patched",
  missing: "missing",
  absent: "absent",
  unreadable: "unreadable",
  tooLarge: "too-large",
};

/** Package-level verdicts. */
export const PACKAGE_STATE = {
  patched: "patched",
  needsRepair: "needs-repair",
  needsPorting: "needs-porting",
  notInstalled: "not-installed",
  unreadable: "unreadable",
};

const sha12 = (text) => createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);

/**
 * Read one file, refusing anything this guard should not slurp.
 * @param {string} path - absolute path.
 * @returns {{state: string, text: null|string, bytes: number}} the read result.
 */
function readCapped(path) {
  try {
    const size = statSync(path).size;
    if (size > MAX_FILE_BYTES) return { state: FILE_STATE.tooLarge, text: null, bytes: size };
    return { state: FILE_STATE.patched, text: readFileSync(path, "utf8"), bytes: size };
  } catch {
    return { state: FILE_STATE.unreadable, text: null, bytes: 0 };
  }
}

/**
 * Compare one file against its markers.
 * @param {string} packageDir - absolute package directory.
 * @param {import("./manifest.mjs").FileRow} file - file row.
 * @returns {object} the file verdict.
 */
export function scanFile(packageDir, file) {
  const path = join(packageDir, file.path.replaceAll("/", "\\"));
  if (!existsSync(path)) {
    return { path: file.path, label: file.label, state: FILE_STATE.absent, missing: file.marks, bytes: 0, sha: null };
  }
  const read = readCapped(path);
  if (read.text === null) {
    return { path: file.path, label: file.label, state: read.state, missing: file.marks, bytes: read.bytes, sha: null };
  }
  const missing = file.marks.filter((mark) => !read.text.includes(mark));
  return {
    path: file.path,
    label: file.label,
    state: missing.length === 0 ? FILE_STATE.patched : FILE_STATE.missing,
    missing,
    bytes: read.bytes,
    sha: sha12(read.text),
  };
}

/**
 * Read a package's own manifest.
 * @param {string} packageDir - absolute package directory.
 * @returns {{ok: boolean, version: string|null}} what the installed build says it is.
 */
export function packageVersion(packageDir) {
  try {
    const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
    return { ok: true, version: typeof manifest.version === "string" ? manifest.version : null };
  } catch {
    return { ok: false, version: null };
  }
}

/**
 * Report on one package row.
 * @param {import("./manifest.mjs").PackageRow} row - package row.
 * @param {string} root - profile `node_modules`.
 * @returns {object} the package verdict.
 */
export function scanPackage(row, root) {
  const dir = join(root, row.id);
  if (!existsSync(dir)) {
    return {
      id: row.id,
      expected: row.baseline,
      version: null,
      state: PACKAGE_STATE.notInstalled,
      files: [],
      summary: row.summary,
      porting: row.porting,
    };
  }
  const version = packageVersion(dir);
  if (!version.ok) {
    return { id: row.id, expected: row.baseline, version: null, state: PACKAGE_STATE.unreadable, files: [], summary: row.summary, porting: row.porting };
  }
  const watchVersion = row.watchVersion !== false && row.baseline !== "link";
  const versionMoved = watchVersion && version.version !== row.baseline;
  const files = row.files.map((file) => scanFile(dir, file));
  const anyMissing = files.some((file) => file.state !== FILE_STATE.patched);
  const state = versionMoved
    ? PACKAGE_STATE.needsPorting
    : anyMissing
      ? PACKAGE_STATE.needsRepair
      : PACKAGE_STATE.patched;
  return {
    id: row.id,
    dir,
    expected: row.baseline,
    version: version.version,
    state,
    files,
    summary: row.summary,
    porting: versionMoved ? row.porting : [],
  };
}

/**
 * Check the copies a package writes outside its own directory.
 * @param {import("./manifest.mjs").PackageRow} row - package row.
 * @param {string} root - profile `node_modules`.
 * @param {string} home - DSH home.
 * @returns {object[]} per-target verdicts.
 */
function scanHomeSync(row, root, home) {
  const targets = [];
  for (const sync of row.homeSync ?? []) {
    const source = join(root, row.id, sync.from.replaceAll("/", "\\"));
    const target = join(home, sync.to.replaceAll("/", "\\"));
    if (!existsSync(source)) {
      targets.push({ path: sync.to, state: FILE_STATE.absent, reason: "source-missing", bytes: 0, sha: null });
      continue;
    }
    if (!existsSync(target)) {
      targets.push({ path: sync.to, state: FILE_STATE.absent, reason: "target-missing", bytes: 0, sha: null });
      continue;
    }
    const left = readCapped(source);
    const right = readCapped(target);
    if (left.text === null || right.text === null) {
      targets.push({ path: sync.to, state: FILE_STATE.unreadable, reason: "read-failed", bytes: right.bytes, sha: null });
      continue;
    }
    const equal = left.text === right.text;
    targets.push({ path: sync.to, state: equal ? FILE_STATE.patched : FILE_STATE.missing, reason: equal ? "in-sync" : "differs", bytes: right.bytes, sha: sha12(right.text) });
  }
  return targets;
}

/**
 * Check a guarded registry file.
 *
 * The zero-filled case is the interesting one: a whole-file rewrite that dies
 * mid-write leaves nulls behind, JSON.parse then fails, and the owning plugin
 * silently falls back to an empty default.
 *
 * @param {import("./manifest.mjs").WhaleRow} spec - the row.
 * @returns {object} the verdict.
 */
export function scanGuardedFile(spec) {
  const target = spec;
  if (!existsSync(target.path)) {
    return { path: target.path, state: "absent", bytes: 0, backupPresent: existsSync(target.backup) };
  }
  const bytes = statSync(target.path).size;
  let text = "";
  try {
    text = readFileSync(target.path, "utf8");
  } catch {
    return { path: target.path, state: FILE_STATE.unreadable, bytes, backupPresent: existsSync(target.backup) };
  }
  const nulls = [...text].filter((character) => character === "\u0000").length;
  if (nulls > 0 || text.trim().length < target.minBytes) {
    return { path: target.path, state: "corrupt", bytes, nulls, backupPresent: existsSync(target.backup) };
  }
  try {
    JSON.parse(text);
    return { path: target.path, state: "ok", bytes, backupPresent: existsSync(target.backup) };
  } catch (failure) {
    return { path: target.path, state: "corrupt", bytes, reason: String(failure), backupPresent: existsSync(target.backup) };
  }
}

/**
 * One whole pass over the manifest.
 * @param {{root?: string, home?: string, rows?: import("./manifest.mjs").PackageRow[], whale?: import("./manifest.mjs").WhaleRow|null, manifestErrors?: {path: string, message: string}[], manifestPath?: string}} [options] - overrides for tests.
 * @returns {object} the scan result.
 */
export function scanAll(options = {}) {
  const root = options.root ?? "";
  const home = options.home ?? "";
  const rows = options.rows ?? [];
  const report = {
    at: Date.now(),
    root,
    home,
    manifestPath: options.manifestPath ?? null,
    packages: [],
    homeSync: [],
    whale: null,
    byName: {},
  };
  for (const row of rows) {
    const result = scanPackage(row, root);
    report.packages.push(result);
    report.byName[row.id] = result;
    if (home.length > 0 && row.homeSync !== undefined) {
      const targets = scanHomeSync(row, root, home);
      result.homeSync = targets;
      report.homeSync.push({ id: row.id, targets });
    }
  }
  if (options.whale !== undefined && options.whale !== null) report.whale = scanGuardedFile(options.whale);
  report.summary = summarize(report, options.manifestErrors ?? []);
  return report;
}

/**
 * Count what a scan found, so callers can decide whether to act.
 * @param {object} report - a {@link scanAll} result.
 * @param {{path: string, message: string}[]} [manifestErrors] - schema complaints from the loader.
 * @returns {{ok: boolean, missing: number, porting: string[], notInstalled: string[], homeOutOfSync: number, guardedCorrupt: boolean, manifestErrors: number, hasManifest: boolean}} the tallies.
 */
export function summarize(report, manifestErrors = []) {
  const porting = report.packages.filter((entry) => entry.state === PACKAGE_STATE.needsPorting).map((entry) => entry.id);
  const notInstalled = report.packages.filter((entry) => entry.state === PACKAGE_STATE.notInstalled).map((entry) => entry.id);
  let missing = 0;
  for (const entry of report.packages) {
    if (entry.state === PACKAGE_STATE.needsRepair) missing += entry.files.filter((file) => file.state !== FILE_STATE.patched).length;
  }
  const homeOutOfSync = report.homeSync.reduce(
    (count, group) => count + group.targets.filter((target) => target.state !== FILE_STATE.patched).length,
    0,
  );
  const guardedCorrupt = report.whale !== null && report.whale.state === "corrupt";
  return {
    ok: missing === 0 && porting.length === 0 && notInstalled.length === 0 && homeOutOfSync === 0 && !guardedCorrupt,
    missing,
    porting,
    notInstalled,
    homeOutOfSync,
    guardedCorrupt,
    manifestErrors: manifestErrors.length,
    hasManifest: report.packages.length > 0 || report.whale !== null,
  };
}

/**
 * Render a scan as a short human report.
 * @param {object} report - a {@link scanAll} result.
 * @param {{home?: boolean, manifestErrors?: {path: string, message: string}[]}} [options] - include the files outside the packages.
 * @returns {string} markdown.
 */
export function describe(report, options = {}) {
  const errors = options.manifestErrors ?? [];
  const tally = report.summary ?? summarize(report, errors);
  const lines = [];
  if (report.manifestPath !== null) lines.push(`清单: ${report.manifestPath}`);
  if (errors.length > 0) {
    lines.push("");
    for (const error of errors) lines.push(`✗ 清单${error.path.length === 0 ? "" : ` ${error.path}`}: ${error.message}`);
  }
  if (report.packages.length === 0 && report.whale === null) {
    lines.push("");
    lines.push(
      report.manifestPath !== null && errors.length === 0
        ? `清单里还没有任何条目，所以没什么可守的。把要守护的包写进 ${report.manifestPath} 即可。`
        : "没有清单，所以没什么可守的。",
    );
    return lines.join("\n");
  }
  lines.push("");
  for (const entry of report.packages) {
    const version = entry.version === null ? "?" : entry.version;
    const moved = entry.state === PACKAGE_STATE.needsPorting;
    const head = moved
      ? `⚠ ${entry.id} ${version}（补丁基线 ${entry.expected}）—— 需要人工移植`
      : entry.state === PACKAGE_STATE.needsRepair
        ? `✗ ${entry.id} ${version} —— 补丁丢了`
        : entry.state === PACKAGE_STATE.notInstalled
          ? `· ${entry.id} —— 未安装`
          : entry.state === PACKAGE_STATE.unreadable
            ? `? ${entry.id} —— package.json 读不出`
            : `✓ ${entry.id} ${version}`;
    lines.push(head);
    for (const file of entry.files) {
      const tag = file.state === FILE_STATE.patched ? "✓" : "✗";
      lines.push(`  ${tag} ${file.path}  ${file.bytes}B${file.sha === null ? "" : `  sha ${file.sha}`}  ${file.label}`);
      if (file.missing.length > 0) lines.push(`      缺: ${file.missing.join(" · ")}`);
    }
    if (moved) for (const step of entry.porting) lines.push(`    → ${step}`);
  }
  if (options.home !== false && report.homeSync.length > 0) {
    for (const group of report.homeSync) {
      for (const target of group.targets) {
        const tag = target.state === FILE_STATE.patched ? "✓" : "✗";
        lines.push(`${tag} 家目录 ${target.path}（${target.reason}）`);
      }
    }
  }
  if (report.whale !== null) {
    const tag = report.whale.state === "ok" ? "✓" : "✗";
    lines.push(`${tag} ${report.whale.path}（${report.whale.state}）`);
  }
  lines.push(
    tally.ok
      ? "\n全部补丁在位。"
      : `\n${tally.missing} 个文件缺补丁、${tally.porting.length} 个包版本已变、${tally.notInstalled.length} 个包未安装、${tally.homeOutOfSync} 处家目录不同步${
          tally.guardedCorrupt ? "、受守护的文件损坏" : ""
        }${tally.manifestErrors > 0 ? `、清单有 ${tally.manifestErrors} 处写错` : ""}。`,
  );
  return lines.join("\n");
}
