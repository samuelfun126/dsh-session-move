import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
const lib = require('./lib.cjs')
const WORKER_PATH = fileURLToPath(new URL('./worker.cjs', import.meta.url))

export const name = 'session-move'
export const inject = ['commands', 'workspaceRegistry', 'sessionQuery']

const USAGE = [
  '用法：/move-session <会话ID、唯一ID前缀或标题> [目标工作区]',
  '      /move-session --list',
  '      /move-session --cancel <会话>',
  '省略工作区时，移动到当前会话所在的工作区。',
  '迁移会在完全退出 DSH 后自动执行，重新打开 DeepSeek Harness 后生效。',
].join('\n')

function errorText(error) {
  return error instanceof Error ? error.message : String(error)
}

function parseTokens(input) {
  const tokens = []
  let current = ''
  let quote = null
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote !== null) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (quote !== null) throw new Error('参数中的引号没有闭合')
  if (current.length > 0) tokens.push(current)
  return tokens
}

function idMatches(id, token) {
  const bare = token.startsWith('session-') ? token : `session-${token}`
  return id === token || id === bare || id.startsWith(token) || id.startsWith(bare)
}

function isHiddenOrigin(record) {
  return record.header.origin === 'subagent' || record.header.origin === 'side'
}

async function resolveSession(ctx, token, signal) {
  const records = await ctx.sessionQuery.listSessions(signal)
  const blocked = records.find(record => isHiddenOrigin(record) && idMatches(record.header.id, token))
  if (blocked !== undefined) {
    throw new Error(`会话 ${blocked.header.id} 属于 subagent 或 side 对话，不能单独移动到工作区。`)
  }
  const usable = records.filter(record => !isHiddenOrigin(record))

  let matches = usable.filter(record => record.header.id === token || record.header.id === `session-${token}`)
  if (matches.length === 0) {
    matches = usable.filter(record => idMatches(record.header.id, token))
  }
  let titles = new Map()
  if (matches.length === 0) {
    let observations = []
    try {
      observations = await ctx.sessionQuery.readTitleSnapshots(usable.map(record => record.header.id), signal)
    } catch {
      observations = []
    }
    for (const observation of observations) {
      if (observation.status !== 'fulfilled') continue
      const title = observation.value.title?.title
      if (typeof title === 'string' && title.length > 0) titles.set(observation.sessionId, title)
    }
    const query = token.toLowerCase()
    matches = usable.filter(record => {
      const title = titles.get(record.header.id)
      return title !== undefined && title.toLowerCase().includes(query)
    })
  }

  if (matches.length === 0) {
    throw new Error(`找不到会话“${token}”。请使用完整的会话 ID、唯一 ID 前缀或标题片段。`)
  }
  if (matches.length > 1) {
    const lines = matches.slice(0, 8).map(record => `  ${record.header.id}  ${titles.get(record.header.id) ?? ''}`.trimEnd())
    throw new Error(`会话“${token}”匹配到多个对话，请使用更完整的 ID：\n${lines.join('\n')}`)
  }
  return matches[0]
}

function workspaceDirectory(ctx, workspace) {
  if (workspace === undefined || workspace === null) return ''
  // DSH 0.3.x: a workspace owned one directory as `path`.
  if (typeof workspace.path === 'string') return workspace.path
  // DSH 0.4.x: read the main directory of the workspace's default environment.
  const environments = ctx.workspaceRegistry?.environments
  if (environments !== undefined && typeof environments.mainDirectory === 'function') {
    try {
      const dir = environments.mainDirectory(workspace.defaultEnvironmentId)
      if (typeof dir === 'string' && dir.length > 0) return dir
    } catch {
      return ''
    }
  }
  return ''
}

