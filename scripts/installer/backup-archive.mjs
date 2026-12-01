import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { link, lstat, mkdtemp, open, realpath, rm, statfs, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'

const rer = fileURLToPath(import.meta.resolve('@runeditrun/rer/internal/global/rer.mjs'))
const magic = Buffer.from('BEAM-BACKUP-1\n')
const nonceSize = 12
const tagSize = 16
const headerSize = magic.length + nonceSize
const noFollow = constants.O_NOFOLLOW

export function privatePath(root, value) {
  if (!value || value.split(sep).includes('..')) throw Error('Use a normalized path under exports/ or an absolute path outside this checkout.')
  const path = resolve(root, value)
  const within = relative(root, path)
  const outside = isAbsolute(within) || within === '..' || within.startsWith('..' + sep)
  if (!(outside ? isAbsolute(value) : within.startsWith('exports' + sep))) {
    throw Error('Use a normalized path under exports/ or an absolute path outside this checkout.')
  }
  return path
}

export async function ownerDirectory(path) {
  const status = await lstat(path)
  if (!status.isDirectory() || status.uid !== process.getuid() || status.mode & 0o077 || await realpath(path) !== path) {
    throw Error('Use a private owner-only directory without symlinks (mode 0700).')
  }
}

async function ownerFile(path) {
  await ownerDirectory(dirname(path))
  const entry = await lstat(path)
  if (!entry.isFile()) throw Error('Use a private regular file.')
  const file = await open(path, constants.O_RDONLY | noFollow | constants.O_NONBLOCK)
  try {
    const status = await file.stat()
    if (!status.isFile() || status.uid !== process.getuid() || status.mode & 0o077) throw Error('Use an owner-only file (mode 0600).')
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

export async function newKey(path) {
  await ownerDirectory(dirname(path))
  const file = await open(path, 'wx', 0o600)
  try {
    await file.writeFile(randomBytes(32))
    await file.sync()
  } finally {
    await file.close()
  }
  await syncDirectory(dirname(path))
}

export async function readKey(path) {
  const file = await ownerFile(path)
  try {
    if ((await file.stat()).size !== 32) throw Error('The backup key must contain exactly 32 bytes.')
    return await file.readFile()
  } finally {
    await file.close()
  }
}

export async function syncDirectory(path) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | noFollow)
  try { await directory.sync() } finally { await directory.close() }
}

// rer needs a seekable plaintext archive for its own verification. Keep it in
// RAM-backed owner-only staging, even when the destination is another volume.
async function withArchive(action) {
  const ram = '/dev/shm'
  if (process.platform !== 'linux' || (await statfs(ram).catch(() => null))?.type !== 0x1021994) {
    throw Error('Backups and recovery require Linux tmpfs at /dev/shm for private archive staging.')
  }
  const directory = await mkdtemp(join(ram, 'beam-backup-'))
  try {
    await action(join(directory, 'installation.rer'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function transfer(root, action, args) {
  // rer keeps its own private capture. Keep raw output out of scheduler mail
  // and the persisted backup status.
  const child = spawn(process.execPath, [rer, action, ...args], {
    cwd: root, env: { ...process.env, WRANGLER_SEND_METRICS: 'false' }, stdio: 'ignore',
  })
  const outcome = await new Promise(resolve => {
    child.once('error', error => resolve(error.code ?? 'launch error'))
    child.once('close', (code, signal) => resolve(signal ?? code))
  })
  if (outcome !== 0) throw Error(`rer ${action} failed (${outcome}). Check the local rer command log.`)
}

async function writeChunks(file, chunks) {
  for await (const chunk of chunks) {
    for (let offset = 0; offset < chunk.length;) offset += (await file.write(chunk, offset)).bytesWritten
  }
}

async function encrypt(input, output, key) {
  const temporary = join(dirname(output), `.${basename(output)}.${randomUUID()}.partial`)
  const file = await open(temporary, 'wx', 0o600)
  try {
    const header = Buffer.concat([magic, randomBytes(nonceSize)])
    const cipher = createCipheriv('aes-256-gcm', key, header.subarray(magic.length))
    cipher.setAAD(header)
    await file.writeFile(header)
    await pipeline(createReadStream(input), cipher, chunks => writeChunks(file, chunks))
    await file.writeFile(cipher.getAuthTag())
    await file.sync()
    await file.close()
    // Publish without superseding any existing archive. Only the completed,
    // synced file ever receives the recoverable name.
    await link(temporary, output)
    await syncDirectory(dirname(output))
  } finally {
    await file.close()
    await unlink(temporary)
  }
}

export async function exportBackup(root, output, key, beforeWrite) {
  await withArchive(async archive => {
    await transfer(root, 'export', ['--target', 'local', '--output', archive])
    await beforeWrite()
    await encrypt(archive, output, key)
  })
}

export async function restoreBackup(root, input, key, journal) {
  await withArchive(async archive => {
    const file = await ownerFile(input)
    try {
      const end = (await file.stat()).size - tagSize
      const header = Buffer.alloc(headerSize)
      const tag = Buffer.alloc(tagSize)
      if (end <= headerSize ||
          (await file.read(header, 0, headerSize, 0)).bytesRead !== headerSize ||
          (await file.read(tag, 0, tagSize, end)).bytesRead !== tagSize ||
          !header.subarray(0, magic.length).equals(magic)) throw Error('Invalid Beam encrypted backup format.')
      const decipher = createDecipheriv('aes-256-gcm', key, header.subarray(magic.length))
      decipher.setAAD(header)
      decipher.setAuthTag(tag)
      const clear = await open(archive, 'wx', 0o600)
      try {
        await pipeline(createReadStream(input, { fd: file.fd, start: headerSize, end: end - 1, autoClose: false }),
          decipher, chunks => writeChunks(clear, chunks))
      } catch (error) {
        if (error.code) throw error
        throw Error('Backup authentication failed. Check the key and archive integrity.')
      } finally {
        await clear.close()
      }
    } finally {
      await file.close()
    }
    // Do not open or migrate the restore target until the entire archive
    // authenticates. rer then applies its ordinary schema and empty-target checks.
    await transfer(root, 'import', ['--target', 'local', '--input', archive, '--yes', ...(journal ? ['--journal', journal] : [])])
  })
}
