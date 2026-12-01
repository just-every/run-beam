// Export the journey's installation, restore it into a second fresh clone and
// prove every portable row and stored file came back, with credentials excluded.
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { readArchive } from '@runeditrun/rer/modules/portability'
import { command, devKey, enter, serving } from './cli.mjs'
import { procedureV1 } from './fixtures.mjs'

async function archive(path) {
  const data = await readFile(path), records = []
  for await (const record of readArchive(new ReadableStream({ start(controller) { controller.enqueue(data); controller.close() } }))) records.push(record)
  return records
}
const items = records => records.filter(record => record.kind === 'part').flatMap(record => record.items).map(({ index, ...item }) => item)

const execute = promisify(execFile)
async function backup(root, args, refusal) {
  // Backup and restore start their own local runtime. A cold clone can spend
  // several minutes applying migrations and copying the archive on a busy runner.
  const command = execute(process.execPath, ['scripts/installer/backup.mjs', ...args], { cwd: root, timeout: 600_000 })
  if (refusal) return assert.rejects(command, { stderr: refusal })
  return (await command).stdout.trim()
}

async function scheduledArchive(root, scratch) {
  const directory = join(scratch, 'backups'), keyDirectory = join(scratch, 'keys')
  await mkdir(directory, { mode: 0o700 })
  await mkdir(keyDirectory, { mode: 0o700 })
  const key = join(keyDirectory, 'backup.key')
  const wrongKey = join(keyDirectory, 'wrong.key')
  await backup(root, ['keygen', '--key', key])
  await backup(root, ['keygen', '--key', wrongKey])
  assert.equal((await stat(key)).mode & 0o777, 0o600)
  const config = ['configure', '--key', key, '--directory', directory, '--keep', '1', '--interval-minutes', '1440']
  const status = async () => JSON.parse(await backup(root, ['status', '--json']))
  await backup(root, ['tick'])
  assert.equal((await status()).enabled, false, 'an unconfigured scheduler does no work')
  await backup(root, config)
  await backup(root, ['tick'])
  const first = await status()
  assert.equal(first.lastAttempt.outcome, 'succeeded')
  assert.equal(Date.parse(first.nextDue) - Date.parse(first.lastAttempt.startedAt), 86_400_000)
  await backup(root, ['tick'])
  assert.deepEqual(await status(), first, 'a tick before the next due time does no work')
  const unrelated = 'manual.rer'
  await writeFile(join(directory, unrelated), 'keep this file', { mode: 0o600 })
  await backup(root, ['run'])
  const success = await status()
  const input = success.lastSuccess.file
  assert.notEqual(input, first.lastSuccess.file)
  const retained = [basename(input), unrelated].sort()
  assert.deepEqual((await readdir(directory)).sort(), retained, 'retention prunes only the earlier scheduled backup')
  assert.equal((await stat(input)).mode & 0o777, 0o600)
  const sealed = await readFile(input)
  assert.equal(sealed.subarray(0, 14).toString(), 'BEAM-BACKUP-1\n')
  assert.equal(sealed.includes(Buffer.from('beam_completions')), false)
  assert.equal(sealed.includes(Buffer.from(procedureV1)), false)

  // Reconfigure to make the next scheduled tick due, then deny destination
  // writes while leaving the last archive readable.
  await backup(root, config)
  await chmod(directory, 0o500)
  try {
    await backup(root, ['tick'], /Beam backup: EACCES/)
  } finally {
    await chmod(directory, 0o700)
  }
  const failure = await status()
  assert.deepEqual(failure.lastSuccess, success.lastSuccess)
  assert.equal(failure.lastFailure.stage, 'storage')
  assert.ok(failure.lastFailure.at >= failure.lastSuccess.at)
  assert.equal(failure.lastAttempt.outcome, 'failed')
  assert.match(await backup(root, ['status']), /Last successful backup: .+\nLast failure: .+storage/)
  assert.deepEqual(await readFile(input), sealed, 'the failed write leaves the previous archive intact')
  assert.deepEqual((await readdir(directory)).sort(), retained)
  await backup(root, ['pause'])
  await backup(root, ['tick'])
  assert.equal((await status()).nextDue, null)
  assert.deepEqual((await status()).lastFailure, failure.lastFailure)
  const tampered = join(directory, 'tampered.rer')
  sealed[sealed.length - 1] ^= 1
  await writeFile(tampered, sealed, { mode: 0o600 })
  return { input, key, wrongKey, tampered }
}

