# 插件更新 · dsh-auto-update

给 **DeepSeek Harness（DSH）** 用的插件更新器：在左侧栏「插件市场」下面多一个「插件更新」入口，
点开是一个整页工作台——定时检查插件市场的新版本、按需安装、切任意历史版本、备份回滚、健康体检、卸载。

它不自己调 pnpm、不重写 profile 的 `package.json`，而是复用宿主内置的 `pluginManager`
（`listBundles` / `listVersions` / `updateBundle` / `setBundleEnabled`），
和设置里的「插件市场」走同一条安装通道、同一份锁，不会互相踩踏。

## 界面

- **插件更新**：4 张状态色块（本次更新 / 待处理 / 上次检查数 / 耗时）、立即检查 / 全部升级 / 刷新、
  已装插件列表（可展开看全部版本）、最近一次运行与历史。
- **备份与体检**：体检结果卡、本地备份卡、配置目录卡，以及逐条的备份与「恢复」按钮。
- 顶栏：左边一个状态圆点（悬停看上次检查 / 下次自动检查），右边齿轮打开设置；插件自己有新版本时，齿轮左边会多一个「自身有新版 x.y.z」胶囊。
- 顶部只留一个状态点（悬停看上次检查与下次自动检查时间）+ 右上角齿轮打开设置。
- 有更新已铺到磁盘但还没生效时，页面顶部会出现一条提示 + 「立即重启」按钮。

## 功能

| 能力 | 说明 |
| --- | --- |
| 定时检查 | 启动后延迟若干秒首查，之后按周期轮询；只检查不发包，除非开了自动安装 |
| 自动安装 | 打开后按「单次最多安装 / 安装间隔」逐个升级，跳过不兼容与已废弃版本 |
| 跳过名单 | 设置里勾选「不自动更新的包」，写进 `exclude`，自动检查不会动它们 |
| 版本管理 | 展开任意插件看全部可安装版本（含发布时间、最新/已装/不兼容标记），可切到任意版本 |
| 备份 / 回滚 | 切换版本与卸载前自动把当前版本整份备份到 `~/.dsh/auto-update/backups/`，可一键恢复 |
| 健康体检 | 查同时装了别的更新器、`cordis.patch.yml` 条目重复、profile 声明了但目录不存在等 |
| 卸载 | 行内卸载，带二次确认 + 自动备份 |
| 重启策略 | 「更新完自动重启 DSH」可选（默认关）；关着时只在页面顶部提示，由你点「立即重启」 |
| 自身版本 | 每轮顺带查插件自己的新版本（GitHub 主分支优先，读不到退 npm registry）；面板右上出现「自身有新版」胶囊，点一下装到磁盘、重启生效 |
| 事后修复 | 每轮安装后复查 bundle 是否还在、是否仍启用，被摘掉的自动补回，避免插件静默停用 |

不改的东西：不自动替换自己（运行途中换自身代码会崩，所以只做「发现 + 一键/一句命令」）、不碰 Git 安装的包、不动官方/内置 bundle、
不改用户手写的 patch。

## Agent 工具

| 工具 | 用途 |
| --- | --- |
| `auto_update_status` | 看设置、下次检查时间、最近一次运行与历史。只读。 |
| `auto_update_run` | 立即跑一次。`apply:false` 只检查；`only:["billion-context"]` 限定包。 |
| `auto_update_config` | 改设置（立即生效并持久化）。 |

## HTTP 接口

宿主侧在 `webServer` 上挂了 `/auto-update/api/*`（面板自己用，也可直接 curl）：

| 接口 | 说明 |
| --- | --- |
| `GET /state` | 设置、运行状态、最近一次结果、历史、pending |
| `POST /check` · `POST /apply` | 检查 / 安装（可带 `only`） |
| `GET /bundles` | 已装 bundle 清单（含版本、是否官方） |
| `GET /versions?name=` | 某插件在 registry 上的全部版本 + 与当前 DSH 的兼容性 |
| `POST /switch` | 切到指定版本（先备份） |
| `GET /backups` · `POST /restore` | 备份列表 / 恢复某个备份 |
| `POST /uninstall` | 卸载（先备份） |
| `GET /health` | 体检报告 |
| `POST /config` | 改设置 |
| `POST /restart` | 重启 DSH（延迟拉起新进程后退出旧进程） |
| `GET·POST /self-update` | 查自身有没有新版本（POST = 强制重查并装到磁盘） |

## 默认配置

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `enabled` | `true` | 总开关；关掉后定时器不触发，仍可手动跑 |
| `autoApply` | `false` | `false` = 只检查并列出可更新 |
| `intervalMinutes` | `30` | 检查周期 |
| `startupDelaySeconds` | `150` | 启动后首查延迟 |
| `maxPerRun` | `5` | 单次最多安装几个（0 = 不限） |
| `delayMs` | `3000` | 两次安装之间的间隔 |
| `include` / `exclude` | `[]` | 白名单 / 黑名单（包名） |
| `allowIncompatible` | `false` | 是否允许装带不兼容标记的版本 |
| `restartAfterUpdate` | `false` | 需要重启才生效时，是否自动重启 DSH |

状态在 `~/.dsh/auto-update/state.json`，日志 `auto-update.log`（超 512 KiB 自动轮转），
备份在 `~/.dsh/auto-update/backups/`。

## 安装

本机开发时用 link 方式装进 profile：

```jsonc
// ~/.dsh/profiles/<profile>/package.json
{ "dependencies": { "dsh-auto-update": "link:E:/path/to/dsh-auto-update" } }
```

```yaml
# ~/.dsh/profiles/<profile>/cordis.patch.yml
- insert:
    - id: auto-update
      name: dsh-auto-update
```

装完**重启一次 DSH Desktop**：bundle 行是启动时从包自己的 `cordis.patch.yml` 插进去的，
运行中新增的 bundle 不能被热加载。

## 目录

```
index.js           宿主侧：定时器、安装、版本/备份/卸载/体检、HTTP 接口、三个工具
client.js          浏览器侧：侧栏入口 + 整页面板（React + 内联 CSS）
cordis.patch.yml   bundle 注入
locale/zh.json     文案
icon.svg           侧栏图标
```

## 已知限制

- 更新**正在运行的插件**时，浏览器侧代码要等页面重载、宿主侧代码要等 DSH 重启才生效；
  这类更新会被标成 `restart-required` 并进 `pending`，下次启动 60 秒后自动补完。
- 走 pnpm 的 registry 通道，网络不通或 registry 限流时这一轮会失败，原因写在 `failed[].error` 与日志里，下一轮重试。
- 版本信息的「发布日期」来自 registry 的 `time` 字段；npm 不提供 changelog，所以没有逐版更新说明。

## License

MIT
