/**
 * Self-test for dsh-patch-guard: no Harness process, no profile writes.
 *
 *   node selfcheck.mjs            # 只在失败时说话
 *   node selfcheck.mjs --verbose  # 每一步都打印
 *
 * What it proves:
 *   1. The manifest loader resolves backup paths and rejects a bad schema by
 *      reporting every complaint instead of throwing on the first one.
 *   2. A file whose markers were removed is detected, and a repair restores it
 *      byte for byte.
 *   3. A package whose version moved past the baseline is reported and NOT
 *      written — a patch from the old build would roll the new build's fixes back.
 *   4. An empty profile reports `not-installed` instead of throwing, and an
 *      absent manifest is a plain "nothing to guard", not a failure.
 *   5. If the live manifest exists, every row's backup exists too.
 *
 * Exit code 0 = all good, 1 = something failed.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PACKAGE_STATE, describe, scanAll, scanPackage } from "./lib/scan.mjs";
import { repairAll } from "./lib/repair.mjs";
import { backupOf, homeDir, loadManifest, manifestPath, packagesDir } from "./lib/manifest.mjs";

const verbose = process.argv.includes("--verbose");
const say = (line) => {
  if (verbose) console.log(line);
};

let failures = 0;
/**
 * Assert one condition.
 * @param {boolean} condition - what must hold.
 * @param {string} label - what it proves.
 * @param {string} [detail] - extra context on failure.
 * @returns {void}
 */
function check(condition, label, detail) {
  if (condition) {
    say(`✓ ${label}`);
    return;
  }
  failures += 1;
  console.error(`✗ ${label}${detail === undefined ? "" : ` — ${detail}`}`);
}

/**
 * Write a file, creating its directory.
 * @param {string} path - destination.
 * @param {string} text - contents.
 * @returns {void}
 */
function put(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, "utf8");
}

/**
 * Compare two paths the way this host does.
 *
 * Windows paths are case-insensitive, and `os.tmpdir()` can hand back an
 * 8.3-shortened name (`C:\Users\ADMINI~1\...`) for a directory Node created
 * under its long name. String equality on the two spellings then fails for a
 * path that is perfectly correct, so fold case and resolve both.
 *
 * @param {string} left - one absolute path.
 * @param {string} right - another.
 * @returns {boolean} whether they name the same file.
 */
function samePath(left, right) {
  try {
    const a = realpathSync(left).toLowerCase();
    const b = realpathSync(right).toLowerCase();
    return a === b;
  } catch {
    return left.toLowerCase() === right.toLowerCase();
  }
}

/* ── 1. the live manifest, when the user has one ─────────────────────── */

const live = loadManifest({ path: manifestPath(homeDir(), "") });
if (live.present) {
  check(live.errors.length === 0, "本机清单没有 schema 错误", live.errors.map((error) => `${error.path}: ${error.message}`).join("; "));
  for (const row of live.rows) {
    for (const file of row.files) {
      check(existsSync(backupOf(row, file)), `备份存在 ${row.id}/${file.backupAsWritten}`, backupOf(row, file));
    }
  }
  say(describe(scanAll({ root: packagesDir(), home: homeDir(), rows: live.rows, whale: live.whale, manifestErrors: live.errors, manifestPath: live.path }), { home: true }));
} else {
  say(`（本机没有清单：${live.path}）`);
}

/* ── 2. schema complaints are collected, not thrown ──────────────────── */

