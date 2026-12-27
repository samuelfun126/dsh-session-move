#!/usr/bin/env node
'use strict'

const fs = require('node:fs')
const path = require('node:path')
const lib = require('./lib.cjs')

const parentPid = Number(process.argv[2])
const home = process.argv[3] || lib.dshHome()
const paths = lib.queuePaths(home)

function log(message) {
  try {
    fs.mkdirSync(path.dirname(paths.log), { recursive: true })
    fs.appendFileSync(paths.log, `${new Date().toISOString()} [worker ${process.pid}] ${message}\n`)
  } catch {}
}

async function acquireLock() {
  const deadline = Date.now() + 60_000
  for (;;) {
    try {
      const fd = fs.openSync(paths.lock, 'wx')
      try { fs.writeSync(fd, String(process.pid)) } finally { fs.closeSync(fd) }
      return true
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      let holder = 0
      try { holder = Number(fs.readFileSync(paths.lock, 'utf8').trim()) } catch {}
      if (!lib.isAlive(holder)) {
        try { fs.unlinkSync(paths.lock) } catch {}
        continue
      }
      if (Date.now() > deadline) return false
      await lib.sleep(100)
    }
  }
}

function releaseLock() {
  try {
    const holder = Number(fs.readFileSync(paths.lock, 'utf8').trim())
    if (holder === process.pid) fs.unlinkSync(paths.lock)
  } catch {}
}

function pendingJobs() {
  if (!fs.existsSync(paths.pending)) return []
  return fs.readdirSync(paths.pending).filter(name => name.endsWith('.json')).sort()
}

async function main() {
  fs.mkdirSync(paths.pending, { recursive: true })
  fs.mkdirSync(paths.done, { recursive: true })
  if (Number.isInteger(parentPid) && parentPid > 0) await lib.waitForExit(parentPid)
  if (!await acquireLock()) return
  try {
    for (;;) {
      const names = pendingJobs()
      let processed = false
      for (const name of names) {
        const jobPath = path.join(paths.pending, name)
        let job
        try {
          job = JSON.parse(fs.readFileSync(jobPath, 'utf8'))
        } catch (error) {
          log(`invalid job ${name}: ${String(error)}`)
          try {
            const done = lib.writeDone(home, { sessionId: name.replace(/\.json$/, ''), workspaceId: '' }, {
              ok: false,
              error: `invalid migration job: ${String(error)}`,
            })
            log(`wrote failed result ${done}`)
          } catch (writeError) {
            log(`failed to record invalid job result: ${String(writeError)}`)
          }
          try { fs.unlinkSync(jobPath) } catch {}
          processed = true
          continue
        }
        if (lib.isAlive(Number(job.sourcePid))) continue
        try {
          const result = lib.runMigration(job, home)
          const done = lib.writeDone(home, job, result)
          log(`moved ${job.sessionId} -> ${job.toCwd}; result ${done}`)
        } catch (error) {
          log(`migration failed for ${job.sessionId}: ${error?.stack || String(error)}`)
          try {
            lib.writeDone(home, job, {
              ok: false,
              error: String(error?.message || error),
              backupDir: error?.backupDir,
            })
          } catch (writeError) {
            log(`failed to record failed result: ${String(writeError)}`)
          }
        }
        try {
          fs.unlinkSync(jobPath)
        } catch (unlinkError) {
          log(`failed to remove pending job ${jobPath}: ${String(unlinkError)}`)
        }
        processed = true
      }
      if (!processed) break
    }
  } finally {
    releaseLock()
  }
}

main().catch(error => {
  log(`worker failed: ${error?.stack || String(error)}`)
  process.exitCode = 1
})
