'use strict'

const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const os = require('node:os')

const LOG_RE = /^session(?:\.v(\d+))?\.jsonl(\.zstd)?$/

function dshHome(env = process.env) {
  return env.DSH_HOME || path.join(os.homedir(), '.dsh')
}

function encodeSegment(raw) {
  if (raw.length === 0) throw new Error('cannot encode an empty path segment')
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0')
  }
  return out
}

function projectKey(cwd) {
  if (cwd.length === 0) throw new Error('cannot encode an empty project path')
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i++) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0')
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

function sessionDirFor(sessionsRoot, cwd, sessionId) {
  return path.join(
    sessionsRoot,
    cwd === undefined || cwd === null ? '_no-cwd' : projectKey(cwd),
    encodeSegment(sessionId),
  )
}

function findSessionDirs(sessionsRoot, sessionId) {
  if (!fs.existsSync(sessionsRoot)) return []
  const found = []
  for (const project of fs.readdirSync(sessionsRoot)) {
    const candidate = path.join(sessionsRoot, project, encodeSegment(sessionId))
    try {
      if (fs.statSync(candidate).isDirectory()) found.push(candidate)
    } catch {}
  }
  return found
}

function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4 || buffer.readUInt32LE(offset) !== 0xFD2FB528) {
      throw new Error('invalid Zstandard frame magic at ' + start)
    }
    offset += 4
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) throw new Error('reserved frame-header bit at ' + (offset - 1))
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) throw new Error('torn frame header at ' + start)
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) throw new Error('torn frame at ' + start)
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 0x03
      const blockSize = blockHeader >>> 3
      if (blockType === 0x03) throw new Error('reserved block type at ' + (offset - 3))
      const payloadBytes = blockType === 0x01 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) throw new Error('torn frame at ' + start)
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) throw new Error('torn frame checksum at ' + start)
      offset += 4
    }
    frames.push({ start, end: offset })
  }
  return frames
}

function readHeader(buffer, name) {
  let line
  if (name.endsWith('.zstd')) {
    const frames = scanZstdFrames(buffer)
    if (frames.length === 0) throw new Error('empty Zstandard log ' + name)
    const first = zlib.zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end))
    if (first.length === 0 || first.indexOf(0x0A) !== first.length - 1) {
      throw new Error('first Zstandard frame is not exactly one header line in ' + name)
    }
    line = first.subarray(0, first.length - 1).toString('utf8')
  } else {
    const nl = buffer.indexOf(0x0A)
    if (nl === -1) throw new Error('header-less log ' + name)
    line = buffer.subarray(0, nl).toString('utf8')
  }
  return JSON.parse(line)
}

function prepareLog(buffer, name, sessionId, fromCwd, toCwd) {
  const header = readHeader(buffer, name)
  if (header.type !== 'session') throw new Error('unexpected header type in ' + name)
  if (header.id !== sessionId) throw new Error('header id mismatch in ' + name)
  if (header.version !== 4) {
    throw new Error(`unsupported session format version ${String(header.version)} in ${name}; open the session once in DSH first`)
  }
  if ((header.cwd ?? null) !== (fromCwd ?? null)) {
    throw new Error(`header cwd changed since scheduling in ${name}`)
  }
  header.cwd = toCwd
  const newLine = JSON.stringify(header) + '\n'
  if (name.endsWith('.zstd')) {
    const frames = scanZstdFrames(buffer)
    const first = zlib.zstdDecompressSync(buffer.subarray(frames[0].start, frames[0].end))
    if (first.length === 0 || first.indexOf(0x0A) !== first.length - 1) {
      throw new Error('first Zstandard frame is not exactly one header line in ' + name)
    }
    const newFrame = zlib.zstdCompressSync(Buffer.from(newLine, 'utf8'), {
      params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
    })
    return Buffer.concat([newFrame, buffer.subarray(frames[0].end)])
  }
  const nl = buffer.indexOf(0x0A)
  return Buffer.concat([Buffer.from(newLine, 'utf8'), buffer.subarray(nl + 1)])
}

function allPlaintext(buffer, name) {
  if (!name.endsWith('.zstd')) return buffer.toString('utf8')
  const frames = scanZstdFrames(buffer)
  return Buffer.concat(frames.map(frame => zlib.zstdDecompressSync(buffer.subarray(frame.start, frame.end)))).toString('utf8')
}

