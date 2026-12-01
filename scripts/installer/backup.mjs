import { randomUUID } from 'node:crypto'
import { open, readFile, readdir, realpath, rename, unlink } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { inspect, privateDirectory } from '@runeditrun/rer/local/files'
import { fileOperation } from '@runeditrun/rer/local/operation'
import { exportBackup, newKey, ownerDirectory, privatePath, readKey, restoreBackup, syncDirectory } from './backup-archive.mjs'

const root = await realpath(fileURLToPath(new URL('../../', import.meta.url)))
const stateDirectory = join(root, '.rer/local/beam-backup')
const statePath = join(stateDirectory, 'schedule.json')
const minute = 60_000
const defaults = { enabled: false }
const usage = `Beam local backups
  keygen --key FILE
  configure --key FILE [--directory DIR] [--interval-minutes N] [--keep N]
  status [--json]
  tick
  run
  pause
  restore --input FILE --key FILE [--journal FILE] --yes

Default destination: exports/backups. Default interval: 1440 minutes. Default retention: 7 backups.
Schedule tick once a minute with the host scheduler. Run an immediate backup with run.`
const options = {
  keygen: { key: { type: 'string' } },
  configure: { key: { type: 'string' }, directory: { type: 'string' }, 'interval-minutes': { type: 'string' }, keep: { type: 'string' } },
  status: { json: { type: 'boolean' } },
  tick: {},
  run: {},
  pause: {},
  restore: { input: { type: 'string' }, key: { type: 'string' }, journal: { type: 'string' }, yes: { type: 'boolean' } },
}

function integer(value, fallback, max, flag) {
  if (value === undefined) return fallback
  if (!/^\d+$/.test(value) || +value < 1 || +value > max) throw Error(`${flag} must be a whole number from 1 to ${max}.`)
  return Number(value)
}

const now = () => new Date().toISOString()
async function loadState() {
  if (!await inspect(stateDirectory)) return defaults
  await ownerDirectory(stateDirectory)
  const status = await inspect(statePath)
  if (!status) return defaults
  if (!status.isFile() || status.uid !== process.getuid() || status.mode & 0o077) throw Error('Unsafe backup schedule file.')
  return JSON.parse(await readFile(statePath, 'utf8'))
}

