# dsh-patch-guard（补丁守卫）

[English](README.en.md)

一个 DeepSeek Harness 插件：**插件更新不该吃掉你打在这些插件上的改动。**

装插件时市场用的是 `pnpm add`，整目录换成发布构建；profile 是 hoisted 布局，那个目录就是被改过的那一个。市场里没有任何一步检查"用户改过这个文件没有"，所以本地修复会被悄悄抹掉——`dsh-unlimited-retry` 的面板修复就这么丢过一次，市场日志里躺着一条 `update-rollback: restored npm build v3.1.0`。

这个插件在插件重挂载、定时、以及你手动点名时对照你写的清单，缺了就还原。

**它不知道自己该守什么。** 清单是**你的**文件，默认 `<DSH_HOME>/patch-guard/manifest.json`；这个包只带引擎，不带别人的补丁源码。没清单就没什么可守的，报告会直说，不算失败。

## 判断规则

| 情况 | 动作 |
| --- | --- |
| 版本 == 补丁基线 | 逐文件比标记字符串，缺了就从备份整份还原 |
| 版本 != 补丁基线 | **只报告**，列出待人工移植的地方，一个字节都不写 |
| 包不在 profile 里 | 记为未安装，不重建目录 |
| 目标文件 3 秒内刚被写过 | 等下一轮，不和在跑的更新抢写 |

版本变了为什么不贴：旧构建上的补丁贴到新构建上，会把新版本自己修好的东西一起退回去——那比补丁丢了更糟。

## 清单长什么样

```json
{
  "packages": [
    {
      "id": "dsh-unlimited-retry",
      "baseline": "3.1.0",
      "backups": "backups/dsh-unlimited-retry",
      "porting": ["读新版 index.js 的 validateConfigPatch()，把缺的键补进去"],
      "files": [
        {
          "path": "client.js",
          "marks": ["uptimeOf", "dispose()", "fetchedAt"],
          "label": "面板轮询 + 运行时长"
        }
      ]
    }
  ],
  "whale": { "path": ".dshw-api.json", "backup": ".dshw-api.json.goodbak" }
}
```

- **`baseline`** 必须是补丁对应的那个版本。只监视"装没装"、不比较版本，写 `"link"`。
- **`marks`** 是"这个文件里必须有这几段字"的硬证据。要挑补丁独有的行，别挑原版本来也有的词——否则补丁丢了也验不出来。太短的关键字还会到处误命中。
- **`backups`** 放补丁后的整份文件；`backup` 省略就用文件名本身。清单里相对路径按清单所在目录解析，`whale` 按 `$DSH_HOME` 解析。
- 完整格式见 [manifest.schema.json](manifest.schema.json)，`$schema` 填上就能在编辑器里补全。

写错的清单不会被打闷：所有 schema 错误一次性列出来，坏掉的条目直接丢掉，报告里说清丢了几条、为什么。

## 安全边界

- 每次写都是"临时文件 → 删原件 → 改名"，从不就地打开目标文件写（profile 里有 pnpm 硬链接，就地写会顺着链接改到 store）。
- 写完立刻重扫，标记位仍缺就记为失败，坏结果不留盘。
- 只动清单里的文件；清单里没有的，一个字节都不碰。
- 不发网络请求、不调模型。

## 安装

**从 GitHub 装**（市场和 CLI 都支持 `github:` 前缀，不需要 npm 包）：

```
dsh plugin --profile desktop add github:Billy-22/dsh-patch-guard
```

或者在插件市场里按仓库地址装。

**从 release 里的 tgz 装**（和上面等价，只是不经过 git）：

```
dsh plugin --profile desktop add -w https://github.com/Billy-22/dsh-patch-guard/releases/latest/download/dsh-patch-guard.tgz
```

这个包自带 `cordis.patch.yml`，所以装完 profile 的 `cordis.patch.yml` **不会**多出一行——`dsh.profile.bundles` 里出现 `dsh-patch-guard` 才说明装上了。

**从本地目录装**（开发时）：`plugin_manager install_bundle`，指向本目录。

## 用法

**自动**：挂载后 8 秒跑一遍，之后每 30 分钟一次，清单内插件被重新挂载时立刻补跑（2 秒内的多次触发放一起）。默认允许还原。

**对话里**：

```
patch_guard action=status
patch_guard action=repair
patch_guard action=repair dryRun=true
```

**命令**：`/patch-guard status | repair | report`。

**命令行**（Harness 没起也能用，例如开机脚本）：

```
node bin/patch-guard.mjs status
node bin/patch-guard.mjs repair --dry-run
node bin/patch-guard.mjs repair --manifest ~/.dsh/patch-guard/manifest.json
```

退出码：`0` 全在位（或没什么可守），`2` 有缺/需移植，`1` 自己出错。

**痕迹**：`<DSH_HOME>/patch-guard/last-run.md` 与 `report.json`；全绿且无改写的定时扫描不写盘。

**自检**（不启 Harness、不动 profile）：`node selfcheck.mjs --verbose`。

## 顺带守一下整文件改写的小东西

`~/.dsh/.dshw-api.json` 这种"整份重写"的小配置文件，断电/崩溃会留下全 0 字节，而读它的插件解析失败就**静默**退回空默认——用户配的自定义模型就这么整排消失过。清单里加一段 `whale`，守卫会：

- 文件正常但备份落后 → 用当前内容刷新备份（这样备份才有意义）；
- 文件损坏 → 把坏的那份留成 `.corrupt-<时间戳>`（里面可能还有备份没覆盖的行），再用备份还原。

`checkGuardedFiles: false` 可以关掉这一项。

## 已知局限

- 只管清单里登记过的文件。
- 还原 `client.js` 之后浏览器里那份模块还是旧的，要刷新页面；host 侧文件可开 `triggerReload` 自动重挂（对 `cordis.patch.yml` 做一次追加-还原）。
- 不迁移补丁：插件大版本更新后要人工移植，再把基线版本与备份换成新构建的结果。
- 只验标记字符串在不在，不验语义。