function resolveWorkspace(workspaces, workspaceToken, currentWorkspace, directoryOf) {
  if (workspaceToken === undefined) {
    if (currentWorkspace === undefined) {
      throw new Error('当前会话不属于任何工作区，请显式指定目标工作区。')
    }
    return currentWorkspace
  }
  const query = workspaceToken
  const lower = query.toLowerCase()
  const dirOf = workspace => {
    const dir = typeof directoryOf === 'function' ? directoryOf(workspace) : workspace?.path
    return typeof dir === 'string' ? dir : ''
  }
  let matches = workspaces.filter(workspace => workspace.id === query)
  if (matches.length === 0) matches = workspaces.filter(workspace => dirOf(workspace) === query)
  if (matches.length === 0) matches = workspaces.filter(workspace => dirOf(workspace).toLowerCase() === lower)
  if (matches.length === 0) matches = workspaces.filter(workspace => workspace.title.toLowerCase() === lower)
  if (matches.length === 0) matches = workspaces.filter(workspace => workspace.title.toLowerCase().startsWith(lower))
  if (matches.length === 0) {
    matches = workspaces.filter(workspace =>
      workspace.title.toLowerCase().includes(lower) || dirOf(workspace).toLowerCase().includes(lower))
  }
  if (matches.length === 0) {
    const names = workspaces.map(workspace => `${workspace.title}（${dirOf(workspace) || '无目录'}）`).join('、')
    throw new Error(`找不到工作区“${query}”。可用工作区：${names || '（无）'}`)
  }
  if (matches.length > 1) {
    const names = matches.map(workspace => `${workspace.title}（${dirOf(workspace) || '无目录'}）`).join('、')
    throw new Error(`工作区“${query}”匹配到多个结果：${names}。请使用更完整的名称或路径。`)
  }
  return matches[0]
}

function readJobFiles(dir) {
  if (!fs.existsSync(dir)) return []
  const result = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    try {
      const file = path.join(dir, name)
      const job = JSON.parse(fs.readFileSync(file, 'utf8'))
      result.push({ ...job, file })
    } catch {}
  }
  return result
}

function describeQueue(home) {
  const paths = lib.queuePaths(home)
  const pending = readJobFiles(paths.pending)
    .sort((left, right) => String(left.createdAt).localeCompare(String(right.createdAt)))
  const done = readJobFiles(paths.done)
    .sort((left, right) => String(right.completedAt).localeCompare(String(left.completedAt)))
    .slice(0, 6)
  const lines = ['待执行的迁移：']
  if (pending.length === 0) lines.push('  （无）')
  for (const job of pending) {
    lines.push(`  - ${job.sessionId} → ${job.workspaceTitle ?? job.workspaceId}（排队于 ${job.createdAt}）`)
  }
  lines.push('最近结果：')
  if (done.length === 0) lines.push('  （无）')
  for (const job of done) {
    if (job.ok === true) {
      lines.push(`  - ✓ ${job.sessionId} → ${job.workspaceTitle ?? job.workspaceId}（完成于 ${job.completedAt}）`)
    } else {
      lines.push(`  - ✗ ${job.sessionId}：${job.error ?? '未知错误'}（${job.completedAt ?? '无时间'}）`)
    }
  }
  return lines.join('\n')
}

function spawnWorker(parentPid, home) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = error => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.removeListener('error', onError)
      if (error) reject(error)
      else {
        child.unref()
        resolve()
      }
    }
    const onError = error => finish(error)
    const child = spawn(process.execPath, [WORKER_PATH, String(parentPid), home], {
      detached: true,
      stdio: 'ignore',
      cwd: home,
      env: { ...process.env, DSH_HOME: home, ELECTRON_RUN_AS_NODE: '1' },
    })
    const timer = setTimeout(() => finish(), 1500)
    child.once('error', onError)
    child.once('spawn', () => finish())
  })
}

