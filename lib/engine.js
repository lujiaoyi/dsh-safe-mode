import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import {
  classifyError,
  formatError,
  formatLogArgs,
  isModuleLoadError,
  matchesAny,
  truncate,
} from './classify.js'
import { StateStore, safeFileStem } from './store.js'

const FAILED_STATE = 3
// Enabling or disabling a plugin from inside a running HMR transaction is rejected
// by DSH ("HMR transactions cannot be nested"). Wait for the outer transaction to
// finish, then apply the change outside it.
const HMR_NESTED_ERROR = /HMR transactions cannot be nested/i
const HMR_RETRY_INTERVAL_MS = 200
const HMR_RETRY_WINDOW_MS = 15000

export const DEFAULT_CONFIG = {
  enabled: true,
  monitorOfficial: false,
  include: [],
  exclude: [],
  stateDir: '',
  initialScanDelayMs: 1500,
  scanIntervalMs: 15000,
  debounceMs: 300,
  verifyMs: 2500,
  sleepTickMs: 100,
  maxAttempts: 2,
  backoffMs: [1000, 3000],
  cooldownMs: 300000,
  ignoreTransientErrors: true,
  errorThreshold: 1,
  errorWindowMs: 60000,
  maxLogEntries: 50,
  maxErrorChars: 8000,
}

function toInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function toPatterns(value) {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : []
  if (!Array.isArray(value)) return []
  return value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
}

export function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const pick = (key) => (source[key] === undefined ? DEFAULT_CONFIG[key] : source[key])
  let backoff = DEFAULT_CONFIG.backoffMs
  if (Array.isArray(source.backoffMs) && source.backoffMs.length > 0) {
    backoff = source.backoffMs.map((v) => toInt(v, 0, 0, 600000))
  }
  return {
    enabled: pick('enabled') !== false,
    monitorOfficial: Boolean(pick('monitorOfficial')),
    include: toPatterns(pick('include')),
    exclude: toPatterns(pick('exclude')),
    stateDir: typeof pick('stateDir') === 'string' ? pick('stateDir').trim() : '',
    initialScanDelayMs: toInt(pick('initialScanDelayMs'), DEFAULT_CONFIG.initialScanDelayMs, 0, 600000),
    scanIntervalMs: toInt(pick('scanIntervalMs'), DEFAULT_CONFIG.scanIntervalMs, 0, 3600000),
    debounceMs: toInt(pick('debounceMs'), DEFAULT_CONFIG.debounceMs, 0, 60000),
    verifyMs: toInt(pick('verifyMs'), DEFAULT_CONFIG.verifyMs, 0, 300000),
    sleepTickMs: toInt(pick('sleepTickMs'), DEFAULT_CONFIG.sleepTickMs, 1, 5000),
    maxAttempts: toInt(pick('maxAttempts'), DEFAULT_CONFIG.maxAttempts, 1, 10),
    backoffMs: backoff,
    cooldownMs: toInt(pick('cooldownMs'), DEFAULT_CONFIG.cooldownMs, 0, 86400000),
    ignoreTransientErrors: pick('ignoreTransientErrors') !== false,
    errorThreshold: toInt(pick('errorThreshold'), DEFAULT_CONFIG.errorThreshold, 1, 100),
    errorWindowMs: toInt(pick('errorWindowMs'), DEFAULT_CONFIG.errorWindowMs, 100, 3600000),
    maxLogEntries: toInt(pick('maxLogEntries'), DEFAULT_CONFIG.maxLogEntries, 1, 500),
    maxErrorChars: toInt(pick('maxErrorChars'), DEFAULT_CONFIG.maxErrorChars, 200, 100000),
  }
}

export function resolveStateDir(ctx, rawConfig) {
  const raw = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  if (typeof raw.stateDir === 'string' && raw.stateDir.trim()) return path.resolve(raw.stateDir.trim())
  let profile
  try { profile = ctx.get?.('profileContext') } catch { profile = undefined }
  if (profile?.dir) return path.join(profile.dir, 'safe-mode')
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, 'safe-mode')
}

function toIso(ts) {
  if (!ts) return undefined
  try { return new Date(ts).toISOString() } catch { return undefined }
}

function categoryAdvice(category) {
  switch (category) {
    case 'config':
      return '插件默认配置已被重置；若仍失败，请检查用户配置项或升级插件。'
    case 'import':
      return '插件入口或依赖未能加载：检查包是否完整、依赖是否安装、Node 版本是否满足要求；必要时重新安装/升级插件。'
    case 'syntax':
      return '插件代码疑似存在语法错误或构建产物损坏：升级/重装插件，或联系插件作者修复后重试。'
    case 'conflict':
      return '可能存在插件/服务/工具重名冲突：检查是否重复安装或启用了功能重叠的插件。'
    case 'code':
      return '插件运行时代码抛出异常：通常是插件与当前 DSH 版本不兼容或自身缺陷；升级插件或反馈给作者。'
    case 'transient':
      return '看起来是网络或外部服务暂时不可用：确认网络/服务恢复后再重试。'
    default:
      return '请结合错误日志与插件文档排查；修复后可手动重试。'
  }
}