export async function restoreJourney({ root, target, port }) {
  // An archive in public/ would ship with the deployed assets: export refuses to
  // write there, and a build refuses one copied there by hand.
  await command(root, ['export', '--output', 'public/exposed.rer'], { refuse: true })
  await command(root, ['export', '--output', 'exports/journey.rer'])
  await copyFile(join(root, 'exports/journey.rer'), join(root, 'public/exposed.rer'))
  await command(root, ['build'], { refuse: true })
  await rm(join(root, 'public/exposed.rer'))
  const before = await archive(join(root, 'exports/journey.rer'))
  const header = before[0]
  assert.ok(header.tables.some(table => table.name === 'beam_completions'))
  assert.ok(header.excludedTables.includes('oa_sessions'), 'sessions never leave the installation')
  assert.ok(header.objects.length > 0, 'stored source files are in the archive')
  const rows = table => items(before).filter(item => item.kind === 'row' && item.table === table).map(item => item.row)
  assert.equal(rows('beam_courses').length, 2)
  assert.equal(rows('beam_completions').length, 2)
  assert.equal(rows('beam_certificates').length, 2)

  const { input, key: backupKey, wrongKey, tampered } = await scheduledArchive(root, dirname(target))
  const clone = spawn('git', ['clone', '--quiet', '--no-local', root, target], { stdio: 'ignore' })
  assert.equal(await new Promise(resolve => clone.once('exit', resolve)), 0, 'fresh target clone')
  await command(target, ['install'])
  await mkdir(join(target, 'exports'), { recursive: true })
  await copyFile(join(root, 'exports/journey.rer'), join(target, 'exports/journey.rer'))
  const corrupt = (await readFile(join(target, 'exports/journey.rer'), 'utf8')).replace('"kind":"part"', '"kind":"bad"')
  await writeFile(join(target, 'exports/corrupt.rer'), corrupt, { mode: 0o600 })
  await command(target, ['import', '--input', 'exports/corrupt.rer', '--yes'], { refuse: true })
  const restore = (file, key, refusal) => backup(target, ['restore', '--input', file, '--key', key, '--yes'], refusal)
  await restore(input, wrongKey, /Backup authentication failed/)
  await restore(tampered, backupKey, /Backup authentication failed/)
  await restore(input, backupKey)
  assert.equal(JSON.parse(await backup(target, ['status', '--json'])).enabled, false, 'restore leaves the host schedule paused')
  await restore(input, backupKey, /rer import failed/)
  await command(target, ['import', '--input', 'exports/journey.rer', '--yes'], { refuse: true })
  await command(target, ['export', '--output', 'exports/restored.rer'])
  assert.deepEqual(items(await archive(join(target, 'exports/restored.rer'))), items(before), 'every portable row and file chunk survives an empty-target restore')

  const answers = join(target, 'exports/answers.json')
  await writeFile(answers, JSON.stringify({ OWNER_EMAIL: 'owner@example.test' }), { mode: 0o600 })
  await command(target, ['setup', '--answers', 'exports/answers.json', '--non-interactive', '--port', String(port)])
  const server = await serving(target, 'dev', port)
  const origin = `http://127.0.0.1:${port}`
  try {
    const key = await devKey(target)
    const owner = await enter(origin, key, 'owner')
    assert.equal(owner.status, 303)
    const cookie = owner.cookie
    // First-run confirmation belongs to the installation, not the archive: the new owner confirms it again.
    const confirmed = await fetch(`${origin}/setup`, { method: 'POST', redirect: 'manual', headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' }, body: 'confirm=yes' })
    assert.equal(confirmed.status, 303)
    const get = async path => { const response = await fetch(`${origin}/api/beam/${path}`, { headers: { cookie } }); assert.equal(response.status, 200, path); return response.json() }
    const sources = await get('sources')
    for (const source of sources) {
      const response = await fetch(`${origin}/app/files/source/${source.versions[0].id}?download=1`, { headers: { cookie } })
      assert.equal(response.status, 200)
      const bytes = Buffer.from(await response.arrayBuffer())
      assert.equal(createHash('sha256').update(bytes).digest('hex'), createHash('sha256').update(procedureV1).digest('hex'))
    }
    const learners = (await get('people')).members.filter(member => member.email.endsWith('@dev.localhost'))
    let certificates = 0
    for (const learner of learners) for (const completion of (await get(`records/${learner.id}`)).completions) {
      assert.equal((await get(`certificates/${completion.certificate}`)).issuer, 'Harbour Physio')
      certificates++
    }
    assert.equal(certificates, 2)
    // Archives carry no sign-in accounts. Restoring a learner's access sends them an ordinary invitation;
    // accepting it needs ordinary mail proof in production or this checkout's privileged local key.
    const learner = learners.find(member => member.email.startsWith('learner@'))
    const restore = new URLSearchParams({ returnTo: '/app/people', member: learner.id, status: 'active' })
    const restored = await fetch(`${origin}/app/do/person.access`, { method: 'POST', redirect: 'manual', headers: { cookie, origin, 'content-type': 'application/x-www-form-urlencoded' }, body: restore })
    assert.equal(restored.status, 303)
    assert.equal(new URL(restored.headers.get('location'), origin).searchParams.get('error'), null, 'restoring access is accepted')
    const invited = (await get('people')).members.find(member => member.id === learner.id)
    assert.equal(invited.status, 'invited', 'restoring access creates an invitation, not an active account')
    const unkeyed = await fetch(`${origin}/auth/dev/enter?as=learner`, { redirect: 'manual' })
    assert.equal(unkeyed.status, 404, 'the invitation cannot be accepted without the local key')
    // Base's keyed local door consumes the live invitation, just as the local
    // sign-in screen does. It does not require a mailbox in local development.
    const accepted = await enter(origin, key, 'learner')
    assert.equal(accepted.status, 303, 'the local key accepts the owner-issued invitation')
    assert.equal((await get('people')).members.find(member => member.id === learner.id).status, 'active')
    const record = await fetch(`${origin}/api/beam/records/me`, { headers: { cookie: accepted.cookie } })
    assert.equal(record.status, 200)
    assert.equal((await record.json()).completions.length, 1, 'the new sign-in reaches the restored learning history')
  } finally {
    await server.stop()
  }
  console.log('BEAM-16 / OPS-004 passed: failed scheduled write preserves the previous encrypted backup, empty-clone restore preserves portable rows and file bytes, and the owner can re-invite a restored learner')
}
