import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { SafeModeEngine } from '../lib/engine.js'
import { classifyError } from '../lib/classify.js'
import { StateStore } from '../lib/store.js'

const FAILED = 3
const ACTIVE = 2

class World {
  constructor(plugins) {
    this.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-mode-test-'))
    this.entries = new Map()
    this.behaviors = new Map()
    this.exporters = []
    this.statusHandlers = []
    this.buffer = []
    this.editRowCalls = 0
    this.disabledCalls = []
    this.enabledCalls = []
    this.hmrNestedFailures = 0
    for (const plugin of plugins) this.addPlugin(plugin)
    this.loader = {
      entries: () => {
        const values = []
        for (const entry of this.entries.values()) values.push(entry)
        return values
      },
      envData: { startTime: Date.now() },
    }
    this.profileContext = { dir: this.dir }
    this.pluginManager = { setPluginEnabled: (id, enabled) => this.setEnabled(id, enabled) }
    this.configEditor = { editRow: (entry, change) => this.editRow(entry, change) }
    const world = this
    const logger = function logger() {
      return { info: () => {}, warn: () => {}, error: () => {} }
    }
    logger.buffer = this.buffer
    logger.exporter = (options) => {
      this.exporters.push(options.export)
      return () => {
        const index = this.exporters.indexOf(options.export)
        if (index >= 0) this.exporters.splice(index, 1)
      }
    }
    const ownEntry = { id: 'self', options: { id: 'dsh-safe-mode', name: 'dsh-safe-mode' }, disabled: false, fiber: undefined }
    this.ctx = {
      logger,
      fiber: { entry: ownEntry },
      get: (name) => {
        if (name === 'loader') return this.loader
        if (name === 'profileContext') return this.profileContext
        if (name === 'pluginManager') return this.pluginManager
        if (name === 'configEditor') return this.configEditor
        return undefined
      },
      on: (event, handler) => {
        if (event === 'internal/status') this.statusHandlers.push(handler)
        return () => {
          const index = this.statusHandlers.indexOf(handler)
          if (index >= 0) this.statusHandlers.splice(index, 1)
        }
      },
      effect: () => {},
      inject: () => {},
    }
  }

  addPlugin(plugin) {
    const name = plugin.name
    const id = plugin.id ?? ('ext:' + name)
    const entry = {
      id,
      options: { id: plugin.entryId ?? name, name },
      disabled: plugin.disabled === true,
      fiber: plugin.fiber,
      configDirty: Boolean(plugin.configError),
    }
    this.entries.set(id, entry)
    this.behaviors.set(id, {
      importBroken: false,
      failOnEnable: plugin.failOnEnable === true,
      failuresRemaining: plugin.failuresRemaining ?? 0,
      configError: Boolean(plugin.configError),
      deferFailure: Boolean(plugin.deferFailure),
      ...plugin,
    })
    return entry
  }

  async setEnabled(id, enabled) {
    if (enabled) this.enabledCalls.push(id)
    else this.disabledCalls.push(id)
    await Promise.resolve()
    if (!enabled && this.hmrNestedFailures > 0) {
      this.hmrNestedFailures -= 1
      throw new Error('{"code":"operation-error","diagnostic":"HMR transactions cannot be nested"}')
    }
    const entry = this.entries.get(id)
    if (!entry) return { application: 'failed', message: 'entry not found: ' + id }
    const behavior = this.behaviors.get(id) ?? {}
    if (!enabled) {
      entry.disabled = true
      entry.fiber = undefined
      return { application: 'applied' }
    }
    entry.disabled = false
    if (behavior.importBroken) {
      entry.fiber = undefined
      return { application: 'applied' }
    }
    if (behavior.configError && entry.configDirty) {
      const fiber = { state: FAILED, entry, _error: new TypeError('invalid config: port must be a number') }
      entry.fiber = fiber
      return { application: 'applied' }
    }
    if (behavior.failuresRemaining > 0) {
      behavior.failuresRemaining -= 1
      const fiber = { state: FAILED, entry, _error: new Error('boom: plugin crashed during start') }
      entry.fiber = fiber
      return { application: 'applied' }
    }
    if (behavior.failOnEnable) {
      entry.fiber = { state: FAILED, entry, _error: new Error('boom: plugin always crashes') }
      return { application: 'applied' }
    }
    entry.fiber = { state: ACTIVE, entry, _error: undefined }
    return { application: 'applied' }
  }

