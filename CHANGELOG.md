## 0.3.1

- 失败原因看得见了：最近一次运行里失败条目现在直接写「原因：…」，并把更细的报错（pnpm 退出码 / 被拒绝的 kind）作为第二行灰色备注。
- 插件列表里上次失败的包会挂红色「上次失败」标签，鼠标悬停能看到完整原因；更早的运行列表补上「失败 N」计数。
- 运行中占用导致热替换失败时，宿主会尝试把新版本铺到磁盘；这一步失败的原因（没有 runPnpm、被插件管理器拒绝、pnpm 退出码）现在会一起记进失败记录里，不再只留一个 undle-in-use。

## 0.3.0 — 2026-12-12

新增：**自身版本自检**。以前「不更新自己」只是个静默跳过，用户装完之后根本不知道插件本身还该不该升级。

- 每轮检查顺带查自己的新版本：先读 `raw.githubusercontent.com/Xshi-233/dsh-auto-update/main/package.json`，读不到再退到 npm registry；6 小时缓存，`GET /api/self-update` 可强制刷新。
- 面板右上角出现「自身有新版 x.y.z」胶囊，鼠标悬停能看到当前版本、来源与安装方式；点一下就是更新动作：
  - registry / 市场安装 → 用 `pnpm add dsh-auto-update@<latest> --save-exact` 铺到磁盘，提示重启 DSH 生效；
  - `link:`/本地仓库安装 → 不擅自替你在仓库里乱动，直接告诉你该跑的 `git -C <路径> pull`。
- 仍然**不自动替换自己**：运行途中换掉自身代码会直接崩，所以这里只做「发现 + 一键/一句命令」，由人决定什么时候重启。
- `skipped` 里 self 那条的说明也带上了「仓库里已有 x.y.z」的信息，不再是干巴巴的「不更新自身」。

# 更新日志

## 0.2.0 — 2026-12-12

按使用者反馈修复三个问题，并统一了「先有退路再升级」的原则。

### 修复

- **自动更新不再没备份**：定时更新走 `installWithRetry()` 时，先 `backupPackage()` 把旧版本整份备份到 `~/.dsh/auto-update/backups/<包名>@<版本>-<时间>/`，再调 `pluginManager.updateBundle()`。备份失败就整轮跳过该包并记进 `failed`，不会再出现「升上去了但没有退路」。此前只有手动切版本的 `installExact()` 才备份，定时更新从不备份。
- **更新后 `bundles` 被裁掉能自愈**：每轮真正安装前先把 `profile/package.json` 整份快照到 `backups/profile-<时间>/`，装完核对 `dsh.profile.bundles` 行数；变少就把快照原样写回，并把动作记进 `repaired`（面板「修复」列会显示 `manifest-restored`）。之前出现过一次更新后 `bundles` 从 25 行被裁到 2 行、21 个插件全不加载的事故，且当时没有任何快照可用。
- **重启不再写死 Windows**：新增 `relaunch(execPath)`。Windows 仍用 `cmd.exe /c timeout + start`；macOS / Linux 改用 `sh -c 'sleep 2; exec "$0" "$@"'`，参数通过 argv 传递。同时监听 `child.on('error')`，`spawn` 失败只返回 `{ ok: false }`，`/api/restart` 回 500 并在界面提示「重启失败」，宿主不会被未捕获异常带走。macOS 上 `spawn('cmd.exe')` 的 `ENOENT` 曾直接触发宿主退出码 1（崩溃日志 `crash-2026-12-12T03-12-37-581Z-host.log`）。

### 改进

- `installed` 记录新增 `backup` 字段，指向本次更新前的备份 id，可直接在「备份与体检」页回滚。
- `/api/restart` 改成「新进程真的拉起来了才退出自己」，返回 500 时进程继续运行。

### 已知限制

- 宿主 / 插件管理器在 `package-moved` 回放时整体重写 `profile/package.json` 的行为不在本插件里，本插件只能做事后自愈，没法从根上拦住；建议上游禁止该回放。
- `pluginFiles` 分区不可移植，同步永不带本地插件 tarball（只进全量备份）。

## 0.1.0 — 2026-12-08

首个可用版本：面板化插件更新（列表 / 批量升级 / 版本回退 / 卸载 / 备份恢复 / 健康体检），支持定时检查、启动延迟、失败退避，以及 `auto_update_status`、`auto_update_run`、`auto_update_config` 三个工具。
