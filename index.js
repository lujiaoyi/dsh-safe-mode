import { SafeModeEngine } from './lib/engine.js'

const TOOL_DEFINITIONS = [
  {
    name: 'safe_mode_status',
    description: 'Show DSH safe mode status: whether safe mode is active, recent plugin incidents, repair attempts, quarantine windows and report paths.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute(_args, engine) {
      return JSON.stringify(engine.summary(), null, 2)
    },
  },
  {
    name: 'safe_mode_scan',
    description: 'Force a DSH safe mode scan of enabled third-party plugins for failed fibers and fatal module load errors. Returns the findings detected in this scan.',
    parameters: {},
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    execute(_args, engine) {
      const findings = engine.scanNow('manual')
      return JSON.stringify({ scannedAt: new Date().toISOString(), findings }, null, 2)
    },
  },
  {
    name: 'safe_mode_retry',
    description: 'Retry a plugin isolated by DSH safe mode after you fixed or updated it. Clears the quarantine cooldown, runs repair attempts and reports the outcome.',
    parameters: {
      plugin: {
        type: 'string',
        required: true,
        description: 'Plugin entry id (for example dsh-safe-mode:my-plugin or my-plugin) or package name as shown in safe_mode_status.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(args, engine) {
      const result = await engine.manualRetry(args.plugin)
      return JSON.stringify(result, null, 2)
    },
  },
]

function registerTools(ctx, engine) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['tools'], (scope) => {
    let cancelled = false
    scope.effect(() => () => { cancelled = true })
    import('@deepseek-ai/dsh-tools').then(({ defineTool }) => {
      if (cancelled) return
      if (!scope.tools || typeof scope.tools.register !== 'function') {
        engine.warn('tools registry is unavailable; safe-mode tools were not registered')
        return
      }
      for (const def of TOOL_DEFINITIONS) {
        const tool = defineTool({
          name: def.name,
          description: def.description,
          parameters: def.parameters,
          output: def.output,
          execute: (args) => def.execute(args, engine),
        })
        const dispose = scope.tools.register(tool)
        scope.effect(() => () => {
          if (typeof dispose === 'function') dispose()
        })
      }
    }).catch((error) => {
      if (!cancelled) engine.warn('could not load @deepseek-ai/dsh-tools; safe-mode tools are unavailable: ' + String(error?.message ?? error))
    })
  })
}

export function apply(ctx, config) {
  const engine = new SafeModeEngine(ctx, config)
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => {
      engine.stop()
    })
  } else {
    engine.info('ctx.effect is unavailable; safe mode will not be disposed automatically')
  }
  engine.start()
  try {
    registerTools(ctx, engine)
  } catch (error) {
    engine.warn('safe-mode tool registration failed: ' + String(error?.message ?? error))
  }
}

