// Drives the public `rer` commands using pnpm's bin for the pinned package. Failures show
// the command's output with dev keys and sign-in tokens redacted.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

const rer = fileURLToPath(new URL('../../node_modules/.bin/rer', import.meta.url))
const env = () => ({ ...process.env, WRANGLER_SEND_METRICS: 'false' })
/** The dedicated sign-in line, not the explanatory text that also names RER_OPEN. */
export const privateDevLink = output => output.match(/^RER_OPEN (https?:\/\/\S+)\r?$/m)?.[1]
const redact = output => output.replace(/(rer-dev=|token=|RER_DEV_KEY=)[^&\s"']+/g, '$1[redacted]').slice(-4000)

export async function command(root, args, { refuse = false, extraEnv = {} } = {}) {
  const child = spawn(rer, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env(), ...extraEnv } })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  const code = await new Promise(resolve => child.once('exit', resolve))
  if (refuse) assert.notEqual(code, 0, `${args[0]} must refuse`)
  else assert.equal(code, 0, `rer ${args[0]} failed (exit ${code}):\n${redact(output)}`)
  return output
}

/** Starts a managed dev or preview server and waits for RER_READY. */
export async function serving(root, verb, port, extra = []) {
  const child = spawn(rer, [verb, '--foreground', '--port', String(port), ...extra], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: env() })
  let spawnError
  const exited = new Promise(resolve => {
    child.once('exit', resolve)
    child.once('error', error => { spawnError = error; resolve() })
  })
  // The foreground rer owns and cleans up its runtime children on SIGTERM.
  // Never use a global server-stop command on a shared runner.
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await exited
  }
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk })
  for (let attempt = 0; attempt < 1200; attempt++) {
    if (spawnError) throw spawnError
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${verb} stopped before readiness (exit ${child.exitCode ?? child.signalCode}):\n${redact(output)}`)
    if (output.includes('RER_READY') && (verb !== 'dev' || privateDevLink(output))) {
      return {
        output: () => output,
        open: () => privateDevLink(output),
        stop,
      }
    }
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  await stop()
  throw new Error(`${verb} readiness timeout`)
}

export async function devKey(root) {
  return (await readFile(`${root}/.rer/local/dev-key.env`, 'utf8')).trim().split('=')[1]
}

/** Local dev sign-in as a persona through the checkout's key gate (the key header stands in for RER_OPEN's fragment). */
export async function enter(origin, key, as) {
  const response = await fetch(`${origin}/auth/dev/enter?as=${as}`, { redirect: 'manual', headers: { 'x-rer-dev-key': key } })
  return { status: response.status, cookie: response.headers.getSetCookie().map(line => line.split(';')[0]).join('; ') }
}
