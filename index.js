/**
 * dsh-auto-update — 自动把当前 DSH profile 里已安装的第三方插件，升级到插件市场（npm registry）上的最新版本。
 *
 * 设计要点：
 * 1. 复用宿主已内置的 `pluginManager` 服务（`listBundles` / `listVersions` / `updateBundle` / `setBundleEnabled`），
 *    不自己调 pnpm，也不碰 profile 的 package.json，避免和 GUI 插件市场抢锁。
 * 2. `listVersions()` 返回的 versions 已经只包含「比已装版本新」的条目，newest first，且带 `incompatible`
 *    与 `deprecated` 标记 —— 只挑最新且兼容、未废弃的那个版本。
 * 3. 每次 updateBundle 之后复查 bundle 是否还在、是否还 enabled：历史事故里更新失败会先删掉 bundles 行再拒绝更新，
 *    漏补就会让插件静默「自己停用」，所以这里用 setBundleEnabled(name, true) 自动回收。
 * 4. 更新后是否需要重启，按 updateBundle 返回的 `application` 字段如实报告
 *    （打包版没有 HMR，一律 `restart-required`）。
 */

import { appendFile, cp, mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 插件自己的包名；升级自己会在运行途中把自己的代码换掉，一律跳过。 */
const SELF_NAME = 'dsh-auto-update'

/** 默认设置，`cordis.patch.yml` 里的 config 与运行时 auto_update_config 都会覆盖它。 */
export const DEFAULT_SETTINGS = Object.freeze({
  /** 总开关。关掉后定时器不再触发，工具仍可手动运行。 */
  enabled: true,
  /** true = 发现新版本直接装；false = 只检查并在状态里列出可更新的版本。 */
  autoApply: false,
  /** 检查周期（分钟）。 */
  intervalMinutes: 30,
  /** 启动后第一次检查前等待的秒数，避开启动时的 pnpm / registry 竞争。 */
  startupDelaySeconds: 150,
  /** 单次运行最多安装几个插件，避免一次性重装太多包。 */
  maxPerRun: 5,
  /** 两次 updateBundle 之间的间隔（毫秒），给 pnpm 释放文件锁的时间。 */
  delayMs: 3000,
  /** 只更新这些包；空数组 = 全部已安装第三方 bundle。 */
  include: [],
  /** 永不自动更新这些包。 */
  exclude: [],
  /** 允许带着不兼容标记的版本一起跳过（默认跳过不兼容版本）。 */
  allowIncompatible: false,
  /** 装完需要重启才生效时，是否自动重启 DSH（默认关，只在界面提示）。 */
  restartAfterUpdate: false,
  /** 状态与日志目录；空 = `~/.dsh/auto-update`。 */
  stateDir: '',
  /** 日志文件达到该字节数时轮转一次。 */
  logMaxBytes: 512 * 1024,
})

const HISTORY_LIMIT = 20

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const iso = (time = Date.now()) => new Date(time).toISOString()

function messageOf(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/** 面板接口的 JSON 响应；头已发过就安静放弃。 */
function sendJson(res, status, payload) {
  try {
    if (res?.headersSent || res?.writableEnded) return
    const body = JSON.stringify(payload ?? null)
    res.statusCode = status
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(body)
  } catch {
    /* 连接已断开时忽略 */
  }
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key)
}

/** 数字字段取整并夹到区间内；非数字回落到默认值。 */
function clampNumber(value, fallback, min, max, integer = true) {
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed)) return fallback
  const rounded = integer ? Math.round(parsed) : parsed
  return Math.min(max, Math.max(min, rounded))
}

function normalizeList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback]
  return [...new Set(value.filter((item) => typeof item === 'string' && item.trim() !== '').map((item) => item.trim()))]
}

/** 把配置规范化成完整的设置对象；未知字段一律忽略。 */
/**
 * 延迟拉起一个新进程再退出自己。cmd 里先等 2 秒，保证 HTTP 响应和日志都落地。
 */
/**
 * 拉起一个新进程再退出自己。跨平台：
 * - Windows：cmd.exe /c 先等 2 秒（让 HTTP 响应与日志落盘）再 start 新进程；
 * - macOS / Linux：sh -c 'sleep 2; exec "$0" "$@"'，参数走 argv，不经 shell 拼接。
 * 关键：spawn 失败只返回 { ok: false }，绝不留下未监听的 error 事件，
 * 否则 Node 会把 ENOENT 当成未捕获异常把宿主带走（macOS 上就是这么崩的）。
 */
export function relaunch(execPath, argv = process.argv) {
  const extra = argv && argv[1] && !String(argv[1]).startsWith('-') ? [String(argv[1])] : []
  return new Promise((resolve) => {
    let settled = false
    const settle = (ok, error) => {
      if (settled) return
      settled = true
      resolve({ ok, error })
    }
    let child
    try {
      if (process.platform === 'win32') {
        const quoted = String(execPath).replace(/"/g, '""')
        const passthrough = extra.length > 0 ? ` "${extra[0].replace(/"/g, '""')}"` : ''
        const command = `timeout /t 2 /nobreak >nul & start "" "${quoted}"${passthrough}`
        child = spawn('cmd.exe', ['/c', command], { detached: true, stdio: 'ignore', windowsHide: true })
      } else {
        child = spawn('sh', ['-c', 'sleep 2; exec "$0" "$@"', String(execPath), ...extra], {
          detached: true,
          stdio: 'ignore',
        })
      }
    } catch (error) {
      settle(false, error)
      return
    }
    child.once('spawn', () => settle(true))
    child.once('error', (error) => settle(false, error))
    try {
      child.unref()
    } catch {
      /* unref 失败不影响启动 */
    }
    setTimeout(() => settle(true), 1500)
  })
}

/** 拉起成功后自己退出；失败则原样返回，由调用方提示「重启失败」。 */
export function scheduleRestart(execPath) {
  return relaunch(execPath).then((result) => {
    if (result.ok) setTimeout(() => process.exit(0), 400)
    return result
  })
}

export function normalizeSettings(config, base = DEFAULT_SETTINGS) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const settings = {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : base.enabled,
    autoApply: typeof source.autoApply === 'boolean' ? source.autoApply : base.autoApply,
    intervalMinutes: clampNumber(source.intervalMinutes, base.intervalMinutes, 1, 24 * 60),
    startupDelaySeconds: clampNumber(source.startupDelaySeconds, base.startupDelaySeconds, 0, 24 * 60 * 60),
    maxPerRun: clampNumber(source.maxPerRun, base.maxPerRun, 1, 100),
    delayMs: clampNumber(source.delayMs, base.delayMs, 0, 60_000),
    include: normalizeList(source.include, base.include),
    exclude: normalizeList(source.exclude, base.exclude),
    allowIncompatible:
      typeof source.allowIncompatible === 'boolean' ? source.allowIncompatible : base.allowIncompatible,
    restartAfterUpdate:
      typeof source.restartAfterUpdate === 'boolean' ? source.restartAfterUpdate : Boolean(base.restartAfterUpdate),
    stateDir: typeof source.stateDir === 'string' && source.stateDir.trim() !== '' ? source.stateDir.trim() : '',
    logMaxBytes: clampNumber(source.logMaxBytes, base.logMaxBytes, 4096, 64 * 1024 * 1024),
  }
  if (settings.stateDir === '') settings.stateDir = join(homedir(), '.dsh', 'auto-update')
  return settings
}

/* ------------------------------------------------------------------ *
 * 版本挑选
 * ------------------------------------------------------------------ */

/**
 * 从 listVersions() 的 versions 里挑出要装的版本：最新的、未被废弃的、（默认）与当前 DSH 兼容的那个。
 * @returns `{ version, note }` 或 `{ version: null, reason }`
 */
