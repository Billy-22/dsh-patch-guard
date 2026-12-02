/**
 * dsh-patch-guard — keep the local patches on third-party plugins alive across
 * market updates.
 *
 * The market installs with plain `pnpm add`, which replaces a plugin's whole
 * directory; the profile is hoisted, so the directory it replaces is the patched
 * one. Nothing in the market checks for local modifications. This plugin watches
 * plugin (re)mounts, scans the manifest after each one, and restores a file from
 * its backup when the installed version still matches the version the patch was
 * written against. When the version moved on it refuses to write and says what
 * needs porting instead.
 *
 * What it guards is a file the user owns — by default
 * `<home>/patch-guard/manifest.json`. The package ships the engine, not somebody
 * else's patched source.
 *
 * It registers one tool (`patch_guard`), one slash command (`/patch-guard`),
 * and an optional periodic pass.
 *
 * @module dsh-patch-guard
 */
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { homeDir, loadManifest, manifestPath, packagesDir, profileDir } from "./lib/manifest.mjs";
import { describe, scanAll } from "./lib/scan.mjs";
import { repairAll } from "./lib/repair.mjs";
import { lastReport, record } from "./lib/report.mjs";
import { nudge, recordNudge } from "./lib/reload.mjs";

export const name = "patch-guard";
export const inject = ["timer"];

/** Plugin configuration. Every field is `loose`: the settings form rewrites the row and must not lose a key. */
export const Config = z
  .object({
    manifestFile: z.string().default("").loose().description("补丁清单的路径。留空用 $DSH_HOME/patch-guard/manifest.json。"),
    autoRepair: z.boolean().default(true).loose().description("补丁丢了就自动从备份还原。关掉后每次扫描只报告。"),
    checkOnStart: z.boolean().default(true).loose().description("插件挂载后跑一遍扫描。"),
    startDelayMs: z.natural().default(8000).loose().description("启动后等多久才跑第一遍，让宿主先启动完。"),
    watchMounts: z.boolean().default(true).loose().description("插件被重新挂载（例如市场就地更新）后立刻复查。"),
    intervalMinutes: z.natural().default(30).loose().description("每隔多少分钟复查一次；0 关掉定时复查。"),
    triggerReload: z.boolean().default(false).loose().description("还原后自动 nudge 一次，让宿主重新加载插件。只对 host 侧文件有效，client.js 仍要刷新页面。"),
    checkGuardedFiles: z.boolean().default(true).loose().description("顺带检查清单里 whale 那类整文件改写的小文件（被写坏就从备份还原）。"),
    quietMs: z.natural().default(3000).loose().description("文件在这么多毫秒内刚被写过时先不动手，避免和正在进行的更新抢写。"),
    profileName: z.string().default("desktop").loose().description("哪个 profile 的 node_modules 需要看守。"),
  })
  .description("守卫本地补丁：插件更新后自动把打在它们身上的改动补回来，版本变了则只报告不盲贴。");

/**
 * Mount the plugin.
 * @param {object} ctx - cordis host context.
 * @param {object} config - validated {@link Config} value.
 */