async function saveState(state) {
  const temporary = join(stateDirectory, `schedule-${randomUUID()}.partial`)
  const file = await open(temporary, 'wx', 0o600)
  try {
    await file.writeFile(JSON.stringify(state) + '\n')
    await file.sync()
    await file.close()
    await rename(temporary, statePath)
    await syncDirectory(stateDirectory)
  } finally {
    await file.close()
    await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
}

function nextRun(state) {
  if (!state.enabled) return null
  if (!state.lastAttempt || state.lastAttempt.startedAt < state.enabledAt) return state.enabledAt
  return new Date(Date.parse(state.lastAttempt.startedAt) + state.intervalMinutes * minute).toISOString()
}

async function configure(state, values) {
  if (!values.key) throw Error('Configure requires --key FILE. Create it with keygen first.')
  const intervalMinutes = integer(values['interval-minutes'], 1440, 43_200, '--interval-minutes')
  const keep = integer(values.keep, 7, 365, '--keep')
  const directory = privatePath(root, values.directory ?? 'exports/backups')
  const keyPath = privatePath(root, values.key)
  if (keyPath.startsWith(directory + sep)) throw Error('Keep the key outside the backup directory.')
  await readKey(keyPath)
  if (!values.directory) await privateDirectory(root, directory)
  await ownerDirectory(directory)
  await saveState({ ...state, id: state.id ?? randomUUID(), enabled: true, enabledAt: now(), directory, keyPath, intervalMinutes, keep })
  console.log('Backup schedule saved. Run tick from the host scheduler.')
}

async function prune(state, newest) {
  const prefix = `beam-${state.id}-`
  const format = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z-[a-f0-9-]{36}\.rer$/
  const files = (await readdir(state.directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name !== newest && entry.name.startsWith(prefix) && format.test(entry.name.slice(prefix.length)))
    .map(entry => entry.name).sort().reverse()
  for (const name of files.slice(state.keep - 1)) await unlink(join(state.directory, name))
  await syncDirectory(state.directory)
}

async function runBackup(state) {
  const startedAt = now()
  const name = `beam-${state.id}-${startedAt.replace(/[:.]/g, '-')}-${randomUUID()}.rer`
  const path = join(state.directory, name)
  state.lastAttempt = { startedAt, outcome: 'running' }
  await saveState(state)
  let stage = 'storage'
  try {
    await ownerDirectory(state.directory)
    stage = 'key'
    const key = await readKey(state.keyPath)
    stage = 'export'
    await exportBackup(root, path, key, async () => {
      stage = 'storage'
      await ownerDirectory(state.directory)
    })
    state.lastSuccess = { at: now(), file: path }
    // Keep the new recovery point in the durable status before deleting an old
    // one. An interruption during retention can then report the new archive.
    stage = 'status'
    await saveState(state)
    stage = 'retention'
    await prune(state, name)
    state.lastAttempt.outcome = 'succeeded'
    console.log(`Backup saved to ${path}`)
  } catch (error) {
    state.lastAttempt.outcome = stage === 'retention' ? 'retention_failed' : 'failed'
    state.lastFailure = { at: now(), stage, reason: error.code ?? error.message }
    throw error
  } finally {
    await saveState(state)
  }
}

function show(state, json) {
  const { keyPath, id, ...publicState } = state
  const nextDue = nextRun(state)
  if (json) return console.log(JSON.stringify({ ...publicState, nextDue }))
  console.log(`Scheduled backups: ${state.enabled ? 'enabled' : 'paused'}`)
  if (state.directory) console.log(`Destination: ${state.directory}\nInterval: ${state.intervalMinutes} minutes\nRetention: ${state.keep} backups`)
  if (nextDue) console.log(`Next due: ${nextDue}`)
  if (state.lastAttempt) console.log(`Last attempt: ${state.lastAttempt.startedAt} (${state.lastAttempt.outcome})`)
  console.log(`Last successful backup: ${state.lastSuccess ? `${state.lastSuccess.at} ${state.lastSuccess.file}` : 'none'}`)
  console.log(`Last failure: ${state.lastFailure ? `${state.lastFailure.at} (${state.lastFailure.stage}) ${state.lastFailure.reason}` : 'none'}`)
}

async function main() {
  const [verb, ...args] = process.argv.slice(2)
  if (!verb || verb === '--help') return console.log(usage)
  if (!Object.hasOwn(options, verb)) throw Error(usage)
  const { values } = parseArgs({ args, options: options[verb] })
  if (verb === 'keygen') {
    await newKey(privatePath(root, values.key))
    return console.log('Backup key created. Keep a separate private copy for recovery.')
  }
  if (verb === 'restore') {
    if (!values.yes) throw Error('Restore requires --yes and an empty local installation.')
    await restoreBackup(root, privatePath(root, values.input), await readKey(privatePath(root, values.key)), values.journal)
    return console.log('Backup restored. Run rer setup to confirm the owner in this installation.')
  }
  if (verb === 'status' && !await inspect(stateDirectory)) return show(defaults, values.json)
  await privateDirectory(root, stateDirectory).catch(error => {
    if (error.code !== 'EEXIST') throw error
    return privateDirectory(root, stateDirectory)
  })
  await ownerDirectory(stateDirectory)
  const lock = await fileOperation(join(stateDirectory, 'active.json'), undefined, () => Object.assign(Error('Another backup command is active.'), { code: 'BACKUP_BUSY' }))
    .catch(error => { if (error.code !== 'BACKUP_BUSY' || !['status', 'tick'].includes(verb)) throw error })
  if (!lock) {
    if (verb === 'status') show(await loadState(), values.json)
    return
  }
  try {
    const state = await loadState()
    if (state.lastAttempt?.outcome === 'running') {
      state.lastAttempt.outcome = 'interrupted'
      state.lastFailure = { at: now(), stage: 'interrupted', reason: 'Backup stopped before recording its result.' }
      await saveState(state)
    }
    if (verb === 'configure') return await configure(state, values)
    if (verb === 'pause') return await saveState({ ...state, enabled: false })
    if (verb === 'status') return show(state, values.json)
    if (!state.enabled) {
      if (verb === 'run') throw Error('Enable the local backup schedule with configure first.')
      return
    }
    if (verb === 'tick' && Date.now() < Date.parse(nextRun(state))) return
    await runBackup(state)
  } finally {
    await lock.release()
  }
}

try { await main() } catch (error) {
  console.error(`Beam backup: ${error.message}`)
  process.exitCode = 1
}