function pickVersion(versions, settings) {
  if (!Array.isArray(versions) || versions.length === 0) return { version: null, reason: 'no-newer-version' }
  const skipped = []
  for (const entry of versions) {
    const version = typeof entry?.version === 'string' ? entry.version : undefined
    if (version === undefined) continue
    if (entry.incompatible !== undefined && !settings.allowIncompatible) {
      skipped.push(`${version} 与当前 DSH 版本不兼容`)
      continue
    }
    if (entry.deprecated !== undefined && entry.deprecated !== false) {
      skipped.push(`${version} 已被标记废弃`)
      continue
    }
    return {
      version,
      note: skipped.length > 0 ? `跳过：${skipped.join('；')}` : '',
    }
  }
  return { version: null, reason: skipped.length > 0 ? skipped.join('；') : 'no-usable-version' }
}

/* ------------------------------------------------------------------ *
 * 插件本体
 * ------------------------------------------------------------------ */

export const name = 'auto-update'
export const inject = ['pluginManager', 'webServer']

/**
 * @param ctx Cordis 上下文。
 * @param config cordis.patch.yml 里该行声明的 config。
 */
export function apply(ctx, config) {
  const pluginManager = ctx.get('pluginManager')
  if (pluginManager === undefined) {
    ctx.logger?.warn?.('dsh-auto-update: 没有 pluginManager 服务，自动更新未启动')
    return
  }

  const state = {
    settings: normalizeSettings(config),
    running: false,
    loaded: false,
    lastRun: null,
    history: [],
    nextRunAt: null,
    lastLoadError: null,
    /** 上次检查时间 + 当轮算出的可更新清单（面板用）。 */
    lastCheck: null,
    /** 因「插件正在运行，改不了」而记下、等下一轮补装的包。 */
    pending: [],
  }

  let timer = undefined
  let disposed = false

  /* ---------------- 持久化 ---------------- */

  const statePath = () => join(state.settings.stateDir, 'state.json')
  const logPath = () => join(state.settings.stateDir, 'auto-update.log')

  async function persist() {
    if (!state.loaded) return
    try {
      await mkdir(state.settings.stateDir, { recursive: true })
      const payload = JSON.stringify(
        {
          settings: state.settings,
          lastRun: state.lastRun,
          history: state.history,
          savedAt: iso(),
        },
        null,
        2,
      )
      const temporary = `${statePath()}.tmp`
      await writeFile(temporary, payload, 'utf8')
      await rename(temporary, statePath())
    } catch (error) {
      ctx.logger?.warn?.('dsh-auto-update: 状态写入失败', error)
    }
  }

  async function load() {
    try {
      const raw = await readFile(statePath(), 'utf8')
      const parsed = JSON.parse(raw)
      state.settings = normalizeSettings(parsed?.settings, state.settings)
      if (parsed?.lastRun !== undefined && parsed.lastRun !== null) state.lastRun = parsed.lastRun
      if (Array.isArray(parsed?.history)) state.history = parsed.history.slice(0, HISTORY_LIMIT)
    } catch (error) {
      if (error?.code !== 'ENOENT') state.lastLoadError = messageOf(error)
    } finally {
      state.loaded = true
    }
  }

  async function log(lines) {
    const text = `${lines.join('\n')}\n`
    try {
      await mkdir(state.settings.stateDir, { recursive: true })
      let size = 0
      try {
        const { stat } = await import('node:fs/promises')
        size = (await stat(logPath())).size
      } catch {
        size = 0
      }
      if (size > state.settings.logMaxBytes) await writeFile(logPath(), text, 'utf8')
      else await appendFile(logPath(), text, 'utf8')
    } catch (error) {
      ctx.logger?.warn?.('dsh-auto-update: 日志写入失败', error)
    }
  }

  /* ---------------- 一次运行 ---------------- */

  /**
   * 检查并（按设置）安装更新。
   * @param options.trigger 触发来源，写进记录。
   * @param options.apply 覆盖这次的 autoApply（手动运行时可以只检查）。
   * @param options.only 只处理这些包名。
   */
  async function runOnce(options = {}) {
    if (state.running) return { status: 'busy', lastRun: state.lastRun }
    state.running = true
    const startedAt = Date.now()
    const record = {
      trigger: options.trigger ?? 'manual',
      startedAt: iso(startedAt),
      finishedAt: null,
      durationMs: null,
      autoApply: options.apply ?? state.settings.autoApply,
      checked: 0,
      installed: [],   // 更新成功
      available: [],   // 有新版但没装（只检查模式 / 超出 maxPerRun）
      failed: [],      // 更新报错
      skipped: [],     // 没有可用更新或明确跳过
      repaired: [],    // 事后补回被摘掉的 bundle
      restartRequired: false,
      status: 'ok',
    }

    const applyMode = record.autoApply === true && state.settings.enabled !== false
    const impacted = []

    try {
      const bundles = await pluginManager.listBundles()
      let candidates = (Array.isArray(bundles) ? bundles : []).filter(
        (bundle) => bundle?.update === 'registry' || bundle?.update === 'git',
      )
      if (Array.isArray(options.only) && options.only.length > 0) {
        const only = new Set(options.only)
        candidates = candidates.filter((bundle) => only.has(bundle.name))
      }
      if (state.settings.include.length > 0) {
        const include = new Set(state.settings.include)
        candidates = candidates.filter((bundle) => include.has(bundle.name))
      }
      const exclude = new Set(state.settings.exclude)
      candidates = candidates.filter((bundle) => !exclude.has(bundle.name))
      record.checked = candidates.length
      progress = { at: iso(), phase: 'checking', index: 0, total: 0, current: '' }

      /* 第一步：只读地算出每个包的可用目标版本 */
      const plan = []
      for (const bundle of candidates) {
        const name = bundle.name
        if (name === SELF_NAME) {
          let self = null
          try {
            self = await checkSelfUpdate()
          } catch {
            self = null
          }
          record.skipped.push({
            name,
            reason: 'self',
            detail:
              self !== null && self.available === true
                ? `不自动更新自身；仓库里已有 ${self.latest}（当前 ${self.current}），可在面板顶部手动更新`
                : '不自动更新自身：更新它会在运行途中替换自己的代码',
          })
          continue
        }
        if (bundle.update === 'git') {
          record.skipped.push({
            name,
            reason: 'git-install',
            detail: `由 Git 安装（${bundle.version ?? '未知版本'}），需要显式给出目标 commit，留给手动更新`,
          })
          continue
        }
        let listed
        try {
          listed = await pluginManager.listVersions(name)
        } catch (error) {
          record.skipped.push({ name, reason: 'list-failed', detail: messageOf(error) })
          continue
        }
        if (listed?.status !== 'listed') {
          record.skipped.push({
            name,
            reason: listed?.problem ?? 'list-refused',
            detail: listed?.reason ?? '无法读取市场版本列表',
          })
          continue
        }
        const picked = pickVersion(listed.versions, state.settings)
        if (picked.version === null) {
          record.skipped.push({ name, reason: picked.reason ?? 'up-to-date', detail: '' })
          continue
        }
        plan.push({
          name,
          from: bundle.version ?? listed.installed ?? null,
          to: picked.version,
          note: picked.note ?? '',
        })
      }

      /* 把这一轮查到的「可更新清单」落进状态，面板关闭后重开也能立刻显示 */
      state.lastCheck = {
        at: iso(),
        checked: record.checked,
        versions: Object.fromEntries(
          plan.map((item) => [item.name, { from: item.from, to: item.to }]),
        ),
      }
      progress = {
        at: iso(),
        phase: applyMode ? 'installing' : 'checked',
        index: 0,
        total: plan.length,
        current: '',
      }

      /* 更新失败时的重试：Windows 上 pnpm 重写 profile/package.json 偶发 EPERM/EBUSY
       * （被杀软、索引器或宿主自己的配置写入短暂占用），属瞬时冲突，退避几秒重跑通常就过。
       * 只对这类瞬时错误重试；真实的解析/校验失败不重试，避免把错误放大成多轮等待。 */
      const TRANSIENT_INSTALL_ERROR = /EPERM|EBUSY|EACCES|operation not permitted|resource busy|rename .*package\.json/i
      /* 更新前先给旧版本留一份备份：备份失败就整轮跳过，宁可不升级也不留退路。 */
      const installWithRetry = async (name, target) => {
        let backupId = null
        try {
          const before = await readPkgVersion(name)
          const backup = await backupPackage(name, before)
          backupId = backup?.id ?? null
        } catch (error) {
          throw new Error(`备份 ${name} 失败，已跳过本次更新：${messageOf(error)}`)
        }
        let answer
        for (let attempt = 0; attempt <= 2; attempt += 1) {
          if (attempt > 0) await sleep(3000 * attempt)
          try {
            answer = await pluginManager.updateBundle(name, target, {})
          } catch (error) {
            const message = String((error && error.message) || error)
            if (attempt < 2 && TRANSIENT_INSTALL_ERROR.test(message)) continue
            throw error
          }
          const failed = answer?.result?.application === 'failed'
          const detail = `${answer?.result?.error?.message ?? ''} ${answer?.result?.error?.diagnostic ?? ''}`
          if (failed && attempt < 2 && TRANSIENT_INSTALL_ERROR.test(detail)) continue
          return { answer, backupId }
        }
        return { answer, backupId }
      }

      const pushPending = (item, reason) => {
        if (!Array.isArray(state.pending)) state.pending = []
        state.pending = state.pending.filter((item2) => item2?.name !== item.name)
        state.pending.push({ name: item.name, from: item.from, to: item.to, at: iso(), reason })
      }

      /* 预装兜底：更新已加载的插件时，热替换一定卡在 removeBundle 的 bundle-in-use。
       * 但「新版本落到磁盘」不需要停掉插件——直接走 profile 里的同一条 pnpm 通道把包换成目标版本，
       * Loader 不重载，代码在下次启动时自然读新的。plugin-manager 的 runPnpm 是私有方法，
       * 运行时只是普通属性，拿得到就用；拿不到就退回排队。 */
      const stageOnDisk = async (name, target) => {
        const runPnpm = pluginManager && pluginManager.runPnpm
        if (typeof runPnpm !== 'function') return { ok: false, reason: '当前 DSH 没有暴露 runPnpm，无法预装到磁盘' }
        let result
        try {
          result = await runPnpm.call(pluginManager, ['add', `${name}@${target}`, '--save-exact'])
        } catch (error) {
          return { ok: false, reason: `pnpm 抛错：${messageOf(error)}` }
        }
        if (result && result.kind !== undefined) {
          return { ok: false, reason: `插件管理器拒绝（${result.kind}）：运行中不允许改动磁盘上的 bundle` }
        }
        const exitCode = typeof result?.exitCode === 'number' ? result.exitCode : null
        if (exitCode !== 0) {
          const tail = String(result?.output || result?.stderr || '').trim().split('\n').slice(-2).join(' ').slice(0, 160)
          return { ok: false, reason: `pnpm 退出码 ${exitCode === null ? '未知' : exitCode}${tail ? `：${tail}` : ''}` }
        }
        return { ok: true }
      }

      /* 第二步：按设置安装 */
      /* 真正动手前先把 profile/package.json 整份快照下来，装完再核对（见第四步）。 */
      let manifestSnapshot = null
      if (applyMode && plan.length > 0) {
        try {
          manifestSnapshot = await snapshotProfileManifest()
          record.manifestBackup = manifestSnapshot.id
        } catch (error) {
          record.manifestSnapshotError = messageOf(error)
        }
      }

      let appliedCounter = 0
      for (const item of plan) {
        const entry = { name: item.name, from: item.from, to: item.to }
        if (item.note !== '') entry.note = item.note
        if (!applyMode) {
          record.available.push(entry)
          continue
        }
        if (appliedCounter >= state.settings.maxPerRun) {
          record.available.push({ ...entry, note: '本次配额已满，留到下一轮' })
          continue
        }
        appliedCounter += 1
        if (progress) progress = { ...progress, index: appliedCounter, current: item.name }
        try {
          const installed = await installWithRetry(item.name, item.to)
          const answer = installed?.answer
          if (installed?.backupId) entry.backup = installed.backupId
          /* 真实返回：{ from, to, step, result: { changed, application, stage, target, error?, packageResult? }, restore? } */
          const outcome = answer?.result
          const application = outcome?.application
          if (application === 'failed') {
            const error = outcome?.error
            const detail = error?.message ?? error?.diagnostic ?? ''
            const conflict = /bundle-in-use|in use|占用/i.test(detail)
            if (conflict) {
              /* 运行中被占用的包改不了热代码，改为把新版本直接铺到磁盘：重启即生效。 */
              let staged = { ok: false, reason: '未知原因' }
              try {
                staged = await stageOnDisk(item.name, item.to)
              } catch (stageError) {
                staged = { ok: false, reason: messageOf(stageError) }
              }
              if (staged.ok) {
                record.installed.push({
                  ...entry,
                  step: 'prestaged',
                  application: 'restart-required',
                  changed: true,
                  staged: true,
                })
                record.restartRequired = true
                impacted.push(item.name)
                pushPending(item, 'prestaged')
                continue
              }
              record.failed.push({
                ...entry,
                step: answer?.step ?? outcome?.stage ?? 'unknown',
                error: error?.code ?? 'unknown',
                detail: staged.reason
                  ? `运行中占用，预装到磁盘也失败：${staged.reason}`
                  : (detail || '运行中占用，且预装到磁盘失败'),
              })
              pushPending(item, 'bundle-in-use')
              continue
            }
            record.failed.push({
              ...entry,
              step: answer?.step ?? outcome?.stage ?? 'unknown',
              error: error?.code ?? 'unknown',
              detail,
            })
            continue
          }
          if (application === 'cancelled') {
            record.failed.push({ ...entry, step: answer?.step ?? 'unknown', error: 'cancelled' })
            continue
          }
          if (answer?.restore !== undefined && answer.restore.application !== 'applied') {
            record.failed.push({
              ...entry,
              step: answer?.step ?? 'unknown',
              error: 'restore-failed',
              detail: '更新失败且旧版本回装也未成功，需要手动重装该插件',
            })
            continue
          }
          record.installed.push({
            ...entry,
            step: answer?.step ?? outcome?.stage ?? 'unknown',
            application: application ?? 'unknown',
            changed: outcome?.changed === true,
          })
          if (application === 'restart-required') record.restartRequired = true
          impacted.push(item.name)
          if (Array.isArray(state.pending) && state.pending.length > 0) {
            state.pending = state.pending.filter((item2) => item2?.name !== item.name)
          }
        } catch (error) {
          record.failed.push({ ...entry, error: 'threw', detail: messageOf(error) })
        }
        if (state.settings.delayMs > 0 && appliedCounter < state.settings.maxPerRun) {
          await sleep(state.settings.delayMs)
        }
      }

      /* 第三步：复查 —— 更新失败的包可能被摘掉 bundles 行，这里补回来 */
      if (impacted.length > 0) {
        let after = []
        try {
          after = await pluginManager.listBundles()
        } catch (error) {
          record.repaired.push({ name: '*', action: 'recheck-failed', detail: messageOf(error) })
        }
        if (Array.isArray(after) && after.length > 0) {
          for (const bundleName of impacted) {
            const found = after.find((bundle) => bundle?.name === bundleName)
            const needRepair = found === undefined || found.enabled === false
            if (!needRepair) continue
            try {
              await pluginManager.setBundleEnabled(bundleName, true)
              record.repaired.push({
                name: bundleName,
                action: found === undefined ? 'restored' : 're-enabled',
              })
            } catch (error) {
              record.repaired.push({
                name: bundleName,
                action: 'repair-failed',
                detail: messageOf(error),
              })
            }
          }
        }
      }
      /* 第四步：回归守护 —— bundles 行数变少说明插件被摘了，直接把 manifest 还原 */
      if (manifestSnapshot) {
        const guard = await guardProfileManifest(manifestSnapshot)
        if (guard) record.repaired.push({ name: '*', action: guard.action, detail: guard.detail })
      }
    } catch (error) {
      record.status = 'failed'
      record.error = messageOf(error)
    } finally {
      record.finishedAt = iso()
      record.durationMs = Date.now() - startedAt
      state.running = false
      if (progress) progress = { ...progress, phase: 'done', at: iso() }
      state.lastRun = record
      state.history = [record, ...state.history].slice(0, HISTORY_LIMIT)
      await persist()
    }

    const summary = [
      `[${record.finishedAt}] trigger=${record.trigger} status=${record.status} checked=${record.checked}` +
        ` installed=${record.installed.length} available=${record.available.length}` +
        ` failed=${record.failed.length} skipped=${record.skipped.length}` +
        ` repaired=${record.repaired.length}${record.restartRequired ? ' restart=required' : ''}`,
      ...record.installed.map((item) => `  + ${item.name} ${item.from} -> ${item.to}`),
      ...record.available.map((item) => `  ~ ${item.name} ${item.from} -> ${item.to}（未安装）`),
      ...record.failed.map((item) => `  ! ${item.name} -> ${item.to} ${item.error} ${item.detail ?? ''}`),
      ...record.repaired.map((item) => `  * ${item.name} ${item.action} ${item.detail ?? ''}`),
      ...(record.error === undefined ? [] : [`  error: ${record.error}`]),
    ]
    await log(summary)
    ctx.logger?.[record.status === 'failed' ? 'warn' : 'info']?.(summary[0])

    /* 装完需要重启才生效时：开了「更新完自动重启」就自己重启一次，否则只在界面提示。 */
    if (record.installed.length > 0 && record.restartRequired && state.settings?.restartAfterUpdate === true) {
      await log(['[restart] 更新已铺到磁盘，按设置自动重启 DSH'])
      ctx.logger?.info?.('dsh-auto-update: 更新完成，按设置自动重启 DSH')
      setTimeout(() => {
        try {
          void Promise.resolve(scheduleRestart(process.execPath)).then((result) => {
            if (result && result.ok === false) {
              ctx.logger?.warn?.(`dsh-auto-update: 自动重启失败 ${String((result.error && result.error.message) || result.error || 'spawn-failed')}`)
            }
          })
        } catch (error) {
          ctx.logger?.warn?.(`dsh-auto-update: 自动重启失败 ${error?.message ?? error}`)
        }
      }, 3000)
    }

    return record
  }

  /* ---------------- 定时器 ---------------- */

  function clearTimer() {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    state.nextRunAt = null
  }

  /* 插件的激活本身发生在一次 HMR reconcile 事务里（`hmr.runExclusive` → `executing.run(true, …)`）。
   * 在激活期间排定的定时器会继承那个 AsyncLocalStorage 的 store=true，于是半小时后真正开跑时，
   * 任何一次 `updateBundle` 都会被 `runExclusive` 误判成「事务嵌套」直接拒绝
   * （`dsh-hmr/src/index.ts:269`）。上游自己在 watchConfig 里也是用 `executing.exit()` 跳出上下文的，
   * 这里照做：定时器触发时先离开事务上下文，再调 runOnce。 */
  function outsideTransaction(run) {
    let executing
    try {
      executing = ctx.get('hmr')?.executing
    } catch {}
    if (executing && typeof executing.exit === 'function') {
      try {
        return executing.exit(run)
      } catch {}
    }
    return run()
  }

  function scheduleNext(delayMs) {
    if (disposed || !state.settings.enabled) return
    clearTimer()
    const wait = Math.max(0, delayMs)
    state.nextRunAt = iso(Date.now() + wait)
    timer = setTimeout(() => {
      timer = undefined
      /* 真正安装必须由 autoApply 决定（默认 false）。这里不做「首次运行特判」：
         state.lastRun 是持久化的，重启后依然存在，用它会让行为不可预测。 */
      outsideTransaction(() => {
        void runOnce({ trigger: 'schedule' }).finally(() => {
          outsideTransaction(() => scheduleNext(state.settings.intervalMinutes * 60_000))
        })
      })
    }, wait)
    if (typeof timer?.unref === 'function') timer.unref()
  }

  function reschedule() {
    scheduleNext(state.settings.intervalMinutes * 60_000)
  }

  /* ---------------- 工具 ---------------- */

  // 工具输出统一走「JSON 对象 → 一段格式化文本」的渲染；schema 用最小合法形式
  // （dsh-tools 的 JSON Schema 子集不支持 type:"json"，必须用 object/array/... 之一）。
  const jsonTextOutput = () => ({
    schema: { type: 'object' },
    render: (_args, result) => [{ type: 'text', text: JSON.stringify(result, null, 2) }],
  })

  const statusTool = {
    name: 'auto_update_status',
    description:
      '查看 DSH 插件自动更新器的状态：当前设置、下一次检查时间、最近一次运行结果（成功更新/可更新/失败/被修复的 bundle）以及最近几次历史。不会触发任何安装。',
    parameters: {
      type: 'object',
      properties: {
        history: {
          type: 'number',
          description: '额外返回最近 N 次运行记录，默认 3，最多 20。',
        },
      },
      additionalProperties: false,
    },
    output: jsonTextOutput(),
    execute: async (args) => {
      const count = clampNumber(args?.history, 3, 0, HISTORY_LIMIT)
      return {
        settings: state.settings,
        running: state.running,
        nextRunAt: state.nextRunAt,
        stateFile: statePath(),
        logFile: logPath(),
        loadError: state.lastLoadError,
        lastRun: state.lastRun,
        history: state.history.slice(0, count),
      }
    },
    isConcurrencySafe: () => true,
  }

  const runTool = {
    name: 'auto_update_run',
    description:
      '立即执行一次 DSH 插件更新检查与安装（默认按当前 autoApply 设置真实安装；传 apply:false 只检查并列出可更新版本）。会调用与插件市场相同的 pnpm 更新通道，可能需要数分钟。',
    parameters: {
      type: 'object',
      properties: {
        apply: {
          type: 'boolean',
          description: 'true 安装更新，false 只检查；省略则按保存的 autoApply 设置。',
        },
        only: {
          type: 'array',
          items: { type: 'string' },
          description: '只处理这些包名，例如 ["billion-context"]；省略则处理全部已安装第三方 bundle。',
        },
      },
      additionalProperties: false,
    },
    output: jsonTextOutput(),
    execute: async (args) => runOnce({ trigger: 'tool', apply: args?.apply, only: args?.only }),
    timeoutMs: 15 * 60 * 1000,
  }

  const configTool = {
    name: 'auto_update_config',
    description:
      '读取或修改 DSH 插件自动更新器的设置（enabled / autoApply / intervalMinutes / maxPerRun / delayMs / include / exclude / allowIncompatible）。修改会立即生效并持久化，返回修改后的完整设置。',
    parameters: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: '总开关' },
        autoApply: { type: 'boolean', description: '发现新版本时是否直接安装' },
        intervalMinutes: { type: 'number', description: '检查周期（分钟，1-1440）' },
        maxPerRun: { type: 'number', description: '单次最多安装几个（1-100）' },
        delayMs: { type: 'number', description: '两次安装之间的间隔毫秒（0-60000）' },
        include: { type: 'array', items: { type: 'string' }, description: '只更新这些包' },
        exclude: { type: 'array', items: { type: 'string' }, description: '永不自动更新这些包' },
        allowIncompatible: { type: 'boolean', description: '是否允许安装与当前 DSH 版本不兼容的版本' },
      },
      additionalProperties: false,
    },
    output: jsonTextOutput(),
    execute: async (args) => {
      const before = { ...state.settings }
      const patch = args !== null && typeof args === 'object' ? args : {}
      if (Object.keys(patch).length > 0) {
        state.settings = normalizeSettings(patch, state.settings)
        await persist()
        if (before.enabled !== state.settings.enabled || before.intervalMinutes !== state.settings.intervalMinutes) {
          if (state.settings.enabled) reschedule()
          else clearTimer()
        }
      }
      return {
        settings: state.settings,
        changed: ['enabled', 'autoApply', 'intervalMinutes', 'maxPerRun', 'delayMs', 'include', 'exclude', 'allowIncompatible']
          .filter((key) => JSON.stringify(before[key]) !== JSON.stringify(state.settings[key])),
        nextRunAt: state.nextRunAt,
      }
    },
  }

  // 工具注册必须等 tools 服务就绪（Cordis 的 ctx.inject），否则 register 会静默失败。
  ctx.inject(['tools'], (toolsCtx) => {
    const definitions = [statusTool, runTool, configTool]
    const disposers = []
    for (const definition of definitions) {
      try {
        const dispose = toolsCtx.tools.register(definition)
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-auto-update: 注册工具 ${definition.name} 失败`, error)
      }
    }
    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose()
        } catch {}
      }
    }
  })

  /* ---------------- 侧栏面板 API ---------------- */

  const API_BASE = '/auto-update'
  /** 面板轮询用的进度快照（不落盘，进程内）。 */
  let progress = null

  const readJson = (req) =>
    new Promise((done) => {
      let text = ''
      req.on('data', (chunk) => {
        text += chunk
        if (text.length > 1024 * 1024) req.destroy()
      })
      req.on('end', () => {
        try {
          done(text ? JSON.parse(text) : {})
        } catch {
          done({})
        }
      })
      req.on('error', () => done({}))
    })

  const snapshot = () => ({
    settings: state.settings,
    running: state.running,
    nextRunAt: state.nextRunAt,
    lastRun: state.lastRun,
    lastCheck: state.lastCheck ?? null,
    pending: Array.isArray(state.pending) ? state.pending : [],
    selfUpdate: state.selfUpdate ?? null,
    history: Array.isArray(state.history) ? state.history.slice(0, 6) : [],
    progress,
  })

  /* ---------------- 版本切换 / 备份 / 卸载 / 体检 ----------------
   * 参考 dsh-aupdate 的做法：装前整份备份旧版本、可任意版本切换、可直接卸载、
   * 动手前把风险点体检一遍。这里全部复用宿主 pluginManager，不自己抢 pnpm 锁。 */

  const PROFILE_DIR = (() => {
    const arg = typeof process.argv[3] === 'string' ? process.argv[3] : ''
    return arg && /profiles/i.test(arg) ? arg : process.cwd()
  })()
  const MODULES_DIR = join(PROFILE_DIR, 'node_modules')
  const PKG_ROOT = join(MODULES_DIR, '@deepseek-ai')
  const backupRoot = () => join(state.settings.stateDir, 'backups')
  const packageDir = (name) => join(MODULES_DIR, String(name))

  const statOrNull = async (dir) => {
    try {
      return await stat(dir)
    } catch {
      return null
    }
  }

  const readPkgVersion = async (name) => {
    try {
      const text = await readFile(join(packageDir(name), 'package.json'), 'utf8')
      const parsed = JSON.parse(text)
      return typeof parsed?.version === 'string' ? parsed.version : null
    } catch {
      return null
    }
  }

  /** 把某个包当前目录整份复制到备份区，返回备份条目；目录不存在就返回 null。 */
  const backupPackage = async (name, version) => {
    const source = packageDir(name)
    if ((await statOrNull(source)) === null) return null
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const safe = String(name).replace(/^@/, '').replace(/[\\/]/g, '__')
    const id = `${safe}@${version ?? 'unknown'}-${stamp}`
    const target = join(backupRoot(), id)
    await mkdir(target, { recursive: true })
    await cp(source, target, { recursive: true, force: true, dereference: true })
    await writeFile(join(target, '.backup.json'), JSON.stringify({ name, version: version ?? null, at: iso() }), 'utf8')
    return { id, name, version: version ?? null, at: iso() }
  }

  /* ---------------- profile package.json 快照与回归守护 ---------------- */
  const profileManifestPath = () => join(PROFILE_DIR, 'package.json')
  const bundlesOf = (manifest) => {
    const list = manifest?.dsh?.profile?.bundles
    return Array.isArray(list) ? list.filter((item) => typeof item === 'string') : []
  }
  const snapshotProfileManifest = async () => {
    const text = await readFile(profileManifestPath(), 'utf8')
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const id = `profile-${stamp}`
    const dir = join(backupRoot(), id)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'package.json'), text, 'utf8')
    const bundles = bundlesOf(JSON.parse(text))
    await writeFile(
      join(dir, 'backup.json'),
      JSON.stringify({ kind: 'profile-manifest', at: iso(), bundles: bundles.length, list: bundles }, null, 2),
      'utf8',
    )
    return { id, dir, text, bundles: bundles.length }
  }
  /** 更新完核对 bundles 行数：变少就把 manifest 原样写回去（插件被摘掉是最常见的崩法）。 */
  const guardProfileManifest = async (snap) => {
    if (!snap) return null
    let now = -1
    try {
      now = bundlesOf(JSON.parse(await readFile(profileManifestPath(), 'utf8'))).length
    } catch (error) {
      return { action: 'manifest-unreadable', detail: messageOf(error) }
    }
    if (now >= snap.bundles) return null
    try {
      await writeFile(profileManifestPath(), snap.text, 'utf8')
      return { action: 'manifest-restored', detail: `bundles ${snap.bundles} -> ${now}，已回滚到快照 ${snap.id}` }
    } catch (error) {
      return { action: 'manifest-restore-failed', detail: `${snap.id}: ${messageOf(error)}` }
    }
  }

  const listBackups = async () => {
    let entries = []
    try {
      entries = await readdir(backupRoot(), { withFileTypes: true })
    } catch {
      return []
    }
    const out = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      try {
        const meta = JSON.parse(await readFile(join(backupRoot(), entry.name, '.backup.json'), 'utf8'))
        out.push({ id: entry.name, name: String(meta.name ?? ''), version: meta.version ?? null, at: meta.at ?? null })
      } catch {
        /* 没有 .backup.json 的目录不当备份 */
      }
    }
    out.sort((a, b) => String(b.at ?? '').localeCompare(String(a.at ?? '')))
    return out.slice(0, 40)
  }

  /** 装到指定版本：先备份旧目录，再走 updateBundle，失败了退回「铺到磁盘」。 */
  const installExact = async (name, version) => {
    const target = String(version ?? '')
    if (!name || !target) throw new Error('缺少包名或版本')
    const before = await readPkgVersion(name)
    if (before === target) return { name, from: before, to: before, target, applied: true, staged: false, note: '已经是该版本' }
    const backup = await backupPackage(name, before)
    let answer = null
    try {
      answer = await pluginManager.updateBundle(name, target, {})
    } catch (error) {
      answer = { result: { application: 'failed', error: { message: messageOf(error) } } }
    }
    const failed = answer?.result?.application === 'failed'
    let staged = false
    if (failed) {
      /* 正在运行的插件改不了热代码，但可以把目标版本直接铺到磁盘：重启即生效。 */
      const runPnpm = pluginManager && pluginManager.runPnpm
      if (typeof runPnpm === 'function') {
        try {
          const result = await runPnpm.call(pluginManager, ['add', `${name}@${target}`, '--save-exact'])
          staged = result?.exitCode === 0
        } catch {
          staged = false
        }
      }
    } else {
      try {
        await pluginManager.setBundleEnabled(name, true)
      } catch {}
    }
    const after = await readPkgVersion(name)
    return {
      name,
      from: before,
      to: after,
      target,
      applied: !failed,
      staged,
      backup: backup?.id ?? null,
      note: failed ? String(answer?.result?.error?.message ?? '安装失败') : staged ? '已铺到磁盘，重启后生效' : '',
      restartRequired: !failed && Boolean(answer?.result?.stage) && answer?.result?.stage !== 'applied',
    }
  }

  const restoreBackup = async (id) => {
    const source = join(backupRoot(), String(id))
    const meta = JSON.parse(await readFile(join(source, '.backup.json'), 'utf8'))
    const name = String(meta.name ?? '')
    if (!name) throw new Error('这条备份没有包名，无法恢复')
    const safety = await backupPackage(name, await readPkgVersion(name))
    await rm(packageDir(name), { recursive: true, force: true })
    await mkdir(packageDir(name), { recursive: true })
    await cp(source, packageDir(name), { recursive: true, force: true, dereference: true })
    try {
      await pluginManager.setBundleEnabled(name, true)
    } catch {}
    return { ok: true, name, version: meta.version ?? null, safety: safety?.id ?? null }
  }

  const uninstallPackage = async (name) => {
    const target = String(name ?? '')
    if (!target) throw new Error('缺少包名')
    if (target === SELF_NAME) return { ok: false, message: '不能卸载正在跑的自己' }
    const backup = await backupPackage(target, await readPkgVersion(target))
    try {
      await pluginManager.setBundleEnabled(target, false)
    } catch {}
    let removed = false
    let message = ''
    const runPnpm = pluginManager && pluginManager.runPnpm
    if (typeof runPnpm === 'function') {
      try {
        const result = await runPnpm.call(pluginManager, ['remove', target])
        removed = result?.exitCode === 0
        if (!removed) message = `pnpm remove 退出码 ${result?.exitCode ?? '未知'}`
      } catch (error) {
        message = messageOf(error)
      }
    } else {
      message = '宿主没有暴露 runPnpm，只能先停用'
    }
    if (removed) {
      try {
        await rm(packageDir(target), { recursive: true, force: true })
      } catch {}
    }
    return { ok: removed, name: target, backup: backup?.id ?? null, message }
  }

  /* ---------------- npm 版本目录（版本页要列全部可装版本） ---------------- */

  const REGISTRY = 'https://registry.npmjs.org'
  const versionCache = new Map()
  const VERSION_TTL = 5 * 60 * 1000

  /** 宿主 DSH 版本：从 app.asar 里的 package.json 取，取不到就不做兼容性判定。 */
  let dshVersionPromise = null
  const dshVersion = () => {
    if (dshVersionPromise !== null) return dshVersionPromise
    dshVersionPromise = (async () => {
      const candidates = []
      if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
        candidates.push(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
      }
      candidates.push(join(process.cwd(), 'node_modules', '@deepseek-ai', 'dsh-base', 'package.json'))
      for (const file of candidates) {
        try {
          const parsed = JSON.parse(await readFile(file, 'utf8'))
          if (typeof parsed?.version === 'string') return parsed.version
        } catch {}
      }
      return null
    })()
    return dshVersionPromise
  }

  const parseSemver = (text) => {
    const match = String(text ?? '').match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/)
    if (match === null) return null
    return {
      major: Number(match[1]),
      minor: Number(match[2]),
      patch: Number(match[3]),
      pre: match[4] ?? '',
      raw: String(text),
    }
  }

  const compareSemver = (a, b) => {
    for (const key of ['major', 'minor', 'patch']) {
      if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
    }
    if (a.pre === b.pre) return 0
    if (a.pre === '') return 1
    if (b.pre === '') return -1
    return a.pre < b.pre ? -1 : 1
  }

  /** 只支持插件声明里最常见的几种写法：>=x、>x、^x、~x、=x、x 以及它们的并集。 */
  const satisfiesRange = (version, range) => {
    const parsed = parseSemver(version)
    if (parsed === null) return true
    const parts = String(range ?? '')
      .split('||')
      .map((part) => part.trim())
      .filter(Boolean)
    if (parts.length === 0) return true
    for (const part of parts) {
      const match = part.match(/^(>=|<=|>|<|\^|~|=)?\s*v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/)
      if (match === null) return true
      const op = match[1] ?? '='
      const target = parseSemver(match[2])
      if (target === null) return true
      const delta = compareSemver(parsed, target)
      if (op === '>=' && delta < 0) continue
      if (op === '>' && delta <= 0) continue
      if (op === '<=' && delta > 0) continue
      if (op === '<' && delta >= 0) continue
      if (op === '=' && delta !== 0) continue
      if (op === '^') {
        if (delta < 0) continue
        if (parsed.major !== target.major) continue
      }
      if (op === '~') {
        if (delta < 0) continue
        if (parsed.major !== target.major || parsed.minor !== target.minor) continue
      }
      return true
    }
    return false
  }

  const fetchAllVersions = async (name) => {
    const key = String(name)
    const cached = versionCache.get(key)
    if (cached !== undefined && Date.now() - cached.at < VERSION_TTL) return cached.data
    const url = `${REGISTRY}/${key.replace('/', '%2f')}`
    const response = await fetch(url, { headers: { accept: 'application/json' } })
    if (!response.ok) throw new Error(`registry ${response.status}`)
    const body = await response.json()
    const times = body?.time ?? {}
    const latest = String(body?.['dist-tags']?.latest ?? '')
    const host = await dshVersion()
    const rows = Object.entries(body?.versions ?? {})
      .map(([version, meta]) => {
        const requirement = typeof meta?.engines?.dsh === 'string' ? meta.engines.dsh : ''
        return {
          version,
          at: typeof times[version] === 'string' ? times[version] : null,
          deprecated: typeof meta?.deprecated === 'string' && meta.deprecated !== '',
          requirement,
          compatible: requirement === '' || host === null ? true : satisfiesRange(host, requirement),
          latest: version === latest,
        }
      })
      .sort((a, b) => compareSemver(parseSemver(b.version) ?? { major: 0, minor: 0, patch: 0, pre: '' }, parseSemver(a.version) ?? { major: 0, minor: 0, patch: 0, pre: '' }))
    const data = { name: key, host, latest, versions: rows }
    versionCache.set(key, { at: Date.now(), data })
    return data
  }

  /* ---------------- 自身版本自检：先看 GitHub 主分支，再看 npm ---------------- */
  const SELF_REPO = 'Xshi-233/dsh-auto-update'
  const SELF_META_TTL = 6 * 60 * 60 * 1000

  const fetchSelfRemoteVersion = async () => {
    const fromJson = (body) => (typeof body?.version === 'string' ? body.version : '')
    const fromGithubApi = (body) => {
      const raw = typeof body?.content === 'string' ? body.content : ''
      if (raw === '') return ''
      try {
        const parsed = JSON.parse(globalThis.Buffer.from(raw, 'base64').toString('utf8'))
        return typeof parsed?.version === 'string' ? parsed.version : ''
      } catch {
        return ''
      }
    }
    const sources = [
      ['github-api', `https://api.github.com/repos/${SELF_REPO}/contents/package.json`, fromGithubApi],
      ['github-raw', `https://raw.githubusercontent.com/${SELF_REPO}/main/package.json`, fromJson],
      ['jsdelivr', `https://cdn.jsdelivr.net/gh/${SELF_REPO}@main/package.json`, fromJson],
      ['npm', `${REGISTRY}/${SELF_NAME}/latest`, fromJson],
    ]
    const problems = []
    for (const [name, url, parse] of sources) {
      try {
        const response = await fetch(url, {
          headers: { accept: 'application/json', 'user-agent': 'dsh-auto-update' },
        })
        if (!response.ok) {
          problems.push(`${name} ${response.status}`)
          continue
        }
        const version = parse(await response.json())
        if (version !== '') return { source: name, version }
        problems.push(`${name} empty`)
      } catch (error) {
        problems.push(`${name} ${messageOf(error)}`)
      }
    }
    return { source: null, version: '', error: problems.join(' | ') }
  }

  const selfInstallKind = async () => {
    try {
      const text = await readFile(join(PROFILE_DIR, 'package.json'), 'utf8')
      const manifest = JSON.parse(text)
      const spec = manifest?.dependencies?.[SELF_NAME] ?? manifest?.devDependencies?.[SELF_NAME] ?? ''
      if (typeof spec === 'string' && spec.startsWith('link:')) return { kind: 'link', spec: spec.slice(5) }
      if (typeof spec === 'string' && spec !== '') return { kind: 'registry', spec }
    } catch {
      /* 读不到 profile 就当未知 */
    }
    return { kind: 'unknown', spec: '' }
  }

  /**
   * 查自身有没有新版本。默认 6 小时缓存；force=true 强制重查。
   * 只做「提示 + 手动更新」，绝不自动替换自己（运行途中替换自己的代码会崩）。
   */
  const checkSelfUpdate = async (force = false) => {
    const current = await readPkgVersion(SELF_NAME)
    const cached = state.selfUpdate
    if (
      cached !== undefined &&
      cached !== null &&
      force !== true &&
      cached.current === current &&
      Number.isFinite(Date.parse(cached.at)) &&
      Date.now() - Date.parse(cached.at) < SELF_META_TTL
    ) {
      return cached
    }
    const remote = await fetchSelfRemoteVersion()
    const head = parseSemver(current)
    const tail = parseSemver(remote.version === '' ? current : remote.version)
    const available = remote.version !== '' && head !== null && tail !== null && compareSemver(tail, head) > 0
    const install = await selfInstallKind()
    const result = {
      at: iso(),
      current,
      latest: remote.version === '' ? null : remote.version,
      available,
      source: remote.source,
      error: remote.error ?? null,
      install: install.kind,
      location: install.spec,
      repo: SELF_REPO,
    }
    state.selfUpdate = result
    await persist()
    return result
  }

  /** 体检：多重更新器、补丁条目重复、目录缺失，三类。 */
  const healthReport = async () => {
    const issues = []
    let rows = []
    try {
      const bundles = await pluginManager.listBundles()
      rows = Array.isArray(bundles) ? bundles : []
    } catch {}

    const others = rows
      .map((row) => String(row?.name ?? ''))
      .filter((name) => name && name !== SELF_NAME && /update|aupdate/i.test(name))
    if (others.length > 0) {
      issues.push({
        id: 'multi-updater',
        level: 'warn',
        title: '同时装了别的更新器',
        detail: `${others.join('、')}：两边可能在同一轮里升级同一个包，建议只留一个。`,
      })
    }

    try {
      const text = await readFile(join(PROFILE_DIR, 'cordis.patch.yml'), 'utf8')
      const ids = [...text.matchAll(/^\s*-\s*id:\s*([\w.-]+)/gm)].map((match) => match[1])
      const counts = new Map()
      for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1)
      const duplicated = [...counts.entries()].filter(([, count]) => count > 1).map(([id]) => id)
      if (duplicated.length > 0) {
        issues.push({
          id: 'patch-conflict',
          level: 'warn',
          title: '补丁条目重复',
          detail: `${duplicated.join('、')} 在 cordis.patch.yml 里出现了不止一次。`,
        })
      }
    } catch {}

    /* 只有写进 profile/package.json 的依赖才是「这个 profile 装的」，
     * app.asar 里自带的内置包本来就没有独立目录，不能当成缺目录报警。 */
    let declared = []
    try {
      const manifest = JSON.parse(await readFile(join(PROFILE_DIR, 'package.json'), 'utf8'))
      declared = Object.keys({ ...(manifest?.dependencies ?? {}), ...(manifest?.devDependencies ?? {}) })
    } catch {}
    const installedNames = new Set(rows.map((row) => String(row?.name ?? '')).filter(Boolean))
    const missing = []
    for (const name of declared) {
      if (!installedNames.has(name)) continue
      if ((await statOrNull(packageDir(name))) === null) missing.push(name)
    }
    if (missing.length > 0) {
      issues.push({
        id: 'missing-dir',
        level: 'error',
        title: '列在 profile 里但目录不存在',
        detail: `${missing.slice(0, 6).join('、')}${missing.length > 6 ? ` 等 ${missing.length} 个` : ''}：多半是上次安装中途失败，重装一次即可。`,
      })
    }

    const backups = await listBackups()
    return {
      at: iso(),
      profileDir: PROFILE_DIR,
      issues,
      backups,
      backupsCount: backups.length,
    }
  }

  const serveApi = (webServer) => {
    /* 诊断信标：单文件超过 3MB 就滚一次，避免再出现 150MB 的日志 */
    const BEACON_LIMIT = 3 * 1024 * 1024
    let beaconBytes = null
    const appendBeacon = async (dir, line) => {
      const file = join(dir, 'beacon.log')
      if (beaconBytes === null) {
        try {
          beaconBytes = (await stat(file)).size
        } catch (_error) {
          beaconBytes = 0
        }
      }
      if (beaconBytes > BEACON_LIMIT) {
        try {
          await rename(file, join(dir, 'beacon.log.1'))
        } catch (_error) {}
        beaconBytes = 0
      }
      await appendFile(file, line + '\n', 'utf8')
      beaconBytes += Buffer.byteLength(line, 'utf8') + 1
    }

    const routes = [
      [
        `${API_BASE}/api/beacon`,
        (req, res) => {
          const url = String(req?.url ?? '')
          const query = url.includes('?') ? new URLSearchParams(url.slice(url.indexOf('?') + 1)) : new URLSearchParams()
          const stage = String(query.get('stage') ?? 'unknown').slice(0, 40)
          const detail = String(query.get('detail') ?? '').slice(0, 400)
          const line = `${new Date().toISOString()} ${stage} ${detail}`.trimEnd()
          state.beacon = [...(state.beacon ?? []), line].slice(-40)
          void appendBeacon(state.settings.stateDir, line).catch(() => {})
          sendJson(res, 200, { ok: true })
        },
      ],
      [
        `${API_BASE}/api/state`,
        (req, res) => sendJson(res, 200, snapshot()),
      ],
      [
        `${API_BASE}/api/self-update`,
        async (req, res) => {
          const method = String(req?.method ?? 'GET').toUpperCase()
          if (method !== 'POST') return sendJson(res, 200, await checkSelfUpdate(false))
          const status = await checkSelfUpdate(true)
          if (status.available !== true) return sendJson(res, 200, { ...status, action: 'up-to-date' })
          if (status.install === 'link') {
            return sendJson(res, 200, {
              ...status,
              action: 'link-install',
              hint: `当前是本地链接安装，请在仓库里更新：git -C "${status.location}" pull`,
            })
          }
          try {
            const result = await pluginManager.runPnpm(['add', `${SELF_NAME}@${status.latest}`, '--save-exact'])
            const exitCode = typeof result?.exitCode === 'number' ? result.exitCode : null
            if (exitCode !== 0) {
              return sendJson(res, 500, { ...status, action: 'failed', detail: `pnpm 退出码 ${exitCode}` })
            }
            return sendJson(res, 200, { ...status, action: 'staged', detail: '已装到磁盘，重启 DSH 后生效' })
          } catch (error) {
            return sendJson(res, 500, { ...status, action: 'failed', detail: messageOf(error) })
          }
        },
      ],
      [
        `${API_BASE}/api/bundles`,
        async (req, res) => {
          try {
            const bundles = await pluginManager.listBundles()
            const rows = (Array.isArray(bundles) ? bundles : [])
              .map((bundle) => ({
                name: String(bundle?.name ?? ''),
                version: bundle?.version ? String(bundle.version) : null,
                update: bundle?.update ? String(bundle.update) : null,
                bundledBy: bundle?.bundledBy ?? null,
              }))
              .filter((row) => row.name !== '')
              .sort((a, b) => a.name.localeCompare(b.name))
            sendJson(res, 200, { rows, total: rows.length })
          } catch (error) {
            sendJson(res, 500, { status: 'error', detail: String(error?.message ?? error) })
          }
        },
      ],
      [
        `${API_BASE}/api/config`,
        async (req, res) => {
          const body = await readJson(req)
          const patch = body !== null && typeof body === 'object' ? body : {}
          if (Object.keys(patch).length === 0) return sendJson(res, 200, snapshot())
          const before = { ...state.settings }
          state.settings = normalizeSettings(patch, state.settings)
          await persist()
          if (before.enabled !== state.settings.enabled || before.intervalMinutes !== state.settings.intervalMinutes) {
            if (state.settings.enabled) reschedule()
            else clearTimer()
          }
          sendJson(res, 200, snapshot())
        },
      ],
      [
        `${API_BASE}/api/graph`,
        (req, res) => {
          try {
            const registry = ctx.get('clientModules')
            const graph = typeof registry?.graph === 'function' ? registry.graph() : undefined
            const entries = Array.isArray(graph?.entries || graph?.modules) ? (graph.entries || graph.modules) : undefined
            const names = Array.isArray(entries)
              ? entries.map((row) => row?.id ?? row?.name ?? row?.package ?? null).filter(Boolean)
              : undefined
            const raw = graph ? JSON.stringify(graph) : 'null'
            const url = String(req?.url ?? '')
            const query = url.includes('?') ? new URLSearchParams(url.slice(url.indexOf('?') + 1)) : new URLSearchParams()
            const wanted = query.get('id')
            const entry = wanted && Array.isArray(graph?.entries) ? graph.entries.find((row) => row?.id === wanted) : undefined
            sendJson(res, 200, {
              hasRegistry: Boolean(registry),
              graphKeys: graph && typeof graph === 'object' ? Object.keys(graph) : null,
              names: names?.slice(0, 200) ?? null,
              hasAutoUpdate: names ? names.includes('dsh-auto-update') : null,
              release: registry?.release ?? null,
              graphLength: raw.length,
              entry: entry ?? null,
              graphHead: raw.slice(0, 1200),
            })
          } catch (error) {
            sendJson(res, 500, { status: 'error', detail: String(error?.message ?? error) })
          }
        },
      ],
      [
        `${API_BASE}/api/check`,
        (req, res) => {
          if (state.running) return sendJson(res, 200, { started: false, running: true, progress })
          void runOnce({ apply: false, trigger: 'panel' }).catch((error) => {
            ctx.logger?.warn?.(`dsh-auto-update: 面板检查失败 ${error?.message ?? error}`)
          })
          sendJson(res, 200, { started: true })
        },
      ],
      [
        `${API_BASE}/api/apply`,
        async (req, res) => {
          const body = await readJson(req)
          if (state.running) return sendJson(res, 200, { started: false, running: true, progress })
          const only = Array.isArray(body?.only) ? body.only.map((n) => String(n)) : null
          void runOnce({ apply: true, trigger: 'panel', only }).catch((error) => {
            ctx.logger?.warn?.(`dsh-auto-update: 面板升级失败 ${error?.message ?? error}`)
          })
          sendJson(res, 200, { started: true })
        },
      ],
      [
        `${API_BASE}/api/env`,
        (req, res) =>
          sendJson(res, 200, {
            execPath: process.execPath,
            argv: process.argv,
            pid: process.pid,
            cwd: process.cwd(),
          }),
      ],
      [
        `${API_BASE}/api/restart`,
        async (req, res) => {
          const execPath = process.execPath
          const result = await relaunch(execPath)
          if (!result.ok) {
            const detail = String((result.error && result.error.message) || result.error || 'spawn-failed')
            ctx.logger?.warn?.(`dsh-auto-update: 重启失败 ${detail}`)
            return sendJson(res, 500, { restarting: false, execPath, error: detail })
          }
          ctx.logger?.info?.(`dsh-auto-update: 重启 DSH -> ${execPath}`)
          sendJson(res, 200, { restarting: true, execPath })
          setTimeout(() => process.exit(0), 500)
        },
      ],
      [
        `${API_BASE}/api/versions`,
        async (req, res) => {
          const url = String(req?.url ?? '')
          const query = url.includes('?') ? new URLSearchParams(url.slice(url.indexOf('?') + 1)) : new URLSearchParams()
          const name = String(query.get('name') ?? '')
          if (!name) return sendJson(res, 400, { status: 'missing-name' })
          const current = await readPkgVersion(name)
          try {
            const catalog = await fetchAllVersions(name)
            return sendJson(res, 200, {
              ok: true,
              name,
              current,
              host: catalog.host,
              latest: catalog.latest,
              versions: catalog.versions.slice(0, 60).map((row) => ({ ...row, current: row.version === current })),
            })
          } catch (error) {
            return sendJson(res, 200, { ok: false, name, current, versions: [], reason: messageOf(error) })
          }
        },
      ],
      [
        `${API_BASE}/api/switch`,
        async (req, res) => {
          const body = await readJson(req)
          const name = String(body?.name ?? '')
          const version = String(body?.version ?? '')
          if (!name || !version) return sendJson(res, 400, { status: 'missing-args' })
          if (state.running) return sendJson(res, 409, { status: 'busy' })
          state.running = true
          try {
            const answer = await installExact(name, version)
            await log([`[switch] ${name} -> ${version} applied=${answer.applied} staged=${answer.staged} backup=${answer.backup ?? '-'}`])
            return sendJson(res, 200, { ok: true, ...answer })
          } finally {
            state.running = false
          }
        },
      ],
      [
        `${API_BASE}/api/backups`,
        async (req, res) => {
          const backups = await listBackups()
          return sendJson(res, 200, { ok: true, backups })
        },
      ],
      [
        `${API_BASE}/api/restore`,
        async (req, res) => {
          const body = await readJson(req)
          const id = String(body?.id ?? '')
          if (!id) return sendJson(res, 400, { status: 'missing-id' })
          try {
            const answer = await restoreBackup(id)
            await log([`[restore] ${answer.name} <- ${answer.version ?? '?'} (safety=${answer.safety ?? '-'})`])
            return sendJson(res, 200, { ok: true, ...answer })
          } catch (error) {
            return sendJson(res, 500, { ok: false, message: messageOf(error) })
          }
        },
      ],
      [
        `${API_BASE}/api/uninstall`,
        async (req, res) => {
          const body = await readJson(req)
          const name = String(body?.name ?? '')
          if (!name) return sendJson(res, 400, { status: 'missing-name' })
          const answer = await uninstallPackage(name)
          await log([`[uninstall] ${name} ok=${answer.ok} ${answer.message ?? ''}`.trim()])
          return sendJson(res, 200, answer)
        },
      ],
      [
        `${API_BASE}/api/health`,
        async (req, res) => {
          try {
            return sendJson(res, 200, await healthReport())
          } catch (error) {
            return sendJson(res, 500, { status: 'error', detail: messageOf(error) })
          }
        },
      ],
    ]
    const disposers = []
    for (const [path, handler] of routes) {
      const guarded = async (req, res) => {
        try {
          const method = String(req?.method ?? 'GET').toUpperCase()
          if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
            return sendJson(res, 405, { status: 'method' })
          }
          await handler(req, res)
        } catch (error) {
          ctx.logger?.warn?.(`dsh-auto-update: 面板接口 ${path} 异常`, error)
          sendJson(res, 500, { status: 'error', detail: String(error?.message ?? error) })
        }
      }
      try {
        const dispose = webServer.register({ kind: 'exact', path, handler: guarded })
        if (typeof dispose === 'function') disposers.push(dispose)
      } catch (error) {
        ctx.logger?.warn?.(`dsh-auto-update: 注册面板路由 ${path} 失败`, error)
      }
    }
    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {}
      }
    }
  }

  ctx.inject(['webServer'], (scoped) => {
    const disposeApi = serveApi(scoped.webServer)
    ctx.effect(() => () => disposeApi(), 'dsh-auto-update: panel api')
  })

  /* ---------------- 启动 ---------------- */

  ctx.effect(
    () => () => {
      disposed = true
      clearTimer()
    },
    'dsh-auto-update: timer',
  )

  /* 预装（prestaged）是「新版本已经铺到磁盘、只是没重启」的状态：
   * 下一次启动时插件已经是目标版本，队列里这条就该收掉，而不是再报一次失败。 */
  async function settlePending() {
    if (!Array.isArray(state.pending) || state.pending.length === 0) return
    let bundles = []
    try {
      bundles = await pluginManager.listBundles()
    } catch {
      return
    }
    const installed = new Map(
      (Array.isArray(bundles) ? bundles : []).map((bundle) => [bundle?.name, String(bundle?.version ?? '')]),
    )
    const kept = []
    const applied = []
    for (const item of state.pending) {
      const name = item?.name
      if (!name) continue
      const target = String(item.to ?? '')
      if (item.reason === 'prestaged' && (target === '' || installed.get(name) === target)) applied.push(name)
      else kept.push(item)
    }
    if (applied.length === 0) return
    state.pending = kept
    await persist()
    await log([`[boot] 预装的更新已生效: ${applied.join(', ')}`])
  }

  void load().then(async () => {
    if (disposed) return
    if (!state.settings.enabled) return
    await settlePending()
    const pendingNames = Array.isArray(state.pending)
      ? state.pending.map((item) => item?.name).filter(Boolean)
      : []
    if (pendingNames.length > 0) {
      void log([`[boot] 上次被运行中插件占用的更新将在 60 秒后重试: ${pendingNames.join(', ')}`])
      scheduleNext(60_000)
      return
    }
    scheduleNext(state.settings.startupDelaySeconds * 1000)
  })
}