export function apply(ctx, config) {
  const home = homeDir();
  const root = () => packagesDir(process.env, config.profileName);
  const profile = () => profileDir(process.env, config.profileName);
  const manifest = () => loadManifest({ path: manifestPath(home, config.manifestFile) });

  /**
   * Run one pass and record it.
   * @param {string} trigger - `start` / `mount` / `interval` / `manual`.
   * @param {{dryRun?: boolean, reason?: string, quiet?: boolean}} [options] - per-call overrides.
   * @returns {object} the pass result plus where it was recorded.
   */
  function run(trigger, options = {}) {
    const loaded = manifest();
    const pass = repairAll({
      root: root(),
      home,
      rows: loaded.rows,
      whale: loaded.whale,
      manifestErrors: loaded.errors,
      manifestPath: loaded.path,
      dryRun: options.dryRun ?? config.autoRepair !== true,
      quietMs: config.quietMs,
      checkGuardedFiles: config.checkGuardedFiles === true,
    });
    const stored = record(home, pass, {
      trigger,
      reason: options.reason,
      quiet: options.quiet === true || trigger === "interval",
    });
    if (pass.changed && config.triggerReload === true) {
      // A nudge waits ~8s; keep it off the scan path so a slow reconcile cannot
      // hold up the next scan.
      void nudge(profile()).then((result) => recordNudge(home, result, `${trigger}:${options.reason ?? ""}`));
    }
    if (pass.after.summary.ok !== true) {
      ctx.logger?.warn?.(
        `patch-guard: ${pass.after.summary.missing} 个文件缺补丁` +
          `${pass.after.summary.porting.length > 0 ? `、版本已变: ${pass.after.summary.porting.join(",")}` : ""}` +
          `${loaded.errors.length > 0 ? `、清单有 ${loaded.errors.length} 处写错` : ""}`,
      );
    }
    return { ...pass, stored };
  }

  // Everything below lives under one timer injection: a child context per
  // event would leak a fiber for every remount.
  ctx.inject(["timer"], (timerCtx) => {
    let pending = null;
    let pendingReason = null;

    /**
     * Coalesce bursts of mount events into one pass.
     * @param {string} reason - what asked for it.
     * @returns {void}
     */
    const schedule = (reason) => {
      if (pending !== null) {
        pendingReason = reason;
        return;
      }
      pendingReason = reason;
      pending = timerCtx.setTimeout(() => {
        pending = null;
        const why = pendingReason;
        try {
          run("mount", { reason: why });
        } catch (failure) {
          ctx.logger?.warn?.(`patch-guard: ${String(failure)}`);
        }
      }, 2000);
    };

    if (config.watchMounts === true) {
      const loaded = manifest();
      const watched = new Set(loaded.rows.map((row) => row.id));
      ctx.on("internal/plugin", (fiber) => {
        const mounted = fiber?.entry?.options?.name;
        if (typeof mounted !== "string" || !watched.has(mounted)) return;
        schedule(`已重新挂载: ${mounted}`);
      });
    }

    const intervals = [];
    if (config.checkOnStart === true) {
      intervals.push(
        timerCtx.setTimeout(() => {
          try {
            run("start");
          } catch (failure) {
            ctx.logger?.warn?.(`patch-guard: 启动扫描失败: ${String(failure)}`);
          }
        }, config.startDelayMs),
      );
    }
    if (config.intervalMinutes > 0) {
      intervals.push(
        timerCtx.setInterval(() => {
          try {
            run("interval", { quiet: true });
          } catch (failure) {
            ctx.logger?.warn?.(`patch-guard: 定时扫描失败: ${String(failure)}`);
          }
        }, config.intervalMinutes * 60_000),
      );
    }

    return () => {
      if (pending !== null) pending();
      pending = null;
      for (const stop of intervals) stop();
    };
  });

  ctx.inject(["tools"], (toolCtx) => {
    const dispose = toolCtx.tools.register(
      defineTool({
        name: "patch_guard",
        description: [
          "Check (and optionally restore) the local patches this profile carries on third-party plugins.",
          "A market update replaces a plugin's whole directory with the published build, which silently erases every local fix; the guard reads a manifest of patched files, their backups, and marker strings, from $DSH_HOME/patch-guard/manifest.json by default.",
          "action=status only reads. action=repair restores from the backups, but only when the installed version still equals the version the patch was written against — otherwise it reports what needs porting by hand.",
          "Pass dryRun=true to see what a repair would write.",
        ].join(" "),
        parameters: {
          action: {
            type: "string",
            enum: ["status", "repair"],
            description: "status: read-only report. repair: scan and restore missing patches from their backups.",
          },
          dryRun: {
            type: "boolean",
            description: "With action=repair, report what would be written instead of writing. Defaults to false for repair, and has no effect on status.",
          },
        },
        output: {
          schema: {
            type: "object",
            additionalProperties: false,
            properties: {
              ok: { type: "boolean" },
              action: { type: "string" },
              dryRun: { type: "boolean" },
              changed: { type: "boolean" },
              report: { type: "string" },
              summary: {
                type: "object",
                additionalProperties: false,
                properties: {
                  missing: { type: "number" },
                  porting: { type: "array", items: { type: "string" } },
                  homeOutOfSync: { type: "number" },
                  guardedCorrupt: { type: "boolean" },
                  manifestErrors: { type: "number" },
                },
              },
            },
          },
          render(_args, value) {
            return [{ type: "text", text: value.report }];
          },
        },
        async execute(args) {
          const summarize_ = (summary) => ({
            missing: summary.missing,
            porting: summary.porting,
            homeOutOfSync: summary.homeOutOfSync,
            guardedCorrupt: summary.guardedCorrupt,
            manifestErrors: summary.manifestErrors,
          });
          if (args.action === "status") {
            const loaded = manifest();
            const scan = scanAll({
              root: root(),
              home,
              rows: loaded.rows,
              whale: loaded.whale,
              manifestErrors: loaded.errors,
              manifestPath: loaded.path,
            });
            const previous = lastReport(home);
            const tail =
              previous === null ? "" : `\n上一次扫描: ${new Date(previous.at).toISOString()}（${previous.changed ? "有改写" : "无改写"}）`;
            return {
              ok: scan.summary.ok,
              action: "status",
              dryRun: true,
              changed: false,
              report: `${describe(scan, { home: true, manifestErrors: loaded.errors })}${tail}`,
              summary: summarize_(scan.summary),
            };
          }
          const dryRun = args.dryRun === true;
          const pass = run("manual", { dryRun, reason: "tool" });
          return {
            ok: pass.after.summary.ok,
            action: "repair",
            dryRun,
            changed: pass.changed,
            report: `${dryRun ? "Dry run" : "Repair pass"} over ${pass.root}\n${pass.after.report}`,
            summary: summarize_(pass.after.summary),
          };
        },
        isConcurrencySafe: false,
      }),
    );
    return () => dispose();
  });

  ctx.inject(["commands"], (commandCtx) => {
    const dispose = commandCtx.commands.register({
      name: "patch-guard",
      description: "检查/复原本地补丁：`/patch-guard status`、`/patch-guard repair`、`/patch-guard report`。",
      input: { hint: "status | repair | report", recordInput: false },
      async handler(invocation) {
        const verb = invocation.rawInput.trim().split(/\s+/).filter((word) => word.length > 0)[0] ?? "status";
        if (verb === "report") {
          const previous = lastReport(home);
          return previous === null
            ? { kind: "error", text: "还没有跑过扫描。先 `/patch-guard status`。" }
            : { kind: "success", text: `上一次扫描 ${new Date(previous.at).toISOString()}：${JSON.stringify(previous.summary)}` };
        }
        if (verb !== "status" && verb !== "repair") {
          return { kind: "error", text: `未知参数 "${verb}"，用 status / repair / report。` };
        }
        if (verb === "status") {
          const loaded = manifest();
          const scan = scanAll({
            root: root(),
            home,
            rows: loaded.rows,
            whale: loaded.whale,
            manifestErrors: loaded.errors,
            manifestPath: loaded.path,
          });
          return { kind: scan.summary.ok ? "success" : "error", text: describe(scan, { home: true, manifestErrors: loaded.errors }) };
        }
        const pass = run("manual", { dryRun: false, reason: "command" });
        return { kind: pass.after.summary.ok ? "success" : "error", text: pass.after.report };
      },
    });
    return () => dispose();
  });

  const loaded = manifest();
  ctx.logger?.info?.(
    `patch-guard: 清单 ${loaded.path}${loaded.present ? `（${loaded.rows.length} 个包）` : "（还没有清单）"}；` +
      `启动后 ${config.startDelayMs}ms 首扫${config.intervalMinutes > 0 ? `，每 ${config.intervalMinutes} 分钟复查` : ""}` +
      `${config.autoRepair === true ? "，可自动还原" : "，只报告"}`,
  );
}
