/**
 * dsh-patch-guard — where the list of guarded patches comes from.
 *
 * The guard ships with **no** built-in patch list. What it watches is a JSON
 * manifest that belongs to the user, by default
 * `<home>/patch-guard/manifest.json`. That keeps the published package honest:
 * it carries the engine, never somebody else's patched source.
 *
 * Each row names one package, the version the patch was written against, and
 * one entry per patched file: where it lives, what its backup is, and which
 * literal markers prove the patch is still there. `lib/scan.mjs` only reads;
 * `lib/repair.mjs` only writes from a row's backup. When the installed package
 * version differs from `baseline` the guard refuses to write — a patch replayed
 * onto a newer build would roll that build's own fixes back — and reports what
 * needs porting instead.
 *
 * @module dsh-patch-guard/manifest
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Directory holding this file: `<package>/lib`. */
const here = dirname(fileURLToPath(import.meta.url));

/** The package root. */
export const bundleRoot = resolve(here, "..");

/** Backups that travel inside the package, under `backups/<id>/`. */
export const backupsRoot = join(bundleRoot, "backups");

/** Default size ceiling for a file this guard will read whole (16 MiB). */
export const MAX_FILE_BYTES = 16 * 1024 * 1024;

/**
 * DSH home. `$DSH_HOME` wins; otherwise the platform home.
 * @param {NodeJS.ProcessEnv} [env] - environment.
 * @returns {string} absolute path.
 */
export function homeDir(env = process.env) {
  const explicit = env.DSH_HOME?.trim();
  if (explicit !== undefined && explicit.length > 0) return resolve(explicit);
  const userProfile = env.USERPROFILE?.trim() ?? env.HOME?.trim();
  return userProfile === undefined || userProfile.length === 0
    ? resolve(bundleRoot, "..", "..", ".dsh")
    : join(userProfile, ".dsh");
}

/**
 * The installed profile that holds third-party packages.
 * @param {NodeJS.ProcessEnv} [env] - environment.
 * @param {string} [profile] - profile name.
 * @returns {string} absolute path.
 */
export function profileDir(env = process.env, profile = "desktop") {
  const explicit = env.DSH_PROFILE_DIR?.trim();
  if (explicit !== undefined && explicit.length > 0) return resolve(explicit);
  return join(homeDir(env), "profiles", profile);
}

/**
 * `node_modules` of the profile.
 * @param {NodeJS.ProcessEnv} [env] - environment.
 * @param {string} [profile] - profile name.
 * @returns {string} absolute path.
 */
export function packagesDir(env = process.env, profile = "desktop") {
  return join(profileDir(env, profile), "node_modules");
}

/**
 * Where the manifest lives.
 * @param {string} home - DSH home.
 * @param {string} [explicit] - a path from the plugin's config; `""` means the default.
 * @returns {string} absolute path.
 */
export function manifestPath(home, explicit) {
  const trimmed = typeof explicit === "string" ? explicit.trim() : "";
  if (trimmed.length > 0) return resolve(trimmed);
  return join(home, "patch-guard", "manifest.json");
}

/**
 * One patched file, as written in the manifest.
 *
 * @typedef {object} FileRow
 * @property {string} path - relative to the package directory, `/`-separated.
 * @property {string} backup - absolute path to the patched bytes, filled by the loader.
 * @property {string} backupAsWritten - the path the manifest declared, for messages.
 * @property {string[]} marks - literal strings that must all appear in the patched file.
 * @property {string} label - one-line description shown in reports.
 */

/**
 * One patched package, as written in the manifest.
 *
 * @typedef {object} PackageRow
 * @property {string} id - package name, as it appears in the profile.
 * @property {string} baseline - the version every file row was patched against; `"link"` means watch presence only.
 * @property {string} backups - absolute backup directory, or `""`.
 * @property {string} summary - what this patch set does, for the report.
 * @property {FileRow[]} files - the patched files.
 * @property {string[]} porting - what to redo by hand when the version moved on.
 * @property {boolean} watchVersion - `false` skips the baseline comparison.
 * @property {{from: string, to: string, home?: string}[]} [homeSync] - copies written outside the package.
 */