  editRow(entry, change) {
    this.editRowCalls += 1
    const current = entry.config ?? { port: 'oops' }
    const inherited = { port: 8080 }
    const next = change(current, inherited)
    entry.config = next
    entry.configDirty = false
    return { override: next }
  }

  emitLog(fields) {
    const message = { sn: this.buffer.length + 1, ts: Date.now(), name: 'test', type: 'error', level: 0, args: [], ...fields }
    this.buffer.push(message)
    if (message.type === 'error') {
      for (const exporter of [...this.exporters]) exporter(message)
    }
    return message
  }

  emitStatus(fiber, oldState = ACTIVE) {
    for (const handler of [...this.statusHandlers]) handler(fiber, oldState)
  }
}

function makeConfig(dir, overrides = {}) {
  return {
    stateDir: dir,
    initialScanDelayMs: 200000,
    scanIntervalMs: 0,
    debounceMs: 5,
    verifyMs: 70,
    sleepTickMs: 10,
    backoffMs: [0],
    maxAttempts: 2,
    cooldownMs: 60000,
    ...overrides,
  }
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await wait(10)
  }
  return false
}

function engineFor(world, overrides = {}) {
  const engine = new SafeModeEngine(world.ctx, makeConfig(world.dir, overrides))
  engine.start()
  return engine
}

test('classifyError separates transient, config, import, syntax and code errors', () => {
  assert.equal(classifyError('Error: connect ECONNREFUSED 127.0.0.1:443'), 'transient')
  assert.equal(classifyError('TypeError: fetch failed'), 'transient')
  assert.equal(classifyError('Request failed with status 429 rate limit exceeded'), 'transient')
  assert.equal(classifyError('ConfigValidationError: invalid config at port'), 'config')
  assert.equal(classifyError('TypeError: cannot get property "uiSession:sessionStatus" without inject'), 'code')
  assert.equal(classifyError("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'nope' imported from /x/index.js"), 'import')
  assert.equal(classifyError("ModuleNotFoundError: Cannot find package 'dsh-taskboard-autosync'"), 'import')
  assert.equal(classifyError('getaddrinfo ENOTFOUND registry.npmjs.org'), 'transient')
  assert.equal(classifyError('SyntaxError: Unexpected token } in JSON at position 3'), 'syntax')
  assert.equal(classifyError('Error: Cannot read properties of undefined (reading foo)'), 'code')
  assert.equal(classifyError('something odd happened'), 'unknown')
})

test('transient error logs are ignored and do not trigger safe mode', async () => {
  const world = new World([{ name: 'flaky', fiber: { state: ACTIVE, _error: undefined } }])
  const entry = world.entries.get('ext:flaky')
  entry.fiber.entry = entry
  world.behaviors.get(entry.id).importBroken = false
  const engine = engineFor(world)
  try {
    world.emitLog({ args: ['request failed: ECONNREFUSED 127.0.0.1:443'], fiber: new WeakRef(entry.fiber) })
    await wait(120)
    assert.equal(engine.state.incidents[entry.id], undefined)
    assert.equal(engine.state.safeMode, false)
    assert.equal(world.disabledCalls.length, 0)
  } finally {
    engine.stop()
  }
})

test('fatal error log triggers isolation and retry, and resolves when the plugin starts', async () => {
  const world = new World([{ name: 'crasher', fiber: { state: ACTIVE, _error: undefined } }])
  const entry = world.entries.get('ext:crasher')
  entry.fiber.entry = entry
  const engine = engineFor(world)
  try {
    world.emitLog({ args: ['FATAL: something exploded inside crasher'], fiber: new WeakRef(entry.fiber) })
    const done = await waitFor(() => engine.state.incidents[entry.id]?.status === 'resolved')
    assert.ok(done, JSON.stringify(engine.state))
    const incident = engine.state.incidents[entry.id]
    assert.equal(incident.category, 'unknown')
    assert.equal(incident.attemptsThisRound, 0)
    assert.equal(incident.attempts.length, 1)
    assert.equal(incident.attempts[0].ok, true)
    assert.deepEqual(world.disabledCalls, [entry.id])
    assert.deepEqual(world.enabledCalls, [entry.id])
    assert.equal(entry.disabled, false)
    assert.equal(entry.fiber.state, ACTIVE)
    assert.equal(engine.state.safeMode, false)
    assert.equal(engine.processing.size, 0)
    const saved = JSON.parse(fs.readFileSync(path.join(world.dir, 'state.json'), 'utf8'))
    assert.equal(saved.incidents[entry.id].status, 'resolved')
  } finally {
    engine.stop()
  }
})