function atomicWrite(target, data, mode) {
  const tmp = path.join(path.dirname(target), `.dsh-migrate-${process.pid}-${path.basename(target)}.tmp`)
  const fd = fs.openSync(tmp, 'w', mode ?? 0o600)
  try {
    fs.writeFileSync(fd, data)
    fs.fsyncSync(fd)
  } catch (error) {
    try { fs.closeSync(fd) } catch {}
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
  fs.closeSync(fd)
  fs.renameSync(tmp, target)
}

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function waitForExit(pid) {
  while (isAlive(pid)) await sleep(250)
}

function queuePaths(home = dshHome()) {
  const root = path.join(home, 'session-moves')
  return {
    root,
    pending: path.join(root, 'pending'),
    done: path.join(root, 'done'),
    lock: path.join(root, 'worker.lock'),
    log: path.join(root, 'worker.log'),
  }
}

function writeDone(home, job, result) {
  const q = queuePaths(home)
  fs.mkdirSync(q.done, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const file = path.join(q.done, `${stamp}-${job.sessionId}.json`)
  atomicWrite(file, JSON.stringify({
    ...job,
    ...result,
    completedAt: new Date().toISOString(),
  }, null, 2) + '\n', 0o600)
  return file
}

/**
 * Main directory of a workspace record: the legacy single-path form (store
 * version 2) or the default environment's first directory resource (version 3).
 */
function workspaceMainDirectory(store, record) {
  if (record === null || typeof record !== 'object') return undefined
  if (typeof record.path === 'string') return record.path
  const environments = store && store.tables && store.tables.environments
  if (environments === null || typeof environments !== 'object') return undefined
  const id = record.defaultEnvironmentId
  if (typeof id !== 'string' || id.length === 0) return undefined
  const environment = environments[id]
  const first = environment && Array.isArray(environment.resources) ? environment.resources[0] : undefined
  return first && typeof first.path === 'string' ? first.path : undefined
}

function runMigration(job, home = dshHome()) {
  if (typeof job?.sessionId !== 'string' || typeof job?.toCwd !== 'string' || typeof job?.workspaceId !== 'string') {
    throw new Error('invalid migration job')
  }
  const sessionId = job.sessionId
  const sessionsRoot = path.join(home, 'sessions')
  const wsPath = path.join(home, 'storages', 'workspace.json')
  const cachePath = path.join(home, 'storages', 'session_projcache', 'sessions', sessionId + '.json')

  const sourceDirs = findSessionDirs(sessionsRoot, sessionId)
  if (sourceDirs.length === 0) throw new Error(`session directory not found on disk for ${sessionId}`)
  if (sourceDirs.length > 1) throw new Error(`multiple session directories found for ${sessionId}`)
  const sourceDir = sourceDirs[0]

  const logNames = fs.readdirSync(sourceDir).filter(name => LOG_RE.test(name))
  if (logNames.length === 0) throw new Error(`no current session log found for ${sessionId}`)

  const originalBuffers = new Map()
  const originalText = new Map()
  const headers = []
  for (const name of logNames) {
    const buffer = fs.readFileSync(path.join(sourceDir, name))
    originalBuffers.set(name, buffer)
    originalText.set(name, allPlaintext(buffer, name))
    const header = readHeader(buffer, name)
    if (header.id !== sessionId) throw new Error(`header id mismatch in ${name}`)
    if (header.version !== 4) {
      throw new Error(`unsupported session format version ${String(header.version)} in ${name}; open the session once in DSH first`)
    }
    headers.push(header)
  }
  const fromCwd = headers[0].cwd ?? null
  for (const header of headers) {
    if ((header.cwd ?? null) !== fromCwd) throw new Error('session generations disagree on cwd')
  }
  if ((job.fromCwd ?? null) !== fromCwd) {
    throw new Error('session header cwd changed since the move was scheduled; run the command again')
  }
  const toCwd = job.toCwd
  const expectedSourceDir = sessionDirFor(sessionsRoot, fromCwd, sessionId)
  if (sourceDir !== expectedSourceDir) {
    throw new Error('session directory does not match its header cwd; open the session once in DSH first')
  }
  const destinationDir = sessionDirFor(sessionsRoot, toCwd, sessionId)
  const moved = fromCwd !== toCwd
  if (moved && fs.existsSync(destinationDir)) {
    throw new Error(`destination session directory already exists: ${destinationDir}`)
  }

  const prepared = new Map()
  if (moved) {
    for (const name of logNames) {
      prepared.set(name, prepareLog(originalBuffers.get(name), name, sessionId, fromCwd, toCwd))
    }
  }

  const wsRaw = fs.readFileSync(wsPath)
  const ws = JSON.parse(wsRaw.toString('utf8'))
  const target = ws.tables?.workspaces?.[job.workspaceId]
  if (!target) throw new Error(`target workspace '${job.workspaceId}' not found`)
  const targetDir = workspaceMainDirectory(ws, target)
  if (targetDir === undefined) throw new Error(`target workspace '${job.workspaceId}' has no main directory`)
  if (targetDir !== toCwd) throw new Error('target workspace path changed since the move was scheduled')

  let oldHolders = []
  for (const [id, record] of Object.entries(ws.tables.workspaces)) {
    if (record.sessionIds.includes(sessionId)) oldHolders.push({ id, title: record.title })
  }

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupDir = path.join(home, 'backups', `session-move-${sessionId}-${stamp}`)
  const backupSessionDir = path.join(backupDir, 'session-dir')
  fs.mkdirSync(backupDir, { recursive: true })
  fs.cpSync(sourceDir, backupSessionDir, { recursive: true, preserveTimestamps: true })
  fs.copyFileSync(wsPath, path.join(backupDir, 'workspace.json'))
  if (fs.existsSync(cachePath)) fs.copyFileSync(cachePath, path.join(backupDir, 'projection-cache.json'))
  fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify({
    sessionId,
    fromCwd,
    toCwd,
    workspaceId: job.workspaceId,
    sourceDir,
    destinationDir,
    scheduledAt: job.createdAt,
    createdAt: new Date().toISOString(),
  }, null, 2) + '\n')

  let wsChanged = false
  let cacheRemoved = false
  try {
    if (moved) {
      fs.mkdirSync(path.dirname(destinationDir), { recursive: true })
      try {
        fs.renameSync(sourceDir, destinationDir)
      } catch (error) {
        if (error?.code !== 'EXDEV') throw error
        fs.cpSync(sourceDir, destinationDir, { recursive: true, preserveTimestamps: true })
        fs.rmSync(sourceDir, { recursive: true, force: true })
      }
      for (const name of logNames) {
        const targetPath = path.join(destinationDir, name)
        const mode = fs.statSync(targetPath).mode & 0o777
        atomicWrite(targetPath, prepared.get(name), mode)
      }
    }

    const now = new Date().toISOString()
    for (const [id, record] of Object.entries(ws.tables.workspaces)) {
      if (id === job.workspaceId) {
        if (!record.sessionIds.includes(sessionId)) {
          record.sessionIds = [sessionId, ...record.sessionIds]
          record.updatedAt = now
          wsChanged = true
        }
      } else if (record.sessionIds.includes(sessionId)) {
        record.sessionIds = record.sessionIds.filter(value => value !== sessionId)
        record.updatedAt = now
        wsChanged = true
      }
    }
    if (wsChanged) {
      const wsMode = fs.statSync(wsPath).mode & 0o777
      atomicWrite(wsPath, JSON.stringify(ws, null, 2) + '\n', wsMode)
    }

    if (fs.existsSync(cachePath)) {
      fs.unlinkSync(cachePath)
      cacheRemoved = true
    }

    for (const name of logNames) {
      const newBuf = fs.readFileSync(path.join(destinationDir, name))
      const newText = allPlaintext(newBuf, name)
      const oldLines = originalText.get(name).split('\n')
      const newLines = newText.split('\n')
      if (oldLines.length !== newLines.length) throw new Error('line count changed in ' + name)
      const newHeader = JSON.parse(newLines[0])
      if (newHeader.id !== sessionId || newHeader.cwd !== toCwd) throw new Error('new header mismatch in ' + name)
      for (let i = 1; i < oldLines.length; i++) {
        if (oldLines[i] !== newLines[i]) throw new Error(`event line ${i + 1} changed in ${name}`)
      }
    }

    const dirsNow = findSessionDirs(sessionsRoot, sessionId)
    if (dirsNow.length !== 1 || dirsNow[0] !== destinationDir) {
      throw new Error('session directory verification failed')
    }
    if (moved && fs.existsSync(sourceDir)) throw new Error('source session directory still exists')

    const ws2 = JSON.parse(fs.readFileSync(wsPath, 'utf8'))
    const holders = Object.entries(ws2.tables.workspaces)
      .filter(([, record]) => record.sessionIds.includes(sessionId))
      .map(([id]) => id)
    if (holders.length !== 1 || holders[0] !== job.workspaceId) {
      throw new Error('workspace accounting verification failed: ' + holders.join(','))
    }
    if (!ws2.tables.workspaces[job.workspaceId].sessionIds.includes(sessionId)) {
      throw new Error('target workspace membership verification failed')
    }

    return {
      ok: true,
      sessionId,
      fromCwd,
      toCwd,
      workspaceId: job.workspaceId,
      workspaceTitle: target.title,
      previousWorkspaces: oldHolders,
      workspaceSessionIds: target.sessionIds,
      logFiles: logNames,
      eventsPreserved: true,
      destinationDir,
      backupDir,
      projectionCacheRemoved: cacheRemoved,
    }
  } catch (error) {
    try {
      if (moved) {
        if (fs.existsSync(destinationDir)) fs.rmSync(destinationDir, { recursive: true, force: true })
        if (!fs.existsSync(sourceDir)) {
          fs.cpSync(backupSessionDir, sourceDir, { recursive: true, preserveTimestamps: true })
        }
      }
      fs.copyFileSync(path.join(backupDir, 'workspace.json'), wsPath)
      if (cacheRemoved) {
        const cacheBackup = path.join(backupDir, 'projection-cache.json')
        if (fs.existsSync(cacheBackup)) fs.copyFileSync(cacheBackup, cachePath)
      }
    } catch (rollbackError) {
      error.rollbackError = String(rollbackError)
    }
    error.backupDir = backupDir
    throw error
  }
}

module.exports = {
  LOG_RE,
  dshHome,
  encodeSegment,
  projectKey,
  sessionDirFor,
  findSessionDirs,
  scanZstdFrames,
  readHeader,
  prepareLog,
  allPlaintext,
  atomicWrite,
  isAlive,
  sleep,
  waitForExit,
  queuePaths,
  writeDone,
  runMigration,
  workspaceMainDirectory,
}