/**
 * The registry whose corruption once emptied a user's model list.
 *
 * @typedef {object} WhaleRow
 * @property {string} path - absolute path of the guarded file.
 * @property {string} backup - absolute path of its fallback copy.
 * @property {number} minBytes - below this size the file counts as corrupt.
 */

const isString = (value) => typeof value === "string";
const isNonEmptyString = (value) => isString(value) && value.trim().length > 0;

/**
 * Resolve a path that may be absolute or relative to the manifest.
 * @param {string} baseDir - directory of the manifest file.
 * @param {string} value - path as written.
 * @returns {string} absolute path.
 */
function resolveAgainst(baseDir, value) {
  return isAbsolute(value) ? resolve(value) : resolve(baseDir, value);
}

/**
 * Turn the parsed JSON into rows, collecting every schema complaint instead of
 * throwing on the first one: a manifest with three mistakes should report three.
 *
 * `whale` paths are resolved against the Harness home, not the manifest
 * directory: the whole point of those rows is a file some plugin writes under
 * `$DSH_HOME`, so a manifest can move without breaking them.
 *
 * @param {unknown} raw - parsed JSON.
 * @param {{baseDir: string, home?: string}} options - where relative paths resolve.
 * @returns {{rows: PackageRow[], whale: WhaleRow|null, errors: {path: string, message: string}[]}} the result.
 */
export function parseManifest(raw, options) {
  const baseDir = options.baseDir;
  const home = options.home ?? baseDir;
  const errors = [];
  const rows = [];
  let whale = null;

  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    errors.push({ path: "", message: "顶层必须是一个对象，形如 {\"packages\": [...]}" });
    return { rows, whale, errors };
  }

  const list = raw.packages;
  if (list !== undefined && !Array.isArray(list)) {
    errors.push({ path: "packages", message: "必须是一个数组" });
  }

  for (const [index, entry] of (Array.isArray(list) ? list : []).entries()) {
    const where = `packages[${index}]`;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      errors.push({ path: where, message: "必须是一个对象" });
      continue;
    }
    if (!isNonEmptyString(entry.id)) {
      errors.push({ path: `${where}.id`, message: "必须是非空的包名" });
      continue;
    }
    const baseline = isString(entry.baseline) ? entry.baseline.trim() : "";
    if (baseline.length === 0) {
      // Without a baseline there is no way to tell "same build, patch missing"
      // from "new build, patch must be ported" — so the guard could only
      // mislead. Drop the row and say why.
      errors.push({ path: `${where}.baseline`, message: "必须写死补丁对应的版本号；只监视是否安装就写 \"link\"" });
      continue;
    }
    const backupDir = isNonEmptyString(entry.backups) ? resolveAgainst(baseDir, entry.backups.trim()) : "";
    const files = [];
    const declaredFiles = Array.isArray(entry.files) ? entry.files : [];
    for (const [fileIndex, file] of declaredFiles.entries()) {
      const fileWhere = `${where}.files[${fileIndex}]`;
      if (file === null || typeof file !== "object" || Array.isArray(file)) {
        errors.push({ path: fileWhere, message: "必须是一个对象" });
        continue;
      }
      if (!isNonEmptyString(file.path)) {
        errors.push({ path: `${fileWhere}.path`, message: "必须是相对包目录的路径" });
        continue;
      }
      if (!Array.isArray(file.marks) || file.marks.filter(isNonEmptyString).length === 0) {
        errors.push({ path: `${fileWhere}.marks`, message: "至少要有一个标记字符串" });
        continue;
      }
      const marks = file.marks.filter(isNonEmptyString);
      const declared = isNonEmptyString(file.backup)
        ? file.backup.trim()
        : file.path.replaceAll("\\", "/").split("/").pop();
      const backup = backupDir.length > 0 ? resolveAgainst(backupDir, declared) : resolveAgainst(baseDir, declared);
      files.push({
        path: file.path.trim(),
        backup,
        backupAsWritten: declared,
        marks,
        label: isNonEmptyString(file.label) ? file.label.trim() : file.path.trim(),
      });
    }
    const homeSync = [];
    for (const [syncIndex, sync] of (Array.isArray(entry.homeSync) ? entry.homeSync : []).entries()) {
      const syncWhere = `${where}.homeSync[${syncIndex}]`;
      if (sync === null || typeof sync !== "object" || !isNonEmptyString(sync.from) || !isNonEmptyString(sync.to)) {
        errors.push({ path: syncWhere, message: "需要 from（包内相对路径）与 to（$DSH_HOME 下的相对路径）" });
        continue;
      }
      homeSync.push({
        from: sync.from.trim(),
        to: sync.to.trim(),
        ...(isNonEmptyString(sync.home) ? { home: sync.home.trim() } : {}),
      });
    }
    const porting = Array.isArray(entry.porting) ? entry.porting.filter(isNonEmptyString) : [];
    if (declaredFiles.length > 0 && files.length === 0) {
      // A row whose every file entry failed validation would guard nothing while
      // still appearing in the report as a package with no files: say so and
      // drop it, so the report cannot imply coverage it does not have.
      errors.push({ path: `${where}.files`, message: `${declaredFiles.length} 个文件条目没有一个合规` });
      continue;
    }
    rows.push({
      id: entry.id.trim(),
      baseline,
      backups: backupDir,
      summary: isString(entry.summary) ? entry.summary.trim() : "",
      files,
      porting,
      watchVersion: entry.watchVersion !== false,
      ...(homeSync.length > 0 ? { homeSync } : {}),
    });
  }

  if (raw.whale !== undefined && raw.whale !== null) {
    const spec = raw.whale;
    if (typeof spec !== "object" || Array.isArray(spec) || !isNonEmptyString(spec.path)) {
      errors.push({ path: "whale.path", message: "必须是指向被守护文件的路径" });
    } else {
      const target = resolveAgainst(home, spec.path.trim());
      const backup = isNonEmptyString(spec.backup)
        ? resolveAgainst(home, spec.backup.trim())
        : `${target}.goodbak`;
      whale = { path: target, backup, minBytes: Number.isFinite(spec.minBytes) ? spec.minBytes : 64 };
    }
  }

  return { rows, whale, errors };
}