test('waits for a running HMR transaction before isolating a plugin', async () => {
  const world = new World([{ name: 'hmr-race', fiber: { state: ACTIVE, _error: undefined } }])
  const entry = world.entries.get('ext:hmr-race')
  entry.fiber.entry = entry
  world.hmrNestedFailures = 2
  const engine = engineFor(world)
  try {
    world.emitLog({ args: ['plugin hmr-race crashed while the profile was recomposing'], fiber: new WeakRef(entry.fiber) })
    const done = await waitFor(() => engine.state.incidents[entry.id]?.status === 'resolved', 5000)
    assert.ok(done, JSON.stringify(engine.state))
    const incident = engine.state.incidents[entry.id]
    assert.equal(incident.actions[0].action, 'disable')
    assert.equal(incident.actions[0].ok, true)
    assert.equal(world.hmrNestedFailures, 0)
    assert.equal(world.disabledCalls.length, 3)
    assert.equal(entry.disabled, false)
    assert.equal(entry.fiber.state, ACTIVE)
  } finally {
    engine.stop()
  }
})

test('quarantines a plugin that keeps failing and writes an incident report', async () => {
  const world = new World([{ name: 'doomed', fiber: { state: ACTIVE, _error: undefined }, failOnEnable: true }])
  const entry = world.entries.get('ext:doomed')
  entry.fiber.entry = entry
  const engine = engineFor(world, { maxAttempts: 2 })
  try {
    world.emitLog({ args: ['plugin doomed crashed at startup'], fiber: new WeakRef(entry.fiber) })
    const done = await waitFor(() => engine.state.incidents[entry.id]?.status === 'quarantined')
    assert.ok(done, JSON.stringify(engine.state))
    const incident = engine.state.incidents[entry.id]
    assert.equal(incident.attemptsThisRound, 2)
    assert.equal(incident.attempts.length, 2)
    assert.ok(incident.attempts.every((attempt) => attempt.ok === false))
    assert.match(incident.attempts[0].error, /boom: plugin always crashes/)
    assert.equal(entry.disabled, true)
    assert.equal(engine.state.safeMode, true)
    const reportPath = engine.store.reportPath(entry.id)
    assert.ok(fs.existsSync(reportPath), 'report file should exist')
    const report = fs.readFileSync(reportPath, 'utf8')
    assert.match(report, /doomed/)
    assert.match(report, /Quarantine until/)
    assert.match(report, /Repair attempts/)
    assert.match(report, /boom: plugin always crashes/)
    assert.equal(engine.summary().incidents[0].reportPath, reportPath)
    assert.equal(engine.summary().safeMode, true)
  } finally {
    engine.stop()
  }
})

test('startup scan detects a FAILED config fiber, resets config, and recovers', async () => {
  const world = new World([{ name: 'bad-config', fiber: undefined, configError: true }])
  const entry = world.entries.get('ext:bad-config')
  entry.configDirty = true
  entry.fiber = { state: FAILED, entry, _error: new TypeError('ConfigValidationError: invalid config at port') }
  const engine = engineFor(world, { initialScanDelayMs: 5 })
  try {
    const done = await waitFor(() => engine.state.incidents[entry.id]?.status === 'resolved')
    assert.ok(done, JSON.stringify(engine.state))
    assert.equal(world.editRowCalls, 1)
    assert.equal(entry.configDirty, false)
    assert.deepEqual(entry.config, { port: 8080 })
    const incident = engine.state.incidents[entry.id]
    assert.equal(incident.category, 'config')
    assert.equal(incident.attempts[0].strategy, 'reset-config+retry')
    assert.equal(incident.attempts[0].ok, true)
    assert.equal(entry.fiber.state, ACTIVE)
    assert.equal(engine.state.safeMode, false)
  } finally {
    engine.stop()
  }
})

