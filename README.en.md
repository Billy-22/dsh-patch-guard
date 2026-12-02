# dsh-patch-guard

[简体中文](README.md)

A DeepSeek Harness bundle that stops plugin updates from swallowing your local fixes.

Installing a plugin goes through `pnpm add`: the whole directory is replaced by the published
build, and a profile is hoisted, so that directory *is* the one you edited. Nothing in the market
checks whether the user changed anything. So a local fix disappears quietly — one panel fix
vanished that way, leaving nothing behind but an `update-rollback` line in the market log.

This plugin compares your patch set against what is installed — when a plugin remounts, on a
timer, and when you ask it to — and puts back what went missing.

**It does not know what it is supposed to guard.** The manifest is *yours*, by default
`<DSH_HOME>/patch-guard/manifest.json`; the package ships only the engine, never somebody else's
patched source. With no manifest there is nothing to guard, and the report says so instead of
pretending otherwise.

## How it decides

| Situation | Action |
| --- | --- |
| version == patch baseline | compare the marker strings file by file; restore from the backup when one is missing |
| version != patch baseline | **report only**, list what needs porting by hand, write nothing |
| package not in the profile | record it as not installed, never recreate the directory |
| target file written within the last 3 seconds | wait for the next pass, never race a running update |

Why it will not paste across versions: an old-build patch applied to a new build reverts whatever
the new version fixed by itself — worse than a lost patch.

## What the manifest looks like

```json
{
  "packages": [
    {
      "id": "dsh-unlimited-retry",
      "baseline": "3.1.0",
      "backups": "backups/dsh-unlimited-retry",
      "porting": ["read validateConfigPatch() in the new index.js and add the missing keys"],
      "files": [
        {
          "path": "client.js",
          "marks": ["uptimeOf", "dispose()", "fetchedAt"],
          "label": "panel polling + uptime"
        }
      ]
    }
  ],
  "whale": { "path": ".dshw-api.json", "backup": ".dshw-api.json.goodbak" }
}
```

- **`baseline`** is the version the patch was written against. Use `"link"` to watch presence only
  and skip the version comparison.
- **`marks`** are hard evidence that the patch is present: pick lines the patch alone introduced.
  A word the stock build also contains proves nothing; a very short string matches everywhere. Both
  make the guard useless.
- **`backups`** holds whole post-patch files; omit `backup` to use the file name. Manifest paths
  resolve against the manifest's own directory; `whale` resolves against `$DSH_HOME`.
- Full schema in [manifest.schema.json](manifest.schema.json) — fill in `$schema` for editor
  completion.

A broken manifest is not swallowed: every schema error is listed at once, broken entries are
dropped, and the report says how many and why.

## Safety

- Every write is "temp file → unlink original → rename", never an in-place open of the target
  (profiles contain pnpm hard links; an in-place write would reach into the store).
- The file is rescanned immediately after the write; if a marker is still missing it is recorded as
  a failure rather than left on disk.
- It only touches files listed in the manifest. Anything else is left byte for byte alone.
- No network calls, no model calls.

## Install

**From GitHub** (both the market and the CLI accept the `github:` prefix; no npm package needed):

```
dsh plugin --profile desktop add github:Billy-22/dsh-patch-guard
```

Or install by repository address in the plugin market.

**From the release tarball** (same result, skips git):

```
dsh plugin --profile desktop add -w https://github.com/Billy-22/dsh-patch-guard/releases/latest/download/dsh-patch-guard.tgz
```

This bundle ships its own `cordis.patch.yml`, so the profile's `cordis.patch.yml` gains **no** row —
`dsh-patch-guard` appearing in `dsh.profile.bundles` is what says it installed.

**From a local directory** (while developing): `plugin_manager install_bundle` pointed at this
directory.

## Use

**Automatic.** Eight seconds after mount, then every 30 minutes; a remount of any guarded plugin
triggers an immediate pass (several triggers within two seconds collapse into one). Restoring is
allowed by default.

**In conversation:**

```
patch_guard action=status
patch_guard action=repair
patch_guard action=repair dryRun=true
```

**Commands:** `/patch-guard status | repair | report`.

**CLI** (works without the Harness running, e.g. from a boot script):

```
node bin/patch-guard.mjs status
node bin/patch-guard.mjs repair --dry-run
node bin/patch-guard.mjs repair --manifest ~/.dsh/patch-guard/manifest.json
```

Exit codes: `0` everything in place (or nothing to guard), `2` missing or needs porting, `1` the
guard itself failed.

**Traces:** `<DSH_HOME>/patch-guard/last-run.md` and `report.json`; an all-green scheduled scan
that changed nothing writes no files.

**Self-check** (no Harness, no profile touched): `node selfcheck.mjs --verbose`.

## Also guards whole-file rewrite targets

Small config files that are rewritten wholesale — `~/.dsh/.dshw-api.json` is one — can be left at
zero bytes by a crash, and the plugin reading it falls back to an empty default **silently**: the
user's custom models vanished that way. Add a `whale` section and the guard will:

- refresh the backup from the current contents when the file is healthy (that is what makes the
  backup worth having);
- keep the broken copy as `.corrupt-<timestamp>` (it may still hold lines the backup lacks) and
  restore from the backup when it is not.

`checkGuardedFiles: false` turns this off.

## Limits

- Only files registered in the manifest.
- After restoring `client.js` the browser still holds the old module — reload the page. Host-side
  files can be remounted automatically with `triggerReload` (an append-and-revert on
  `cordis.patch.yml`).
- It does not migrate patches. After a major plugin update, port them by hand and then move the
  baseline and backups to the new build.
- It checks that markers exist, not that the code is right.