/**
 * Read the manifest.
 *
 * A missing file is not an error: a fresh install has nothing to guard yet, and
 * the report should say so plainly instead of blaming the user.
 *
 * @param {{path: string, home?: string}} options - absolute manifest path, and the home `whale` paths resolve against.
 * @returns {{rows: PackageRow[], whale: WhaleRow|null, errors: {path: string, message: string}[], path: string, present: boolean}} the loaded manifest.
 */
export function loadManifest(options) {
  const path = options.path;
  if (!existsSync(path)) return { rows: [], whale: null, errors: [], path, present: false };
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch (failure) {
    return { rows: [], whale: null, errors: [{ path: "", message: `读不出清单: ${String(failure)}` }], path, present: true };
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (failure) {
    return { rows: [], whale: null, errors: [{ path: "", message: `不是合法 JSON: ${String(failure)}` }], path, present: true };
  }
  const parsed = parseManifest(raw, { baseDir: dirname(path), home: options.home ?? homeDir() });
  return { ...parsed, path, present: true };
}

/**
 * Every place a row's backup may live, most durable first.
 *
 * 1. `backups/<id>/<basename>` inside the package — travels with the package.
 * 2. Whatever the manifest declared.
 *
 * @param {PackageRow} row - package row.
 * @param {FileRow} file - file row.
 * @returns {string[]} absolute candidate paths.
 */
export function backupCandidates(row, file) {
  const base = file.path.replaceAll("\\", "/").split("/").pop() ?? file.path;
  const bundled = join(backupsRoot, row.id, base);
  if (file.backup.length === 0) return [bundled];
  return [bundled, file.backup];
}

/**
 * Resolve a row's backup file: the first candidate that exists, else the
 * declared path so a caller's "backup missing" message points somewhere real.
 * @param {PackageRow} row - package row.
 * @param {FileRow} file - file row.
 * @returns {string} absolute backup path.
 */
export function backupOf(row, file) {
  const candidates = backupCandidates(row, file);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[candidates.length - 1];
}