test('detects an import failure for an enabled entry with no fiber and quarantines it', async () => {
  const world = new World([{ name: 'missing-dep', fiber: undefined, disabled: false }])
  const entry = world.entries.get('ext:missing-dep')
  world.behaviors.get(entry.id).importBroken = true
  const engine = engineFor(world)
  try {
    world.emitLog({ args: ["Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'left-pad' imported from D:/plugins/missing-dep/index.js"] })
    const done = await waitFor(() => engine.state.incidents[entry.id]?.status === 'quarantined')
    assert.ok(done, JSON.stringify(engine.state))
    const incident = engine.state.incidents[entry.id]
    assert.equal(incident.category, 'import')
    assert.equal(incident.attemptsThisRound, 2)
    assert.match(incident.attempts[0].error, /did not start: import failed/)
    assert.match(incident.lastError, /did not start: import failed/)
    assert.equal(entry.disabled, true)
    assert.equal(engine.state.safeMode, true)
    assert.ok(fs.existsSync(engine.store.reportPath(entry.id)))
  } finally {
    engine.stop()
  }
})

test('permanently broken fiber reported through internal/status is quarantined', async () => {
  const world = new World([{ name: 'status-crash', fiber: { state: ACTIVE, _error: undefined }, failOnEnable: true }])
  const entry = world.entries.get('ext:status-crash')
  entry.fiber.entry = entry
  const engine = engineFor(world, { maxAttempts: 1 })
  try {
    const badFiber = { state: FAILED, entry, _error: new Error('TypeError: plugin crashed in apply') }
    entry.fiber = badFiber
    world.emitStatus(badFiber)
    const done = await waitFor(() => engine.state.incidents[entry.id]?.status === 'quarantined')
    assert.ok(done, JSON.stringify(engine.state))
    const incident = engine.state.incidents[entry.id]
    assert.equal(incident.category, 'code')
    assert.equal(incident.attemptsThisRound, 1)
    assert.equal(incident.rounds, 1)
    assert.equal(entry.disabled, true)
    assert.equal(engine.state.safeMode, true)
  } finally {
    engine.stop()
  }
})

test('manual retry clears quarantine and recovers after the plugin is fixed', async () => {
  const world = new World([{ name: 'fixable', fiber: { state: ACTIVE, _error: undefined }, failOnEnable: true }])
  const entry = world.entries.get('ext:fixable')
  entry.fiber.entry = entry
  const engine = engineFor(world, { maxAttempts: 1, cooldownMs: 3600000 })
  try {
    world.emitLog({ args: ['plugin fixable crashed'], fiber: new WeakRef(entry.fiber) })
    const quarantined = await waitFor(() => engine.state.incidents[entry.id]?.status === 'quarantined')
    assert.ok(quarantined, JSON.stringify(engine.state))
    assert.ok(engine.state.incidents[entry.id].quarantineUntil > Date.now())
    assert.equal(entry.disabled, true)

    const stillBroken = await engine.manualRetry('fixable')
    assert.equal(stillBroken.ok, false)
    assert.equal(stillBroken.incident.status, 'quarantined')

    world.behaviors.get(entry.id).failOnEnable = false
    const recovered = await engine.manualRetry('fixable')
    assert.equal(recovered.ok, true, JSON.stringify(recovered))
    assert.equal(recovered.incident.status, 'resolved')
    assert.equal(entry.disabled, false)
    assert.equal(entry.fiber.state, ACTIVE)
    assert.equal(engine.state.safeMode, false)

    const unknown = await engine.manualRetry('no-such-plugin')
    assert.equal(unknown.ok, false)
    assert.match(unknown.error, /no safe-mode incident/)
  } finally {
    engine.stop()
  }
})

test('a plugin re-enabled during quarantine cooldown is isolated again without retrying', async () => {
  const world = new World([{ name: 'relapsed', fiber: { state: ACTIVE, _error: undefined }, failOnEnable: true }])
  const entry = world.entries.get('ext:relapsed')
  entry.fiber.entry = entry
  const engine = engineFor(world, { maxAttempts: 1, cooldownMs: 3600000 })
  try {
    world.emitLog({ args: ['plugin relapsed crashed'], fiber: new WeakRef(entry.fiber) })
    const quarantined = await waitFor(() => engine.state.incidents[entry.id]?.status === 'quarantined')
    assert.ok(quarantined, JSON.stringify(engine.state))
    const attemptsAfterFirst = engine.state.incidents[entry.id].attempts.length
    const roundAfterFirst = engine.state.incidents[entry.id].attemptsThisRound
    assert.equal(entry.disabled, true)

    // Simulate the user turning the plugin back on during the cooldown.
    entry.disabled = false
    const badFiber = { state: FAILED, entry, _error: new Error('still broken') }
    entry.fiber = badFiber
    world.emitStatus(badFiber)
    const done = await waitFor(() => engine.state.incidents[entry.id]?.actions.some((action) => action.action === 'disable-during-cooldown'))
    assert.ok(done, JSON.stringify(engine.state.incidents[entry.id]))
    assert.equal(entry.disabled, true)
    assert.equal(engine.state.incidents[entry.id].status, 'quarantined')
    assert.equal(engine.state.incidents[entry.id].attempts.length, attemptsAfterFirst)
    assert.equal(engine.state.incidents[entry.id].attemptsThisRound, roundAfterFirst)
  } finally {
    engine.stop()
  }
})