export class SafeModeEngine {
  constructor(ctx, rawConfig = {}) {
    this.ctx = ctx
    const baseLogger = ctx?.logger
    this.logger = baseLogger
    if (typeof baseLogger === 'function') {
      try { this.logger = baseLogger('dsh-safe-mode') } catch { this.logger = baseLogger }
    }
    this.loggerOwner = baseLogger
    this.config = normalizeConfig(rawConfig)
    this.config.stateDir = this.config.stateDir ? path.resolve(this.config.stateDir) : resolveStateDir(ctx, rawConfig)
    this.loader = this.getLoader()
    this.ownEntryId = ctx?.fiber?.entry?.id ?? null
    this.ownModuleName = ctx?.fiber?.entry?.options?.name ?? 'dsh-safe-mode'
    this.store = new StateStore(this.config.stateDir)
    this.state = this.store.load()
    this.started = false
    this.stopped = false
    this.bootTime = Date.now()
    this.lastScanAt = 0
    this.queue = Promise.resolve()
    this.processing = new Set()
    this.verifying = new Map()
    this.pending = new Map()
    this.requarantining = new Set()
    this.logs = new Map()
    this.errorHits = new Map()
    this.timers = new Set()
    this.intervals = new Set()
    this.disposers = []
  }

  info(message) {
    try {
      if (typeof this.logger?.info === 'function') this.logger.info(message)
    } catch { /* logging must never break the watchdog */ }
  }

  warn(message) {
    try {
      if (typeof this.logger?.warn === 'function') this.logger.warn(message)
    } catch { /* ignore */ }
  }

  getLoader() {
    try {
      return this.ctx.get?.('loader') ?? this.loader
    } catch {
      return this.loader
    }
  }

  allEntries() {
    const out = []
    const loader = this.getLoader()
    if (!loader || typeof loader.entries !== 'function') return out
    try {
      for (const entry of loader.entries()) {
        if (entry) out.push(entry)
      }
    } catch { /* ignore a loader mid-rebuild */ }
    return out
  }

  findEntry(entryId) {
    for (const entry of this.allEntries()) {
      if (entry.id === entryId) return entry
    }
    return null
  }

  entryOfFiber(fiber) {
    if (!fiber) return null
    if (fiber.entry) return fiber.entry
    const loader = this.getLoader()
    if (loader && typeof loader.locate === 'function') {
      try {
        const id = loader.locate(fiber)
        if (typeof id === 'string' && id) return this.findEntry(id)
      } catch { /* ignore */ }
    }
    return null
  }

  entryName(entry) {
    return entry?.options?.name ?? entry?.options?.id ?? entry?.id ?? 'unknown'
  }

  nameVariants(entry) {
    const names = new Set()
    const raw = [entry?.options?.name, entry?.options?.id]
    for (const name of raw) {
      if (typeof name !== 'string' || !name.trim()) continue
      names.add(name)
      const clean = name.replace(/^\.\//, '')
      if (clean !== name) names.add(clean)
      const tail = name.includes('/') ? name.slice(name.lastIndexOf('/') + 1) : ''
      if (tail.length >= 4) names.add(tail)
    }
    return [...names].filter((name) => name.length >= 3)
  }

  isMonitoredEntry(entry) {
    if (!entry) return false
    const opts = entry.options ?? {}
    const name = opts.name
    if (!name || opts.group) return false
    if (entry.id === this.ownEntryId || name === 'dsh-safe-mode' || name === this.ownModuleName) return false
    if (entry.disabled === true) return false
    if (!this.config.monitorOfficial && (name.startsWith('@deepseek-ai/') || name === '@deepseek-ai')) return false
    const ids = [name, entry.id, opts.id].filter((value) => typeof value === 'string' && value)
    if (this.config.include.length > 0 && !ids.some((value) => matchesAny(value, this.config.include))) return false
    if (this.config.exclude.length > 0 && ids.some((value) => matchesAny(value, this.config.exclude))) return false
    return true
  }

  start() {
    if (this.started || this.config.enabled === false) return
    this.started = true
    this.stopped = false
    const loader = this.getLoader()
    const envStart = loader?.envData?.startTime
    this.bootTime = typeof envStart === 'number' && envStart > 0 ? Math.min(Date.now(), envStart) : Date.now()

    let changed = false
    const reportsToRefresh = []
    for (const incident of Object.values(this.state.incidents)) {
      if (incident.status === 'repairing') {
        incident.status = 'quarantined'
        incident.note = 'DSH 在修复过程中退出；插件保持隔离，等待手动重试或冷却结束。'
        if (!incident.quarantineUntil) incident.quarantineUntil = Date.now() + this.config.cooldownMs
        changed = true
      } else if (incident.status === 'blocked' && this.findEntry(incident.entryId)?.disabled === true) {
        // A previous isolation attempt failed to update the persisted status, but
        // the plugin is now actually disabled (for example after a later retry).
        incident.status = 'quarantined'
        delete incident.note
        incident.quarantineUntil = Date.now() + this.config.cooldownMs
        reportsToRefresh.push(incident)
        changed = true
      }
    }
    this.recomputeSafeMode()
    if (changed) this.persist()
    for (const incident of reportsToRefresh) this.writeReport(incident)

    try {
      const exporterOwner = typeof this.loggerOwner?.exporter === 'function'
        ? this.loggerOwner
        : (typeof this.logger?.exporter === 'function' ? this.logger : null)
      if (exporterOwner) {
        const dispose = exporterOwner.exporter({
          levels: { default: 0 },
          export: (message) => {
            try { this.onLog(message) } catch (error) { this.warn('safe-mode log handler failed: ' + formatError(error, 1000)) }
          },
        })
        if (typeof dispose === 'function') this.disposers.push(dispose)
      } else {
        this.warn('logger exporter is unavailable; import-failure detection via logs is limited')
      }
    } catch (error) {
      this.warn('could not register logger exporter: ' + formatError(error, 1000))
    }

    const off = this.ctx.on('internal/status', (fiber, oldState) => {
      try { this.onStatus(fiber, oldState) } catch (error) {
        this.warn('safe-mode status handler failed: ' + formatError(error, 1000))
      }
    }, { global: true, prepend: true })
    if (typeof off === 'function') this.disposers.push(off)

    this.scheduleOnce(() => {
      try { this.scanNow('startup') } catch (error) {
        this.warn('safe-mode startup scan failed: ' + formatError(error, 1000))
      }
    }, this.config.initialScanDelayMs)

    if (this.config.scanIntervalMs > 0) {
      const timer = setInterval(() => {
        try { this.scanNow('periodic') } catch (error) {
          this.warn('safe-mode periodic scan failed: ' + formatError(error, 1000))
        }
      }, this.config.scanIntervalMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.intervals.add(timer)
    }
    this.info('safe mode watchdog started (state: ' + this.config.stateDir + ')')
  }

  stop() {
    if (this.stopped) return
    this.stopped = true
    for (const timer of this.timers) clearTimeout(timer)
    this.timers.clear()
    for (const timer of this.intervals) clearInterval(timer)
    this.intervals.clear()
    for (const pending of this.pending.values()) clearTimeout(pending.timer)
    this.pending.clear()
    for (const dispose of this.disposers.splice(0)) {
      try { dispose() } catch { /* ignore */ }
    }
    this.verifying.clear()
  }

  scheduleOnce(fn, delayMs) {
    if (this.stopped) return
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      if (!this.stopped) fn()
    }, Math.max(0, delayMs))
    if (typeof timer.unref === 'function') timer.unref()
    this.timers.add(timer)
  }

  sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }

  backoffFor(attemptIndex) {
    const list = this.config.backoffMs
    if (!list.length) return 0
    return list[Math.min(attemptIndex, list.length - 1)] ?? 0
  }

  _enqueue(task) {
    const run = this.queue.then(() => {
      if (this.stopped) return undefined
      return task()
    })
    this.queue = run.then(() => undefined, (error) => {
      this.warn('safe-mode background task failed: ' + formatError(error, 2000))
    })
    return run
  }

  enqueueBackground(task) {
    this._enqueue(task).catch((error) => {
      this.warn('safe-mode background task failed: ' + formatError(error, 2000))
    })
  }

  recomputeSafeMode() {
    this.state.safeMode = Object.values(this.state.incidents).some((incident) =>
      incident.status === 'repairing' || incident.status === 'quarantined' || incident.status === 'blocked')
    return this.state.safeMode
  }

  persist() {
    this.state.updatedAt = Date.now()
    try {
      this.store.save(this.state)
    } catch (error) {
      this.warn('could not persist safe-mode state: ' + formatError(error, 1000))
    }
  }

  pushLog(entryId, record) {
    const list = this.logs.get(entryId) ?? []
    const last = list[list.length - 1]
    if (last && last.text === record.text && Math.abs(record.at - last.at) < 500) return
    list.push({ at: record.at, text: truncate(record.text, Math.max(1000, Math.floor(this.config.maxErrorChars / 2))) })
    while (list.length > this.config.maxLogEntries) list.shift()
    this.logs.set(entryId, list)
  }

  buildLogExcerpt(entryId) {
    const list = this.logs.get(entryId) ?? []
    if (!list.length) {
      const incident = this.state.incidents[entryId]
      return incident?.logExcerpt ?? ''
    }
    const lines = []
    for (const record of list.slice(-this.config.maxLogEntries)) {
      lines.push('[' + (toIso(record.at) ?? String(record.at)) + '] ' + record.text)
    }
    const text = lines.join('\n---\n')
    if (text.length > this.config.maxErrorChars) return text.slice(0, this.config.maxErrorChars) + '\n… (truncated)'
    return text
  }

  recordErrorHit(entryId) {
    const now = Date.now()
    const hits = (this.errorHits.get(entryId) ?? []).filter((ts) => now - ts <= this.config.errorWindowMs)
    hits.push(now)
    this.errorHits.set(entryId, hits)
    return hits.length
  }

  onStatus(fiber, oldState) {
    if (this.stopped || !fiber) return
    let failed = false
    try { failed = fiber.state === FAILED_STATE || Boolean(fiber._error) } catch { failed = false }
    if (!failed) return
    const entry = this.entryOfFiber(fiber)
    if (!entry || !this.isMonitoredEntry(entry)) return
    const error = formatError(fiber._error ?? 'plugin fiber entered FAILED state (' + String(oldState) + ' -> ' + String(fiber.state) + ')', this.config.maxErrorChars)
    this.handleFatalMessage(entry, error, Date.now(), 'status')
  }

  onLog(message) {
    if (this.stopped || !message || message.type !== 'error') return
    const text = formatLogArgs(message.args, this.config.maxErrorChars)
    if (!text) return
    const at = Number(message.ts) || Date.now()
    let fiber
    try { fiber = message.fiber?.deref ? message.fiber.deref() : message.fiber } catch { fiber = undefined }
    let entry = null
    try { entry = this.entryOfFiber(fiber) } catch { entry = null }
    const attributed = entry && this.isMonitoredEntry(entry) ? entry : null

    if (isModuleLoadError(text)) {
      const matched = this.matchEntriesFromText(text)
      if (attributed && matched.some((item) => item.id === attributed.id)) {
        this.handleFatalMessage(attributed, text, at, 'import')
        return
      }
      if (matched.length > 0) {
        for (const item of matched) this.handleFatalMessage(item, text, at, 'import')
        return
      }
    }
    if (attributed) this.handleFatalMessage(attributed, text, at, 'log')
  }

  matchEntriesFromText(text) {
    const candidates = this.allEntries().filter((entry) => this.isMonitoredEntry(entry) && !entry.fiber)
    if (!candidates.length) return []
    const matched = new Map()
    const importedFrom = /imported from\s+(.+)$/im.exec(text)
    if (importedFrom) {
      const tail = importedFrom[1]
      for (const entry of candidates) {
        const name = this.entryName(entry)
        if (name && tail.includes(name)) matched.set(entry.id, entry)
      }
    }
    if (matched.size === 0) {
      for (const entry of candidates) {
        if (this.nameVariants(entry).some((name) => text.includes(name))) matched.set(entry.id, entry)
      }
    }
    return [...matched.values()]
  }

  handleFatalMessage(entry, text, at, source) {
    if (this.stopped || !entry) return
    const id = entry.id
    this.pushLog(id, { at, text })
    const category = classifyError(text)
    const monitoring = this.verifying.get(id)
    if (monitoring) {
      const force = source !== 'log' || !(category === 'transient' && this.config.ignoreTransientErrors)
      if (force && !monitoring.failure) monitoring.failure = { error: text, source, at }
      return
    }
    if (source === 'log' && category === 'transient' && this.config.ignoreTransientErrors) return
    if (source === 'log' && this.config.errorThreshold > 1) {
      const hits = this.recordErrorHit(id)
      if (hits < this.config.errorThreshold) return
      this.errorHits.delete(id)
    }
    this.observe({
      id,
      entry,
      moduleName: this.entryName(entry),
      error: text,
      at,
      source,
      category,
      force: source !== 'log',
    })
  }

  observe(info) {
    if (this.stopped) return
    const now = Date.now()
    const incident = this.state.incidents[info.id]

    if (incident && (incident.status === 'quarantined' || incident.status === 'blocked')) {
      const until = incident.quarantineUntil ?? 0
      if (now < until) {
        incident.lastFailureAt = now
        if (info.error) incident.lastError = info.error
        this.persist()
        const entry = this.findEntry(info.id)
        if (entry && !entry.disabled && !this.requarantining.has(info.id)) {
          this.requarantining.add(info.id)
          this.enqueueBackground(async () => {
            try { await this.requarantine(info.id, info) } finally { this.requarantining.delete(info.id) }
          })
        }
        return
      }
    }

    if (this.processing.has(info.id)) return

    if (this.pending.has(info.id)) {
      const pending = this.pending.get(info.id)
      const previous = pending.info
      if (info.source === 'status' || info.source === 'manual' || !previous.force) {
        pending.info = { ...info, force: Boolean(info.force || previous.force) }
      } else if (info.error) {
        previous.error = info.error
        previous.at = info.at
        previous.category = info.category
      }
      return
    }

    const timer = setTimeout(() => {
      this.timers.delete(timer)
      const pending = this.pending.get(info.id)
      this.pending.delete(info.id)
      if (this.stopped) return
      const latest = pending?.info ?? info
      this.enqueueBackground(() => this.runRepair(latest))
    }, this.config.debounceMs)
    if (typeof timer.unref === 'function') timer.unref()
    this.timers.add(timer)
    this.pending.set(info.id, { timer, info })
  }

  async requarantine(entryId, info) {
    const entry = this.findEntry(entryId)
    const incident = this.state.incidents[entryId]
    if (!incident) return
    incident.lastFailureAt = Date.now()
    if (info?.error) incident.lastError = info.error
    let isolated = true
    if (entry && !entry.disabled) {
      const result = await this.setEnabled(entry, false)
      incident.actions.push({
        at: Date.now(),
        action: 'disable-during-cooldown',
        ok: result.ok,
        application: result.application,
        error: result.error,
      })
      if (result.ok) {
        isolated = true
      } else {
        isolated = false
        incident.status = 'blocked'
        incident.note = '\u65e0\u6cd5\u9694\u79bb\u63d2\u4ef6\uff1a' + (result.error ?? 'unknown error')
      }
    }
    if (isolated) {
      incident.status = 'quarantined'
      incident.quarantineUntil = Date.now() + this.config.cooldownMs
      delete incident.note
    }
    incident.logExcerpt = this.buildLogExcerpt(entryId)
    this.recomputeSafeMode()
    this.persist()
    if (incident.status === 'quarantined') this.writeReport(incident)
  }

  async setEnabled(entry, enabled) {
    let manager
    try { manager = this.ctx.get?.('pluginManager') } catch { manager = undefined }
    if (!manager || typeof manager.setPluginEnabled !== 'function') {
      return { ok: false, error: 'pluginManager service is unavailable', application: 'failed' }
    }
    const deadline = Date.now() + HMR_RETRY_WINDOW_MS
    for (;;) {
      if (this.stopped) {
        return { ok: false, error: 'safe mode stopped while applying the plugin change', application: 'failed' }
      }
      let result
      try {
        result = await this.runOutsideHmr(() => manager.setPluginEnabled(entry.id, enabled))
      } catch (error) {
        const text = formatError(error, this.config.maxErrorChars)
        if (HMR_NESTED_ERROR.test(text) && Date.now() < deadline) {
          await this.sleep(HMR_RETRY_INTERVAL_MS)
          continue
        }
        return { ok: false, error: text, application: 'failed' }
      }
      const application = result?.application
      if (application === 'applied') {
        if (result?.warnings?.length) {
          this.warn('plugin manager warnings: ' + result.warnings.join('; '))
        }
        return { ok: true, application }
      }
      if (application === 'restart-required') {
        const reason = result?.restartReason ? ' (restartReason: ' + result.restartReason + ')' : ''
        return { ok: false, error: 'plugin manager requires a DSH restart' + reason, application, restartRequired: true }
      }
      if (application === 'overridden') {
        return { ok: false, error: 'plugin state is overridden by a higher-priority patch', application }
      }
      if (application === 'cancelled') {
        return { ok: false, error: 'plugin manager operation was cancelled', application }
      }
      if (application === 'failed') {
        const detail = result?.message ?? result?.error?.message ?? result?.error ?? 'plugin manager failed to apply the change'
        const text = typeof detail === 'string' ? detail : formatError(detail, 2000)
        if (HMR_NESTED_ERROR.test(text) && Date.now() < deadline) {
          await this.sleep(HMR_RETRY_INTERVAL_MS)
          continue
        }
        return { ok: false, error: text, application }
      }
      return { ok: false, error: 'unexpected plugin manager result: ' + formatError(result, 1000), application }
    }
  }

  /**
   * DSH's HMR service uses an AsyncLocalStorage flag to reject nested transactions.
   * When this plugin was itself loaded by an HMR transaction, timers and event
   * handlers created from apply() inherit that flag, so every later profile change
   * would be rejected forever. Run profile mutations outside that inherited context.
   */
  runOutsideHmr(operation) {
    let hmr
    try { hmr = this.ctx.get?.('hmr') } catch { hmr = undefined }
    let storage = hmr && hmr.executing instanceof AsyncLocalStorage ? hmr.executing : undefined
    if (!storage && hmr && typeof hmr === 'object') {
      try {
        for (const value of Object.values(hmr)) {
          if (value instanceof AsyncLocalStorage) { storage = value; break }
        }
      } catch { /* ignore inaccessible fields */ }
    }
    if (storage && storage.getStore()) return storage.exit(operation)
    return operation()
  }

  async resetConfig(entryId) {
    let editor
    try { editor = this.ctx.get?.('configEditor') } catch { editor = undefined }
    if (!editor || typeof editor.editRow !== 'function') {
      return { ok: false, error: 'configEditor service is unavailable; cannot reset configuration' }
    }
    const entry = this.findEntry(entryId)
    if (!entry) return { ok: false, error: 'entry not found before config reset' }
    try {
      await this.runOutsideHmr(() => editor.editRow(entry, (_current, inherited) => structuredClone(inherited ?? {})))
      return { ok: true }
    } catch (error) {
      return { ok: false, error: formatError(error, this.config.maxErrorChars) }
    }
  }

  async attemptEnable(entryId, entry) {
    if (!entry) return { ok: false, error: 'entry not found' }
    const signal = { failure: null }
    this.verifying.set(entryId, signal)
    try {
      const result = await this.setEnabled(entry, true)
      if (!result.ok) {
        return { ok: false, error: result.error ?? 'could not enable plugin', application: result.application }
      }
      const deadline = Date.now() + this.config.verifyMs
      while (!this.stopped && Date.now() < deadline) {
        if (signal.failure) return { ok: false, error: signal.failure.error || 'fatal error during verification' }
        const current = this.findEntry(entryId)
        if (!current) return { ok: false, error: 'entry disappeared during verification' }
        if (current.fiber && current.fiber.state === FAILED_STATE) {
          return { ok: false, error: formatError(current.fiber._error ?? 'plugin fiber failed', this.config.maxErrorChars) }
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        await this.sleep(Math.min(this.config.sleepTickMs, remaining))
      }
      if (this.stopped) return { ok: false, error: 'safe mode stopped during verification' }
      if (signal.failure) return { ok: false, error: signal.failure.error || 'fatal error during verification' }
      const current = this.findEntry(entryId)
      if (!current) return { ok: false, error: 'entry disappeared during verification' }
      if (!current.fiber) return { ok: false, error: 'plugin did not start: import failed or entry was not loaded' }
      if (current.fiber.state === FAILED_STATE) {
        return { ok: false, error: formatError(current.fiber._error ?? 'plugin fiber failed', this.config.maxErrorChars) }
      }
      return { ok: true, application: result.application }
    } catch (error) {
      return { ok: false, error: formatError(error, this.config.maxErrorChars), application: 'failed' }
    } finally {
      this.verifying.delete(entryId)
    }
  }

  async runRepair(info) {
    if (this.stopped) return
    const entryId = info.id
    if (this.processing.has(entryId)) return
    this.processing.add(entryId)
    try {
      const now = Date.now()
      let incident = this.state.incidents[entryId]
      let entry = this.findEntry(entryId)
      const cooldownExpired = Boolean(incident && (incident.status === 'quarantined' || incident.status === 'blocked') && now >= (incident.quarantineUntil ?? 0))
      if (incident && (incident.status === 'quarantined' || incident.status === 'blocked') && !cooldownExpired) {
        await this.requarantine(entryId, info)
        return
      }
      const isNewRound = !incident || incident.status === 'resolved' || cooldownExpired
      const triggerError = info.error || incident?.lastError || 'plugin failure'
      const category = info.category || classifyError(triggerError)

      if (isNewRound) {
        const previous = incident
        incident = {
          entryId,
          moduleName: info.moduleName || this.entryName(entry) || previous?.moduleName || entryId,
          status: 'repairing',
          category,
          firstAt: cooldownExpired ? (previous?.firstAt || now) : now,
          lastAt: now,
          lastFailureAt: now,
          lastError: triggerError,
          logExcerpt: this.buildLogExcerpt(entryId),
          attempts: previous?.attempts ?? [],
          actions: previous?.actions ?? [],
          attemptsThisRound: 0,
          rounds: (previous?.rounds ?? 0) + 1,
          quarantineUntil: 0,
          resolvedAt: undefined,
          note: undefined,
        }
        this.state.incidents[entryId] = incident
      } else {
        incident.status = 'repairing'
        incident.category = category
        incident.lastAt = now
        incident.lastFailureAt = now
        incident.lastError = triggerError
        incident.logExcerpt = this.buildLogExcerpt(entryId)
        incident.note = undefined
      }
      this.state.safeMode = true
      this.persist()

      if (!entry) {
        incident.status = 'blocked'
        incident.note = '加载器条目不存在：' + entryId
        incident.quarantineUntil = now + this.config.cooldownMs
        this.writeReport(incident)
        this.recomputeSafeMode()
        this.persist()
        return
      }

      const disable = await this.setEnabled(entry, false)
      incident.actions.push({
        at: Date.now(),
        action: 'disable',
        ok: disable.ok,
        application: disable.application,
        error: disable.error,
      })
      this.persist()
      if (this.stopped) return
      if (!disable.ok) {
        incident.status = 'blocked'
        incident.note = '无法隔离插件：' + truncate(disable.error || 'unknown error', 300)
        incident.quarantineUntil = Date.now() + this.config.cooldownMs
        this.writeReport(incident)
        this.recomputeSafeMode()
        this.persist()
        this.warn('safe mode could not isolate ' + incident.moduleName + ': ' + (disable.error || 'unknown error'))
        return
      }

      const maxAttempts = Math.max(1, this.config.maxAttempts)
      let resetDone = false
      let lastFailure = triggerError
      let succeeded = false

      while (incident.attemptsThisRound < maxAttempts) {
        if (this.stopped) return
        const attemptNo = incident.attemptsThisRound
        const delay = this.backoffFor(attemptNo)
        if (delay > 0) await this.sleep(delay)
        if (this.stopped) return

        entry = this.findEntry(entryId)
        if (!entry) {
          lastFailure = 'entry not found before attempt'
          incident.attempts.push({ at: Date.now(), strategy: 'retry', ok: false, error: lastFailure })
          incident.attemptsThisRound++
          this.persist()
          continue
        }
        if (!entry.disabled) {
          const off = await this.setEnabled(entry, false)
          incident.actions.push({
            at: Date.now(),
            action: 'disable-before-retry',
            ok: off.ok,
            application: off.application,
            error: off.error,
          })
          if (!off.ok) {
            lastFailure = off.error || 'could not disable plugin before retry'
            incident.attempts.push({ at: Date.now(), strategy: 'retry', ok: false, error: lastFailure, application: off.application })
            incident.attemptsThisRound++
            incident.lastError = lastFailure
            this.persist()
            continue
          }
          entry = this.findEntry(entryId) || entry
        }

        let strategy = 'retry'
        if (incident.category === 'config' && !resetDone) {
          strategy = 'reset-config+retry'
          const reset = await this.resetConfig(entryId)
          incident.actions.push({ at: Date.now(), action: 'reset-config', ok: reset.ok, error: reset.error })
          resetDone = true
          if (!reset.ok) {
            lastFailure = reset.error || 'config reset failed'
            incident.attempts.push({ at: Date.now(), strategy, ok: false, error: lastFailure })
            incident.attemptsThisRound++
            incident.lastError = lastFailure
            this.persist()
            continue
          }
          entry = this.findEntry(entryId) || entry
        }

        const verify = await this.attemptEnable(entryId, entry)
        incident.attemptsThisRound++
        if (verify.ok) {
          incident.attempts.push({ at: Date.now(), strategy, ok: true, application: verify.application })
          succeeded = true
          break
        }
        lastFailure = verify.error || 'verification failed'
        incident.attempts.push({ at: Date.now(), strategy, ok: false, error: lastFailure, application: verify.application })
        incident.lastError = lastFailure
        incident.logExcerpt = this.buildLogExcerpt(entryId)
        this.persist()
        if (this.stopped) return
      }

      if (this.stopped) return
      if (succeeded) {
        incident.status = 'resolved'
        incident.resolvedAt = Date.now()
        incident.lastAt = Date.now()
        incident.lastError = triggerError
        incident.quarantineUntil = 0
        incident.note = undefined
        incident.attemptsThisRound = 0
        const staleReport = this.store.reportPath(entryId)
        if (fs.existsSync(staleReport)) {
          try { fs.rmSync(staleReport, { force: true }) } catch { /* ignore */ }
        }
        this.recomputeSafeMode()
        this.persist()
        this.info('safe mode recovered ' + incident.moduleName + ' (' + entryId + ')')
      } else {
        const leftover = this.findEntry(entryId)
        if (leftover && !leftover.disabled) {
          const off = await this.setEnabled(leftover, false)
          incident.actions.push({
            at: Date.now(),
            action: 'disable-after-failed-attempts',
            ok: off.ok,
            application: off.application,
            error: off.error,
          })
        }
        incident.status = 'quarantined'
        incident.quarantineUntil = Date.now() + this.config.cooldownMs
        incident.note = '自动修复 ' + incident.attemptsThisRound + ' 次仍未成功，已隔离。'
        incident.lastError = lastFailure
        incident.lastAt = Date.now()
        incident.logExcerpt = this.buildLogExcerpt(entryId)
        this.writeReport(incident)
        this.recomputeSafeMode()
        this.persist()
        this.warn('safe mode quarantined ' + incident.moduleName + ' (' + entryId + ') after ' + incident.attemptsThisRound + ' attempts')
      }
    } finally {
      this.processing.delete(entryId)
    }
  }

  scanNow(reason = 'manual') {
    const findings = []
    if (this.stopped) return findings
    const now = Date.now()
    for (const entry of this.allEntries()) {
      if (!this.isMonitoredEntry(entry)) continue
      const fiber = entry.fiber
      if (fiber && fiber.state === FAILED_STATE) {
        const error = formatError(fiber._error ?? 'plugin fiber failed', this.config.maxErrorChars)
        findings.push({ entryId: entry.id, moduleName: this.entryName(entry), source: 'fiber', error: truncate(error, 400) })
        this.handleFatalMessage(entry, error, now, 'status')
      }
    }
    const buffer = Array.isArray(this.ctx.logger?.buffer) ? this.ctx.logger.buffer : []
    const since = reason === 'periodic' ? (this.lastScanAt || this.bootTime - 5000) : (this.bootTime - 5000)
    const start = Math.max(0, buffer.length - 300)
    for (let index = start; index < buffer.length; index++) {
      const message = buffer[index]
      if (!message || message.type !== 'error') continue
      const ts = Number(message.ts) || 0
      if (ts < since) continue
      const text = formatLogArgs(message.args, this.config.maxErrorChars)
      if (!text || !isModuleLoadError(text)) continue
      const matched = this.matchEntriesFromText(text)
      for (const entry of matched) {
        findings.push({ entryId: entry.id, moduleName: this.entryName(entry), source: 'import', error: truncate(text, 400) })
        this.handleFatalMessage(entry, text, ts, 'import')
      }
    }
    this.lastScanAt = now
    const unique = []
    const seen = new Set()
    for (const finding of findings) {
      const key = finding.entryId + '|' + finding.source
      if (!seen.has(key)) {
        seen.add(key)
        unique.push(finding)
      }
    }
    return unique
  }

  async manualRetry(query) {
    const text = String(query ?? '').trim()
    if (!text) return { ok: false, error: 'plugin is required' }
    let entry = this.allEntries().find((item) => item.id === text)
      || this.allEntries().find((item) => this.entryName(item) === text)
    let incident = entry ? this.state.incidents[entry.id] : undefined
    if (!incident) {
      incident = Object.values(this.state.incidents).find((item) => item.entryId === text || item.moduleName === text)
      if (incident && !entry) entry = this.findEntry(incident.entryId)
    }
    if (!incident) return { ok: false, error: 'no safe-mode incident found for "' + text + '"' }
    if (incident.status === 'resolved') {
      return { ok: true, alreadyResolved: true, message: incident.moduleName + ' is already resolved', incident: this.summarizeIncident(incident) }
    }
    const entryId = incident.entryId
    if (this.processing.has(entryId)) {
      return { ok: false, error: incident.moduleName + ' is currently being repaired' }
    }
    const pending = this.pending.get(entryId)
    if (pending) {
      clearTimeout(pending.timer)
      this.timers.delete(pending.timer)
      this.pending.delete(entryId)
    }
    incident.quarantineUntil = 0
    incident.attemptsThisRound = 0
    incident.note = undefined
    this.state.incidents[entryId] = incident
    this.persist()
    const info = {
      id: entryId,
      entry: this.findEntry(entryId),
      moduleName: incident.moduleName,
      error: incident.lastError || 'manual retry',
      at: Date.now(),
      source: 'manual',
      category: incident.category || classifyError(incident.lastError || ''),
      force: true,
    }
    try {
      await this._enqueue(() => this.runRepair(info))
    } catch (error) {
      return { ok: false, error: formatError(error, this.config.maxErrorChars), incident: this.summarizeIncident(this.state.incidents[entryId] || incident) }
    }
    const after = this.state.incidents[entryId] || incident
    return {
      ok: after.status === 'resolved',
      message: after.status === 'resolved'
        ? after.moduleName + ' recovered and is active again'
        : after.moduleName + ' is still ' + after.status,
      incident: this.summarizeIncident(after),
    }
  }

  summarizeIncident(incident) {
    const reportExists = (incident.status === 'quarantined' || incident.status === 'blocked') && fs.existsSync(this.store.reportPath(incident.entryId))
    return {
      entryId: incident.entryId,
      moduleName: incident.moduleName,
      status: incident.status,
      category: incident.category,
      firstAt: toIso(incident.firstAt),
      lastAt: toIso(incident.lastAt),
      lastFailureAt: toIso(incident.lastFailureAt),
      resolvedAt: toIso(incident.resolvedAt),
      attempts: incident.attempts.length,
      attemptsThisRound: incident.attemptsThisRound,
      rounds: incident.rounds,
      lastError: truncate(incident.lastError, 800),
      note: incident.note,
      quarantineUntil: toIso(incident.quarantineUntil),
      reportPath: reportExists ? this.store.reportPath(incident.entryId) : undefined,
      lastActions: incident.actions.slice(-5).map((action) => ({
        at: toIso(action.at),
        action: action.action,
        ok: action.ok,
        application: action.application,
        error: action.error ? truncate(action.error, 300) : undefined,
      })),
    }
  }

  summary() {
    return {
      safeMode: this.state.safeMode,
      enabled: this.config.enabled,
      stateDir: this.config.stateDir,
      stateFile: this.store.file,
      updatedAt: toIso(this.state.updatedAt),
      active: {
        processing: [...this.processing],
        verifying: [...this.verifying.keys()],
        pending: [...this.pending.keys()],
      },
      incidents: Object.values(this.state.incidents)
        .sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))
        .map((incident) => this.summarizeIncident(incident)),
      config: {
        maxAttempts: this.config.maxAttempts,
        backoffMs: this.config.backoffMs,
        verifyMs: this.config.verifyMs,
        cooldownMs: this.config.cooldownMs,
        scanIntervalMs: this.config.scanIntervalMs,
        ignoreTransientErrors: this.config.ignoreTransientErrors,
        monitorOfficial: this.config.monitorOfficial,
        include: this.config.include,
        exclude: this.config.exclude,
      },
    }
  }

  writeReport(incident) {
    try {
      const lines = [
        '# DSH Safe Mode Incident Report',
        '',
        '- Generated: ' + (toIso(Date.now()) ?? ''),
        '- Plugin: ' + incident.moduleName,
        '- Entry: ' + incident.entryId,
        '- Status: ' + incident.status,
        '- Category: ' + incident.category,
        '- First failure: ' + (toIso(incident.firstAt) ?? 'unknown'),
        '- Last failure: ' + (toIso(incident.lastFailureAt) ?? 'unknown'),
        '- Quarantine until: ' + (toIso(incident.quarantineUntil) ?? 'n/a'),
        '- Note: ' + (incident.note ?? 'n/a'),
        '',
        '## Error',
        '',
        '~~~text',
        incident.lastError || '(no error text captured)',
        '~~~',
        '',
        '## Root-cause hints',
        '',
        categoryAdvice(incident.category),
        '',
        '## Safe Mode actions',
        '',
      ]
      if (incident.actions.length === 0) lines.push('- (none)')
      for (const action of incident.actions) {
        lines.push('- ' + (toIso(action.at) ?? '') + ' action=' + action.action + ' ok=' + action.ok + ' application=' + (action.application ?? 'n/a') + (action.error ? ' error=' + truncate(action.error, 500).replace(/\n/g, ' ') : ''))
      }
      lines.push('', '## Repair attempts', '')
      if (incident.attempts.length === 0) lines.push('- (none)')
      for (const attempt of incident.attempts) {
        lines.push('- ' + (toIso(attempt.at) ?? '') + ' strategy=' + attempt.strategy + ' ok=' + attempt.ok + ' application=' + (attempt.application ?? 'n/a') + (attempt.error ? ' error=' + truncate(attempt.error, 500).replace(/\n/g, ' ') : ''))
      }
      lines.push('', '## Recent plugin error logs', '', '~~~text', incident.logExcerpt || '(no captured logs)', '~~~', '')
      lines.push('## Next steps', '')
      lines.push('1. ' + categoryAdvice(incident.category))
      lines.push('2. After fixing or updating the plugin, call the safe_mode_retry tool with plugin="' + incident.entryId + '".')
      lines.push('3. If you changed plugin code on disk, restart DSH first so the new build is loaded.')
      lines.push('4. If the plugin is no longer needed, keep it disabled or uninstall it.')
      lines.push('')
      return this.store.writeReport(incident.entryId, lines.join('\n'))
    } catch (error) {
      this.warn('could not write safe-mode report: ' + formatError(error, 1000))
      return null
    }
  }
}

export { safeFileStem }