{
  const bad = {
    packages: [
      { id: "no-baseline", files: [{ path: "a.js", marks: ["x"] }] },
      { id: "", baseline: "1.0.0", files: [] },
      { id: "no-marks", baseline: "1.0.0", files: [{ path: "a.js", marks: [] }] },
      { id: "ok-one", baseline: "1.0.0", files: [{ path: "a.js", marks: ["MARK"], backup: "b.js" }] },
    ],
  };
  const parsed = loadManifest({ path: join(tmpdir(), "patch-guard-not-there.json") });
  const sandbox = mkdtempSync(join(tmpdir(), "patch-guard-schema-"));
  try {
    put(join(sandbox, "manifest.json"), JSON.stringify(bad));
    const loaded = loadManifest({ path: join(sandbox, "manifest.json") });
    check(loaded.errors.length >= 3, "三处写错一次全报出来", `errors=${loaded.errors.length}`);
    check(loaded.rows.length === 1, "只有合规矩的那一条被收下", `rows=${loaded.rows.length}`);
    check(samePath(loaded.rows[0].files[0].backup, join(sandbox, "b.js")), "相对备份路径按清单目录解析", loaded.rows[0].files[0].backup);
    check(parsed.present === false && parsed.errors.length === 0, "清单不存在时不是错误");
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

/* ── 3. detect a removed patch, then repair byte for byte ────────────── */

const sandbox = mkdtempSync(join(tmpdir(), "patch-guard-"));
try {
  const backupText = "// patched build\nexport const MARK = \"REPAIRED\";\n";
  const backupPath = join(sandbox, "backup.js");
  put(backupPath, backupText);
  put(
    join(sandbox, "manifest.json"),
    JSON.stringify({
      packages: [
        {
          id: "demo-pkg",
          baseline: "1.2.3",
          summary: "selfcheck 用的假包",
          files: [{ path: "index.js", marks: ["REPAIRED"], backup: "backup.js", label: "示例补丁" }],
        },
      ],
    }),
  );
  const loaded = loadManifest({ path: join(sandbox, "manifest.json") });
  const row = loaded.rows[0];
  const packageDir = join(sandbox, "demo-pkg");
  put(join(packageDir, "package.json"), JSON.stringify({ name: row.id, version: row.baseline }));
  put(join(packageDir, "index.js"), "// stock build\nexport const MARK = \"STOCK\";\n");

  const before = scanPackage(row, sandbox);
  check(before.state === PACKAGE_STATE.needsRepair, "抹掉补丁后判为 needs-repair", before.state);
  check(before.files.every((entry) => entry.missing.length > 0), "文件点名了缺哪些标记");

  const pass = repairAll({ root: sandbox, home: "", rows: loaded.rows, dryRun: false, quietMs: 0 });
  check(pass.changed, "repair 报告有改写", JSON.stringify(pass.after.summary));
  check(readFileSync(join(packageDir, "index.js"), "utf8") === backupText, "还原后与备份逐字节相同");
  check(scanPackage(row, sandbox).state === PACKAGE_STATE.patched, "还原后判为 patched");
} catch (failure) {
  failures += 1;
  console.error(`✗ 沙箱测试崩了 — ${String(failure)}`);
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

/* ── 4. a moved version must not be written ──────────────────────────── */

const drift = mkdtempSync(join(tmpdir(), "patch-guard-drift-"));
try {
  const backupText = "// patched build\n";
  put(join(drift, "backup.js"), backupText);
  put(
    join(drift, "manifest.json"),
    JSON.stringify({
      packages: [
        {
          id: "drifted-pkg",
          baseline: "2.0.0",
          porting: ["重新读一遍新版 index.js，把补丁挪过去"],
          files: [{ path: "index.js", marks: ["MARK"], backup: "backup.js" }],
        },
      ],
    }),
  );
  const loaded = loadManifest({ path: join(drift, "manifest.json") });
  const row = loaded.rows[0];
  const packageDir = join(drift, "drifted-pkg");
  put(join(packageDir, "package.json"), JSON.stringify({ name: row.id, version: "9.9.9" }));
  const stock = "// stock build\n";
  put(join(packageDir, "index.js"), stock);

  const pass = repairAll({ root: drift, home: "", rows: loaded.rows, dryRun: false, quietMs: 0 });
  check(pass.packages[0].state === PACKAGE_STATE.needsPorting, "版本不符判为 needs-porting", pass.packages[0].state);
  check(pass.packages[0].writes.length === 0, "版本不符时一个文件都没写");
  check(pass.packages[0].porting.length > 0, "报告里给出待移植清单");
  check(readFileSync(join(packageDir, "index.js"), "utf8") === stock, "磁盘内容未被改动");
} catch (failure) {
  failures += 1;
  console.error(`✗ 版本漂移测试崩了 — ${String(failure)}`);
} finally {
  rmSync(drift, { recursive: true, force: true });
}

/* ── 5. an empty profile reports, it does not throw ──────────────────── */

const empty = mkdtempSync(join(tmpdir(), "patch-guard-empty-"));
try {
  put(
    join(empty, "manifest.json"),
    JSON.stringify({ packages: [{ id: "absent-pkg", baseline: "1.0.0", files: [{ path: "index.js", marks: ["M"] }] }] }),
  );
  const loaded = loadManifest({ path: join(empty, "manifest.json") });
  const scan = scanAll({ root: empty, home: "", rows: loaded.rows, manifestErrors: loaded.errors, manifestPath: loaded.path });
  check(scan.summary.notInstalled.length === 1, "空目录下判为未安装", String(scan.summary.notInstalled.length));
  check(scan.summary.porting.length === 0, "未安装不会被当成版本漂移");
  const nothing = scanAll({ root: empty, home: "", rows: [], manifestErrors: [], manifestPath: "(无)" });
  check(nothing.summary.hasManifest === false, "没有条目时如实说没什么可守");
  check(nothing.summary.ok === true, "没有条目不算失败");
  say(describe(scan, { home: false }));
} catch (failure) {
  failures += 1;
  console.error(`✗ 空目录测试崩了 — ${String(failure)}`);
} finally {
  rmSync(empty, { recursive: true, force: true });
}

console.log(failures === 0 ? "selfcheck 通过。" : `${failures} 项失败。`);
process.exit(failures === 0 ? 0 : 1);