test('persisted repairing incidents become quarantined after a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-mode-restart-'))
  const store = new StateStore(dir)
  store.save({
    version: 1,
    safeMode: true,
    updatedAt: Date.now(),
    incidents: {
      'ext:x': {
        entryId: 'ext:x',
        moduleName: 'x',
        status: 'repairing',
        category: 'code',
        firstAt: Date.now(),
        lastAt: Date.now(),
        lastFailureAt: Date.now(),
        lastError: 'crashed mid-repair',
        attempts: [],
        actions: [],
        attemptsThisRound: 0,
        rounds: 1,
      },
    },
  })
  const world = new World([])
  const engine = new SafeModeEngine(world.ctx, makeConfig(dir))
  engine.start()
  try {
    const incident = engine.state.incidents['ext:x']
    assert.equal(incident.status, 'quarantined')
    assert.ok(incident.quarantineUntil > Date.now())
    assert.equal(engine.state.safeMode, true)
    const reloaded = new StateStore(dir).load()
    assert.equal(reloaded.incidents['ext:x'].status, 'quarantined')
  } finally {
    engine.stop()
  }
})

test('ignores its own plugin, official packages by default and excluded plugins', async () => {
  const world = new World([
    { id: 'self-ext', name: 'dsh-safe-mode', fiber: { state: FAILED, _error: new Error('watchdog') } },
    { id: 'official', name: '@deepseek-ai/dsh-base', fiber: { state: FAILED, _error: new Error('core') } },
    { id: 'excluded', name: 'dsh-pet', fiber: { state: FAILED, _error: new Error('pet') } },
    { id: 'included', name: 'regular', fiber: { state: FAILED, _error: new Error('regular failed') } },
  ])
  for (const entry of world.entries.values()) entry.fiber.entry = entry
  world.behaviors.get('included').failOnEnable = true
  const engine = engineFor(world, { exclude: ['dsh-pet'], maxAttempts: 1 })
  try {
    const findings = engine.scanNow('manual')
    assert.deepEqual(findings.map((item) => item.entryId), ['included'])
    const done = await waitFor(() => engine.state.incidents['included']?.status === 'quarantined')
    assert.ok(done, JSON.stringify(engine.state))
    assert.equal(engine.state.incidents['self-ext'], undefined)
    assert.equal(engine.state.incidents['official'], undefined)
    assert.equal(engine.state.incidents['excluded'], undefined)
    assert.ok(world.disabledCalls.length >= 1)
    assert.ok(world.disabledCalls.every((id) => id === 'included'), JSON.stringify(world.disabledCalls))
  } finally {
    engine.stop()
  }
})

test('startup reconciles a stale blocked incident whose plugin is already disabled', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-safe-mode-blocked-'))
  const world = new World([{ id: 'locked', name: 'locked', fiber: { state: ACTIVE, _error: undefined } }])
  const entry = world.entries.get('locked')
  entry.disabled = true
  const store = new StateStore(dir)
  store.save({
    version: 1,
    safeMode: true,
    updatedAt: Date.now(),
    incidents: {
      locked: {
        entryId: 'locked',
        moduleName: 'locked',
        status: 'blocked',
        category: 'import',
        firstAt: Date.now() - 60000,
        lastAt: Date.now() - 50000,
        lastFailureAt: Date.now() - 50000,
        lastError: 'MODULE_NOT_FOUND',
        note: 'cannot isolate: HMR transactions cannot be nested',
        attempts: [],
        actions: [{ at: Date.now() - 50000, action: 'disable', ok: false }],
        attemptsThisRound: 0,
        rounds: 1,
        quarantineUntil: Date.now() - 1000,
      },
    },
  })
  const engine = new SafeModeEngine(world.ctx, makeConfig(dir))
  engine.start()
  try {
    const incident = engine.state.incidents.locked
    assert.equal(incident.status, 'quarantined')
    assert.equal(incident.note, undefined)
    assert.ok(incident.quarantineUntil > Date.now())
    assert.match(fs.readFileSync(engine.store.reportPath('locked'), 'utf8'), /Status: quarantined/)
    assert.equal(new StateStore(dir).load().incidents.locked.status, 'quarantined')
  } finally {
    engine.stop()
  }
})