async function scheduleMove(ctx, agent, tokens, home) {
  if (tokens.length === 0) throw new Error('缺少会话参数。')
  const sessionToken = tokens[0]
  const workspaceToken = tokens.length > 1 ? tokens.slice(1).join(' ') : undefined
  const workspaces = ctx.workspaceRegistry.list()
  const directoryOf = workspace => workspaceDirectory(ctx, workspace)
  const currentWorkspace = workspaces.find(workspace => workspace.sessionIds.includes(agent.id))
  const target = resolveWorkspace(workspaces, workspaceToken, currentWorkspace, directoryOf)
  const targetDir = directoryOf(target)
  if (targetDir.length === 0) {
    throw new Error(`工作区“${target.title}”没有默认目录。`)
  }
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    throw new Error(`目标工作区目录不存在：${targetDir}`)
  }
  const record = await resolveSession(ctx, sessionToken, undefined)
  if (record.formatStatus !== undefined && record.formatStatus !== 'current') {
    throw new Error('该会话仍需要格式迁移，请先打开一次该会话，再执行移动。')
  }
  const sessionId = record.header.id
  const fromCwd = record.header.cwd ?? null
  const sessionsRoot = path.join(home, 'sessions')
  const dirs = lib.findSessionDirs(sessionsRoot, sessionId)
  if (dirs.length === 0) {
    throw new Error('该会话尚未写入磁盘，请先在该会话中发送一条消息后再移动。')
  }
  if (dirs.length > 1) {
    throw new Error('磁盘上存在多个同名会话目录，无法安全迁移。')
  }
  const expectedSource = lib.sessionDirFor(sessionsRoot, record.header.cwd, sessionId)
  if (dirs[0] !== expectedSource) {
    throw new Error('会话存储位置与头部 cwd 不一致，请先打开该会话再重试。')
  }
  if (target.sessionIds.includes(sessionId) && fromCwd === targetDir) {
    throw new Error(`会话已经位于工作区“${target.title}”中。`)
  }

  const paths = lib.queuePaths(home)
  fs.mkdirSync(paths.pending, { recursive: true })
  const jobPath = path.join(paths.pending, `${sessionId}.json`)
  if (fs.existsSync(jobPath)) {
    let pendingInfo = ''
    try {
      const pendingJob = JSON.parse(fs.readFileSync(jobPath, 'utf8'))
      pendingInfo = `（目标：${pendingJob.workspaceTitle ?? pendingJob.toCwd}）`
    } catch {}
    throw new Error(`该会话已有一个待执行的迁移${pendingInfo}；如需修改，请先 /move-session --cancel ${sessionId}`)
  }

  const job = {
    version: 1,
    sessionId,
    fromCwd,
    toCwd: targetDir,
    workspaceId: target.id,
    workspaceTitle: target.title,
    createdAt: new Date().toISOString(),
    sourcePid: process.pid,
  }
  lib.atomicWrite(jobPath, JSON.stringify(job, null, 2) + '\n', 0o600)
  try {
    await spawnWorker(process.pid, home)
  } catch (error) {
    try { fs.unlinkSync(jobPath) } catch {}
    throw new Error(`无法启动迁移 worker：${errorText(error)}`)
  }

  return {
    kind: 'success',
    text: [
      '已排队迁移：',
      `  会话：${sessionId}`,
      `  从：${fromCwd ?? '（无工作目录）'}`,
      `  到：${target.title}（${targetDir}）`,
      '',
      '迁移会在完全退出 DeepSeek Harness 后自动执行；请退出后重新打开。',
      '退出前不要继续在该会话中工作。迁移前会自动备份。',
    ].join('\n'),
  }
}

async function cancelMove(ctx, tokens, home) {
  if (tokens.length === 0) throw new Error('用法：/move-session --cancel <会话>')
  const record = await resolveSession(ctx, tokens.join(' '), undefined)
  const jobPath = path.join(lib.queuePaths(home).pending, `${record.header.id}.json`)
  if (!fs.existsSync(jobPath)) {
    throw new Error('该会话没有待执行的迁移。')
  }
  fs.unlinkSync(jobPath)
  return { kind: 'success', text: `已取消 ${record.header.id} 的待执行迁移。` }
}

async function handleCommand(ctx, invocation, home) {
  const input = invocation.rawInput.trim()
  if (input.length === 0 || input === 'help' || input === '--help') {
    const paths = lib.queuePaths(home)
    const pending = readJobFiles(paths.pending)
    return {
      kind: 'success',
      text: `${USAGE}\n\n当前待执行：${pending.length} 条。${pending.length > 0 ? `\n${describeQueue(home)}` : ''}`,
    }
  }
  if (input === '--list' || input === 'list') {
    return { kind: 'success', text: describeQueue(home) }
  }
  if (input === '--cancel' || input.startsWith('--cancel ') || input.startsWith('--cancel\t')) {
    const rest = input.slice('--cancel'.length).trim()
    try {
      return await cancelMove(ctx, rest.length === 0 ? [] : parseTokens(rest), home)
    } catch (error) {
      return { kind: 'error', text: errorText(error) }
    }
  }
  try {
    const tokens = parseTokens(input)
    return await scheduleMove(ctx, invocation.agent, tokens, home)
  } catch (error) {
    return { kind: 'error', text: errorText(error) }
  }
}

export function apply(ctx) {
  const home = lib.dshHome()
  ctx.effect(() => ctx.commands.register({
    name: 'move-session',
    description: 'Move a session to another workspace (移动会话到另一个工作区)',
    input: { hint: '<session-id-or-title> [workspace]' },
    handler: invocation => handleCommand(ctx, invocation, home),
  }), 'session-move: command')
}
