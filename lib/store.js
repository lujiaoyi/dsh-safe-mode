import fs from 'node:fs'
import path from 'node:path'

export function emptyState() {
  return { version: 1, safeMode: false, incidents: {}, updatedAt: 0 }
}

export function normalizeState(raw) {
  const base = emptyState()
  if (!raw || typeof raw !== 'object') return base
  const incidents = raw.incidents && typeof raw.incidents === 'object' && !Array.isArray(raw.incidents) ? raw.incidents : {}
  const clean = {}
  for (const [id, incident] of Object.entries(incidents)) {
    if (!incident || typeof incident !== 'object') continue
    clean[id] = {
      entryId: typeof incident.entryId === 'string' ? incident.entryId : id,
      moduleName: typeof incident.moduleName === 'string' ? incident.moduleName : '',
      status: typeof incident.status === 'string' ? incident.status : 'quarantined',
      category: typeof incident.category === 'string' ? incident.category : 'unknown',
      firstAt: Number(incident.firstAt) || 0,
      lastAt: Number(incident.lastAt) || 0,
      lastFailureAt: Number(incident.lastFailureAt) || 0,
      lastError: typeof incident.lastError === 'string' ? incident.lastError : '',
      logExcerpt: typeof incident.logExcerpt === 'string' ? incident.logExcerpt : '',
      attempts: Array.isArray(incident.attempts) ? incident.attempts : [],
      actions: Array.isArray(incident.actions) ? incident.actions : [],
      attemptsThisRound: Number(incident.attemptsThisRound) || 0,
      rounds: Number(incident.rounds) || 0,
      quarantineUntil: Number(incident.quarantineUntil) || 0,
      resolvedAt: incident.resolvedAt ? Number(incident.resolvedAt) : undefined,
      note: typeof incident.note === 'string' ? incident.note : undefined,
    }
  }
  return {
    version: 1,
    safeMode: Boolean(raw.safeMode),
    incidents: clean,
    updatedAt: Number(raw.updatedAt) || 0,
  }
}

export function safeFileStem(entryId) {
  return String(entryId || 'unknown').replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 120) || 'unknown'
}

export class StateStore {
  constructor(dir) {
    this.dir = dir
    this.file = path.join(dir, 'state.json')
    this.reportsDir = path.join(dir, 'reports')
  }

  load() {
    try {
      if (!fs.existsSync(this.file)) return emptyState()
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'))
      return normalizeState(parsed)
    } catch (error) {
      // Keep the damaged file for inspection and start from a clean state.
      try {
        const backup = `${this.file}.corrupt-${Date.now()}`
        fs.renameSync(this.file, backup)
      } catch { /* ignore */ }
      return emptyState()
    }
  }

  save(state) {
    fs.mkdirSync(this.dir, { recursive: true })
    const tmp = `${this.file}.${process.pid}.${Date.now()}.tmp`
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
    try {
      fs.renameSync(tmp, this.file)
    } catch (error) {
      try {
        fs.copyFileSync(tmp, this.file)
        fs.unlinkSync(tmp)
      } catch {
        try { fs.unlinkSync(tmp) } catch { /* ignore */ }
        throw error
      }
    }
  }

  reportPath(entryId) {
    return path.join(this.reportsDir, `${safeFileStem(entryId)}.md`)
  }

  writeReport(entryId, content) {
    fs.mkdirSync(this.reportsDir, { recursive: true })
    const target = this.reportPath(entryId)
    fs.writeFileSync(target, content, 'utf8')
    return target
  }
}