test('escapes an inherited HMR transaction context when changing plugin state', async () => {
  const world = new World([
    { id: 'hmr-broken', name: 'hmr-broken', fiber: { state: FAILED, _error: new Error('broken while HMR runs') } },
  ])
  const entry = world.entries.get('hmr-broken')
  entry.fiber.entry = entry
  world.behaviors.get('hmr-broken').failOnEnable = true
  const executing = new AsyncLocalStorage()
  const baseGet = world.ctx.get
  world.ctx.get = (name) => name === 'hmr' ? { executing } : baseGet(name)
  const baseSetEnabled = world.pluginManager.setPluginEnabled
  let nestedCalls = 0
  world.pluginManager.setPluginEnabled = (id, enabled) => {
    if (executing.getStore()) {
      nestedCalls += 1
      throw new Error('{"code":"operation-error","diagnostic":"HMR transactions cannot be nested"}')
    }
    return baseSetEnabled(id, enabled)
  }
  const engine = new SafeModeEngine(world.ctx, makeConfig(world.dir, { maxAttempts: 1 }))
  try {
    // Simulate the plugin being loaded by HMR: apply() (and the timers it creates) run inside runExclusive.
    await executing.run(true, async () => {
      engine.start()
      engine.scanNow('manual')
      const done = await waitFor(() => engine.state.incidents['hmr-broken']?.status === 'quarantined')
      assert.ok(done, JSON.stringify(engine.state))
    })
    assert.equal(nestedCalls, 0)
    assert.equal(entry.disabled, true)
    assert.equal(engine.state.incidents['hmr-broken'].actions.at(-1).application, 'applied')
  } finally {
    engine.stop()
  }
})

test('successful isolation during cooldown clears a stale blocked incident and refreshes its report', async () => {
  const world = new World([{ name: 'locked', fiber: { state: ACTIVE, _error: undefined } }])
  const entry = world.entries.get('ext:locked')
  entry.fiber.entry = entry
  const originalSetEnabled = world.pluginManager.setPluginEnabled
  let rejectIsolation = true
  world.pluginManager.setPluginEnabled = (id, enabled) => {
    if (!enabled && rejectIsolation) {
      rejectIsolation = false
      throw new Error('profile is temporarily locked')
    }
    return originalSetEnabled(id, enabled)
  }
  const engine = engineFor(world, { maxAttempts: 1, cooldownMs: 3600000 })
  try {
    world.emitLog({ args: ['plugin locked crashed at startup'], fiber: new WeakRef(entry.fiber) })
    const blocked = await waitFor(() => engine.state.incidents[entry.id]?.status === 'blocked')
    assert.ok(blocked, JSON.stringify(engine.state))
    assert.match(engine.state.incidents[entry.id].note, /profile is temporarily locked/)
    assert.equal(entry.disabled, false)

    const reportPath = engine.store.reportPath(entry.id)
    assert.match(fs.readFileSync(reportPath, 'utf8'), /Status: blocked/)
    await engine.requarantine(entry.id, { error: 'locked crashed again' })

    const incident = engine.state.incidents[entry.id]
    assert.equal(incident.status, 'quarantined')
    assert.equal(incident.note, undefined)
    assert.equal(entry.disabled, true)
    assert.equal(incident.actions.at(-1).action, 'disable-during-cooldown')
    assert.equal(incident.actions.at(-1).ok, true)
    assert.ok(incident.quarantineUntil > Date.now())
    const report = fs.readFileSync(reportPath, 'utf8')
    assert.match(report, /Status: quarantined/)
    assert.match(report, /- Note: n\/a/)
    assert.doesNotMatch(report, /\u65e0\u6cd5\u9694\u79bb\u63d2\u4ef6/)
  } finally {
    engine.stop()
  }
})
