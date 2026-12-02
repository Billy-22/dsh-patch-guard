/**
 * Where a pass leaves a trace.
 *
 * A guard that only logs is a guard nobody notices, so every pass writes
 * `<home>/patch-guard/last-run.md` and updates `report.json`. A quiet pass
 * writes nothing at all: the files carry the last non-trivial result, and the
 * `at` field says how old it is.
 *
 * @module dsh-patch-guard/report
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Directory under `$DSH_HOME` holding the guard's state. */
export function guardDir(home) {
  return join(home, "patch-guard");
}

/**
 * Write a file so a reader never sees it half-written.
 * @param {string} path - destination.
 * @param {string} text - contents.
 * @returns {void}
 */
function writeAtomic(path, text) {
  const temp = `${path}.tmp-${process.pid}`;
  writeFileSync(temp, text, "utf8");
  renameSync(temp, path);
}

/**
 * Record one pass.
 * @param {string} home - DSH home.
 * @param {object} pass - a `repairAll` result.
 * @param {{reason?: string, trigger?: string, quiet?: boolean}} [meta] - why the pass ran.
 * @returns {{reportPath: string, summaryPath: string, wrote: boolean}} where it landed.
 */
export function record(home, pass, meta = {}) {
  const dir = guardDir(home);
  mkdirSync(dir, { recursive: true });
  const summaryPath = join(dir, "last-run.md");
  const reportPath = join(dir, "report.json");

  const interesting =
    pass.changed === true ||
    pass.after.summary.ok !== true ||
    meta.quiet !== true;
  if (!interesting) return { reportPath, summaryPath, wrote: false };

  const body = [];
  body.push(`# patch-guard — ${new Date(pass.at).toISOString()}`);
  body.push("");
  body.push(`- 触发: ${meta.trigger ?? "interval"}${meta.reason === undefined ? "" : ` (${meta.reason})`}`);
  body.push(`- 模式: ${pass.dryRun ? "dry run（只报告）" : pass.changed ? "已改写" : "检查"}`);
  body.push(`- profile: \`${pass.root}\``);
  body.push("");
  for (const entry of pass.packages) {
    body.push(`## ${entry.id} — ${entry.state}`);
    for (const write of entry.writes ?? []) {
      const note = write.reason === undefined ? "" : `（${write.reason}）`;
      body.push(`- ${write.state} \`${write.path}\`${note}`);
    }
    for (const skip of entry.skipped ?? []) {
      body.push(`- 跳过 ${skip.reason ?? "?"}${skip.path === undefined ? "" : ` \`${skip.path}\``}`);
    }
    for (const step of entry.porting ?? []) body.push(`- 待移植: ${step}`);
  }
  for (const group of pass.homeSync ?? []) {
    for (const target of group.targets ?? []) {
      body.push(`- ${group.id} → 家目录 \`${target.path}\`: ${target.state}${target.reason === undefined ? "" : `（${target.reason}）`}`);
    }
  }
  if (pass.whale !== null && pass.whale !== undefined) body.push(`- 小鲸鱼模型表: ${pass.whale.state}`);
  body.push("");
  body.push("## 扫描结果");
  body.push("");
  body.push("```");
  body.push(pass.after.report);
  body.push("```");

  writeAtomic(summaryPath, `${body.join("\n")}\n`);
  writeAtomic(
    reportPath,
    `${JSON.stringify(
      {
        at: pass.at,
        trigger: meta.trigger ?? "interval",
        reason: meta.reason ?? null,
        dryRun: pass.dryRun,
        changed: pass.changed,
        ok: pass.after.summary.ok,
        summary: pass.after.summary,
        packages: pass.packages,
        homeSync: pass.homeSync,
        whale: pass.whale,
      },
      null,
      2,
    )}\n`,
  );
  return { reportPath, summaryPath, wrote: true };
}

/**
 * Read the last recorded pass, if any.
 * @param {string} home - DSH home.
 * @returns {object|null} the stored report.
 */
export function lastReport(home) {
  try {
    return JSON.parse(readFileSync(join(guardDir(home), "report.json"), "utf8"));
  } catch {
    return null;
  }
}
