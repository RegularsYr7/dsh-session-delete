/**
 * @yanyuovo/dsh-session-delete — 会话真正删除（宿主半侧 / harness 插件实现）
 *
 * 与本地开发版 @yanyuovo/dsh-session-delete v1.0.0 对齐的能力：
 *   删除一次会话要同时清掉四处落点，缺一处就会在 UI 里留下"幽灵会话"或残留磁盘占用：
 *     1. 会话日志目录   $DSH_HOME/sessions/<workspace-slug>/session-<id>/   (session.v4.jsonl.zstd + session.lock)
 *     2. 投影缓存       $DSH_HOME/storages/session_projcache/sessions/session-<id>.json
 *     3. 回滚快照       $DSH_HOME/rewind-snapshots/<session-id>/            (dsh-rewind-plugin 的 SnapshotStore)
 *     4. 工作区注册表   $DSH_HOME/storages/workspace.json                   (workspaces[].sessionIds / archived / pinned)
 *
 * 安全边界：
 *   - 默认 dry_run=true，只报告不改盘；真正删除必须显式 confirm=true。
 *   - 只搬不删：所有目标整体挪进一个回收集合包（macOS ~/.Trash，回退 $DSH_HOME/trash），
 *     包内 manifest.json 记录每项的原始路径，session_restore 可原样搬回。
 *   - 会话目录里还有 session.lock（会话活着）时拒绝执行，除非 force=true。
 *   - session_id 严格校验，防目录穿越。
 *
 * @module @yanyuovo/dsh-session-delete
 */
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { ToolArgsError, defineTool } from '@deepseek-ai/dsh-tools'

/** Cordis 插件名（与包名一致，见 cordis.patch.yml；entry id 是树内标识，name 才是模块说明符）。 */
export const name = '@yanyuovo/dsh-session-delete'

/** 依赖的宿主服务：只需要工具注册表。 */
export const inject = ['tools']

const SESSION_ID_RE = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const TRASH_PREFIX = 'dsh-session-'

/** @returns {string} DSH 家目录（可用 DSH_HOME 覆盖）。 */
export function resolveDshHome() {
  return process.env.DSH_HOME ?? path.join(os.homedir(), '.dsh')
}

/**
 * 校验并归一化会话 id。
 * @param {unknown} value - 模型传入的值。
 * @returns {string} 合法 id。
 */
function requireSessionId(value) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new ToolArgsError(['session_id is required, e.g. session-45a8fbce-295a-4703-85c7-5d065e89e29c'])
  }
  const id = value.trim()
  if (!SESSION_ID_RE.test(id)) {
    throw new ToolArgsError([`session_id must look like session-<uuid v4>; got ${JSON.stringify(value)}`])
  }
  return id
}

/** @param {string} p - 路径。 @returns {Promise<boolean>} 是否存在。 */
async function exists(p) {
  try {
    await fsp.lstat(p)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT') return false
    throw error
  }
}

/**
 * 递归求一个路径的体积与文件数；符号链接只计一次，不跟随目录环。
 * @param {string} target - 文件或目录。
 * @returns {Promise<{bytes: number, files: number}>} 小计。
 */
async function measure(target) {
  const stat = await fsp.lstat(target)
  if (!stat.isDirectory()) return { bytes: stat.size, files: 1 }
  let bytes = 0
  let files = 0
  const queue = [target]
  while (queue.length > 0) {
    const dir = queue.pop()
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        queue.push(child)
        continue
      }
      try {
        const childStat = await fsp.lstat(child)
        bytes += childStat.size
        files += 1
      } catch {
        /* 读取期间消失的文件按 0 计 */
      }
    }
  }
  return { bytes, files }
}

/**
 * 找出会话日志目录（可能分布在多个 workspace slug 下）。
 * @param {string} home - DSH 家目录。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<string[]>} 命中的会话目录绝对路径。
 */
export async function findSessionDirs(home, sessionId) {
  const root = path.join(home, 'sessions')
  let slugs
  try {
    slugs = await fsp.readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const hits = []
  for (const slug of slugs) {
    if (!slug.isDirectory()) continue
    const candidate = path.join(root, slug.name, sessionId)
    if (await exists(candidate)) hits.push(candidate)
  }
  return hits
}

/**
 * 工作区注册表里引用该会话的位置。
 * @param {string} home - DSH 家目录。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<{registryPath: string, refs: Array<{scope: string, workspaceId?: string, title?: string, field: string}>}>} 引用清单。
 */
export async function inspectWorkspaceRegistry(home, sessionId) {
  const registryPath = path.join(home, 'storages', 'workspace.json')
  const refs = []
  let raw
  try {
    raw = await fsp.readFile(registryPath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { registryPath, refs }
    throw error
  }
  let doc
  try {
    doc = JSON.parse(raw)
  } catch {
    return { registryPath, refs, corrupt: true }
  }
  const workspaces = doc?.tables?.workspaces ?? {}
  for (const [workspaceId, workspace] of Object.entries(workspaces)) {
    const ids = Array.isArray(workspace?.sessionIds) ? workspace.sessionIds : []
    if (ids.includes(sessionId)) {
      refs.push({ scope: 'workspaces', workspaceId, title: workspace?.title, field: 'sessionIds' })
    }
  }
  for (const field of ['archivedSessionIds', 'pinnedSessionIds']) {
    const list = doc?.global?.[field]
    if (Array.isArray(list) && list.includes(sessionId)) {
      refs.push({ scope: 'global', field })
    }
  }
  return { registryPath, refs }
}

/**
 * storages 下按会话 id 命名的其它残留（投影缓存、查询缓存等）。
 * @param {string} home - DSH 家目录。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<string[]>} 命中文件绝对路径。
 */
async function findStorageResidue(home, sessionId) {
  const root = path.join(home, 'storages')
  const hits = []
  const queue = [root]
  while (queue.length > 0) {
    const dir = queue.pop()
    let entries
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        queue.push(child)
        continue
      }
      // workspace.json 由注册表流程单独处理，这里只收"以会话 id 命名"的残留
      if (entry.name.includes(sessionId)) hits.push(child)
    }
  }
  return hits
}

/**
 * 回滚快照目录（dsh-rewind-plugin 的 SnapshotStore 根：$DSH_HOME/rewind-snapshots）。
 * @param {string} home - DSH 家目录。
 * @param {string} sessionId - 会话 id。
 * @returns {Promise<string[]>} 命中目录。
 */
async function findRewindSnapshots(home, sessionId) {
  const candidate = path.join(home, 'rewind-snapshots', sessionId)
  return (await exists(candidate)) ? [candidate] : []
}

/**
 * 生成一次删除计划（只读）。
 * @param {string} home - DSH 家目录。
 * @param {string} sessionId - 会话 id。
 * @param {{includeRewind?: boolean}} options - 是否包含回滚快照。
 * @returns {Promise<object>} 计划。
 */
export async function planDeletion(home, sessionId, options = {}) {
  const sessionDirs = await findSessionDirs(home, sessionId)
  const residue = await findStorageResidue(home, sessionId)
  const rewind = options.includeRewind === false ? [] : await findRewindSnapshots(home, sessionId)
  const registry = await inspectWorkspaceRegistry(home, sessionId)
  const targets = [...sessionDirs, ...residue, ...rewind]
  const sizes = []
  let totalBytes = 0
  let totalFiles = 0
  for (const target of targets) {
    const size = await measure(target)
    sizes.push({ path: target, ...size })
    totalBytes += size.bytes
    totalFiles += size.files
  }
  const locks = []
  for (const dir of sessionDirs) {
    const lock = path.join(dir, 'session.lock')
    if (await exists(lock)) locks.push(lock)
  }
  return { sessionId, sessionDirs, residue, rewindSnapshots: rewind, registry, targets: sizes, totalBytes, totalFiles, locks }
}

/**
 * 回收站根：优先 ~/.Trash（同盘 rename 极快且可在 Finder 恢复），回退 $DSH_HOME/trash。
 * @param {string} home - DSH 家目录。
 * @returns {string} 回收站目录。
 */
function trashRoot(home) {
  const macTrash = path.join(os.homedir(), '.Trash')
  try {
    return fs.statSync(macTrash).isDirectory() ? macTrash : path.join(home, 'trash')
  } catch {
    return path.join(home, 'trash')
  }
}

/** @param {string} p - 路径。 @returns {Promise<string>} 父目录。 */
async function ensureDir(p) {
  await fsp.mkdir(p, { recursive: true })
  return p
}

/**
 * 执行删除：把计划里的每一项整体搬进一个回收集合包，并重写工作区注册表。
 * @param {string} home - DSH 家目录。
 * @param {object} plan - planDeletion 的结果。
 * @param {{trashDir?: string, stamp?: string}} options - 回收站覆盖与时间戳。
 * @returns {Promise<object>} 执行结果。
 */
export async function applyDeletion(home, plan, options = {}) {
  const stamp = options.stamp ?? new Date().toISOString().replace(/[:.]/g, '-')
  const root = options.trashDir ?? trashRoot(home)
  const bundle = path.join(root, `${TRASH_PREFIX}${plan.sessionId}-${stamp}`)
  await ensureDir(path.join(bundle, 'payload'))
  const manifest = {
    kind: 'dsh-session-delete',
    version: 1,
    sessionId: plan.sessionId,
    deletedAt: new Date().toISOString(),
    home,
    entries: [],
  }
  const moved = []
  let freedBytes = 0
  let index = 0
  for (const target of plan.targets) {
    const payloadName = `${String(index).padStart(2, '0')}-${path.basename(target.path)}`
    const destination = path.join(bundle, 'payload', payloadName)
    try {
      await fsp.rename(target.path, destination)
    } catch (error) {
      if (error?.code !== 'EXDEV') {
        manifest.entries.push({ originalPath: target.path, payloadName, state: 'failed', error: String(error?.message ?? error) })
        continue
      }
      // 跨卷：退化为复制后删除
      await fsp.cp(target.path, destination, { recursive: true, force: true })
      await fsp.rm(target.path, { recursive: true, force: true })
    }
    manifest.entries.push({ originalPath: target.path, payloadName, state: 'moved', bytes: target.bytes, files: target.files })
    moved.push({ from: target.path, to: destination })
    freedBytes += target.bytes
    index += 1
  }

  // 工作区注册表：清掉 workspaces[].sessionIds 与 global 的 archived/pinned 引用
  const registryUpdate = { attempted: plan.registry.refs.length > 0, removed: 0, backup: null, error: null }
  if (plan.registry.refs.length > 0 && !plan.registry.corrupt) {
    try {
      const raw = await fsp.readFile(plan.registry.registryPath, 'utf8')
      const backup = `${plan.registry.registryPath}.bak-${stamp}`
      await fsp.writeFile(backup, raw, 'utf8')
      registryUpdate.backup = backup
      const doc = JSON.parse(raw)
      let removed = 0
      for (const workspace of Object.values(doc?.tables?.workspaces ?? {})) {
        if (!Array.isArray(workspace?.sessionIds)) continue
        const before = workspace.sessionIds.length
        workspace.sessionIds = workspace.sessionIds.filter((id) => id !== plan.sessionId)
        removed += before - workspace.sessionIds.length
      }
      for (const field of ['archivedSessionIds', 'pinnedSessionIds']) {
        const list = doc?.global?.[field]
        if (!Array.isArray(list)) continue
        const before = list.length
        doc.global[field] = list.filter((id) => id !== plan.sessionId)
        removed += before - doc.global[field].length
      }
      const tmp = `${plan.registry.registryPath}.tmp-${randomBytes(4).toString('hex')}`
      await fsp.writeFile(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8')
      await fsp.rename(tmp, plan.registry.registryPath)
      registryUpdate.removed = removed
      manifest.registryBackup = backup
      manifest.registryRemoved = removed
    } catch (error) {
      registryUpdate.error = String(error?.message ?? error)
    }
  }

  await fsp.writeFile(path.join(bundle, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return { bundle, moved, freedBytes, registryUpdate, manifest }
}

/**
 * 从回收集合包恢复。
 * @param {string} bundle - 集合包目录（~/.Trash/dsh-session-<id>-<stamp>）。
 * @param {{overwrite?: boolean}} options - 原路径已存在时是否覆盖。
 * @returns {Promise<object>} 恢复结果。
 */
export async function restoreBundle(bundle, options = {}) {
  const manifestPath = path.join(bundle, 'manifest.json')
  const manifest = JSON.parse(await fsp.readFile(manifestPath, 'utf8'))
  if (manifest.kind !== 'dsh-session-delete') {
    throw new ToolArgsError([`${bundle} is not a dsh-session-delete collection bundle`])
  }
  const restored = []
  const skipped = []
  for (const entry of manifest.entries ?? []) {
    if (entry.state !== 'moved') continue
    const source = path.join(bundle, 'payload', entry.payloadName)
    if (!(await exists(source))) {
      skipped.push({ path: entry.originalPath, reason: 'payload missing' })
      continue
    }
    if ((await exists(entry.originalPath)) && options.overwrite !== true) {
      skipped.push({ path: entry.originalPath, reason: 'target exists (pass overwrite=true)' })
      continue
    }
    await ensureDir(path.dirname(entry.originalPath))
    await fsp.rename(source, entry.originalPath)
    restored.push(entry.originalPath)
  }
  // 注册表按备份整体回滚（会话引用是幂等的：恢复时只补回，不去重其它会话）
  let registryRestored = null
  if (manifest.registryBackup && (await exists(manifest.registryBackup))) {
    const registryPath = path.join(manifest.home, 'storages', 'workspace.json')
    const raw = await fsp.readFile(manifest.registryBackup, 'utf8')
    const current = JSON.parse(await fsp.readFile(registryPath, 'utf8').catch(() => '{}'))
    const backup = JSON.parse(raw)
    // 合并：把备份里该会话的引用补回当前注册表，保留当前其它改动
    for (const [workspaceId, workspace] of Object.entries(backup?.tables?.workspaces ?? {})) {
      const target = current?.tables?.workspaces?.[workspaceId]
      if (!target) continue
      const wanted = (workspace?.sessionIds ?? []).filter((id) => id === manifest.sessionId)
      target.sessionIds = Array.from(new Set([...(target.sessionIds ?? []), ...wanted]))
    }
    for (const field of ['archivedSessionIds', 'pinnedSessionIds']) {
      const wanted = (backup?.global?.[field] ?? []).filter((id) => id === manifest.sessionId)
      if (wanted.length === 0) continue
      current.global[field] = Array.from(new Set([...(current.global?.[field] ?? []), ...wanted]))
    }
    const tmp = `${registryPath}.tmp-${randomBytes(4).toString('hex')}`
    await fsp.writeFile(tmp, JSON.stringify(current, null, 2) + '\n', 'utf8')
    await fsp.rename(tmp, registryPath)
    registryRestored = manifest.sessionId
  }
  return { sessionId: manifest.sessionId, restored, skipped, registryRestored }
}

/**
 * 把会话从宿主内存里真正摘掉。
 *
 * 为什么要这一层：会话列表（`session.list`）是 **磁盘 ∪ 内存 live store** 的并集
 * （dsh-session-query 的 SessionCorpus.listSessions）。只搬磁盘文件，活着的会话仍然
 * 在 `sessions` 服务的 `store` 里，`list` 就继续返回它，前端 `refresh()` 反而把它
 * 又合并回 sidebar —— 这就是"提示删除成功、列表还在"的根因。
 *
 * 正规路径是 `AgentHandle.dispose()`，但 handle 只属于创建方，插件拿不到；
 * 退而求其次直接取 registry entry 上的一次性 detach 闭包：它会从 store 删除条目
 * 并派发 `session/disposed`，宿主据此 `emit('api-session/removed')`，前端掉行。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - 任意可用上下文。
 * @param {string} sessionId - 目标会话 id。
 * @returns {{released: boolean, sources: string[], disposed: boolean}} 释放结果。
 */
function releaseLiveSession(ctx, sessionId) {
  const sources = []
  let disposed = false
  const seen = new Set()
  // 先摘会话、再摘 Agent：反过来 agent/disposed 会在会话还在 store 里时
  // 触发 publishAgentAvailability 把会话重新 emit 成 added（多一次抖动）。
  for (const serviceName of ['sessions', 'agents']) {
    let service
    try {
      service = ctx.get(serviceName)
    } catch {
      service = undefined
    }
    if (service === undefined || service === null) continue
    const store = service.store
    if (!(store instanceof Map)) continue
    const entry = store.get(sessionId)
    if (entry === undefined || entry === null || typeof entry !== 'object') continue
    if (seen.has(entry)) continue
    seen.add(entry)
    const wasAnnounced = entry.announcement === 'complete' || entry.announced === true
    // entry.detach 是 enter() 返回的一次性闭包；没有它就直接走 detachEntered。
    if (typeof entry.detach === 'function') {
      try {
        entry.detach()
      } catch {
        /* 摘除失败就继续往下兜底 */
      }
    }
    // detach 在 announcement === 'dispatching' 或 appending 时只打 detachRequested 标记，
    // 条目还留在 store 里。这种情况下强制走 detachEntered，保证真的摘掉。
    if (store.get(sessionId) !== undefined) {
      if (typeof service.detachEntered === 'function') {
        try {
          service.detachEntered(entry)
        } catch {
          /* 同上 */
        }
      }
    }
    if (store.get(sessionId) !== undefined) {
      store.delete(sessionId)
      sources.push(`${serviceName}:store.delete`)
    } else {
      sources.push(serviceName)
    }
    if (wasAnnounced) disposed = true
  }
  const released = sources.length > 0
  // detachEntered 只在 announcement !== 'pending' 时派发 session/disposed；
  // 没派发到就自己补一发，确保前端收到 removed 帧。
  if (released && !disposed) {
    try {
      ctx.emit('api-session/removed', sessionId)
    } catch {
      /* 宿主没有该事件通道时忽略 */
    }
  }
  return { released, sources, disposed }
}

/**
 * 删除一次会话的完整流程（工具与浏览器入口共用的唯一实现）。
 * @param {object} input - 语义化参数。
 * @param {string} input.sessionId - 目标会话 id。
 * @param {boolean} [input.dryRun] - true（默认）只报告。
 * @param {boolean} [input.confirm] - dryRun=false 时必须为 true。
 * @param {boolean} [input.force] - 忽略 session.lock。
 * @param {boolean} [input.includeRewind] - 是否包含回滚快照（默认 true）。
 * @param {string} [input.trashDir] - 回收站根覆盖。
 * @param {import('@deepseek-ai/cordis').Context} [hostCtx] - 宿主上下文，用于把会话从内存摘除。
 * @returns {Promise<object>} 与 session_delete 工具完全同形的结果。
 */
export async function deleteSession(input, hostCtx) {
  const sessionId = requireSessionId(input.sessionId)
  const dryRun = input.dryRun !== false
  const confirm = input.confirm === true
  const force = input.force === true
  if (!dryRun && !confirm) {
    throw new ToolArgsError(['refusing to delete without confirm=true (pass dry_run=false and confirm=true, or omit dry_run for a dry run)'])
  }
  if (typeof input.trashDir === 'string' && input.trashDir.length > 0 && !path.isAbsolute(input.trashDir)) {
    throw new ToolArgsError(['trash_dir must be an absolute path'])
  }
  const home = resolveDshHome()
  const plan = await planDeletion(home, sessionId, { includeRewind: input.includeRewind !== false })
  const warnings = []
  if (plan.registry.corrupt) warnings.push('workspace.json 无法解析，注册表未改动')
  if (plan.locks.length > 0 && !force) warnings.push(`会话仍持有锁（${plan.locks.join(', ')}），已拒绝删除；确认可强删请传 force=true`)
  const kindOf = (target) => {
    if (plan.sessionDirs.includes(target)) return 'session-dir'
    if (plan.rewindSnapshots.includes(target)) return 'rewind-snapshots'
    return 'storage-residue'
  }
  const targets = plan.targets.map((t) => ({
    path: t.path,
    kind: kindOf(t.path),
    bytes: t.bytes,
    files: t.files,
  }))
  if (dryRun) {
    return {
      sessionId,
      dryRun: true,
      deleted: false,
      targets,
      totalBytes: plan.totalBytes,
      totalFiles: plan.totalFiles,
      workspaceRefs: plan.registry.refs.length,
      locked: plan.locks.length > 0,
      registryUpdate: '',
      warnings,
    }
  }
  if (plan.locks.length > 0 && !force) {
    return {
      sessionId,
      dryRun: false,
      deleted: false,
      targets,
      totalBytes: plan.totalBytes,
      totalFiles: plan.totalFiles,
      workspaceRefs: plan.registry.refs.length,
      locked: true,
      registryUpdate: '',
      warnings,
    }
  }
  if (plan.targets.length === 0 && plan.registry.refs.length === 0) {
    warnings.push('没有找到任何该会话的落点（可能已删除或 id 不属于本机）')
    return {
      sessionId,
      dryRun: false,
      deleted: false,
      targets,
      totalBytes: 0,
      totalFiles: 0,
      workspaceRefs: 0,
      locked: false,
      registryUpdate: '',
      warnings,
    }
  }
  const result = await applyDeletion(home, plan, { trashDir: input.trashDir })
  if (result.registryUpdate.error) warnings.push(`工作区注册表回写失败：${result.registryUpdate.error}`)
  // 磁盘已搬走，最后一步是把会话从宿主内存里摘掉，否则列表仍然会把它列出来。
  let liveRelease = { released: false, sources: [], disposed: false }
  if (hostCtx !== undefined && hostCtx !== null) {
    try {
      liveRelease = releaseLiveSession(hostCtx, sessionId)
    } catch (error) {
      warnings.push(`宿主内存释放失败：${error?.message ?? error}`)
    }
    if (!liveRelease.released) warnings.push('宿主里没有这个会话的内存条目（可能已经不在运行）')
  } else {
    warnings.push('没有宿主上下文，未释放内存条目；列表可能在重启前仍然显示该会话')
  }
  return {
    sessionId,
    dryRun: false,
    deleted: true,
    targets,
    totalBytes: result.freedBytes,
    totalFiles: plan.totalFiles,
    workspaceRefs: plan.registry.refs.length,
    locked: false,
    trashBundle: result.bundle,
    registryUpdate: result.registryUpdate.attempted
      ? `移除 ${result.registryUpdate.removed} 处引用，备份 ${result.registryUpdate.backup ?? '-'}`
      : '无引用',
    liveRelease,
    warnings,
  }
}

/**
 * 恢复一次会话的完整流程（工具与浏览器入口共用的唯一实现）。
 * @param {object} input - 语义化参数。
 * @param {string} [input.bundle] - 回收集合包绝对路径。
 * @param {string} [input.sessionId] - 未给 bundle 时按会话 id 找最新包。
 * @param {string} [input.trashDir] - 回收站根覆盖。
 * @param {boolean} [input.overwrite] - 覆盖已存在文件。
 * @returns {Promise<object>} 与 session_restore 工具完全同形的结果。
 */
export async function restoreSession(input) {
  if (typeof input.bundle === 'string' && input.bundle.length > 0 && !path.isAbsolute(input.bundle)) {
    throw new ToolArgsError(['bundle must be an absolute path'])
  }
  if (typeof input.overwrite === 'boolean' && input.overwrite && typeof input.bundle !== 'string') {
    throw new ToolArgsError(['overwrite=true requires an explicit bundle path'])
  }
  const home = resolveDshHome()
  let bundle = input.bundle
  if (typeof bundle !== 'string' || bundle.length === 0) {
    const sessionId = requireSessionId(input.sessionId)
    const root = input.trashDir ?? trashRoot(home)
    let entries = []
    try {
      entries = await fsp.readdir(root, { withFileTypes: true })
    } catch (error) {
      throw new ToolArgsError([`cannot read trash root ${root}: ${error?.message ?? error}`])
    }
    const candidates = entries
      .filter((e) => e.isDirectory() && e.name.startsWith(`${TRASH_PREFIX}${sessionId}-`))
      .map((e) => path.join(root, e.name))
      .sort()
    if (candidates.length === 0) {
      throw new ToolArgsError([`no dsh-session-delete bundle for ${sessionId} under ${root}`])
    }
    bundle = candidates[candidates.length - 1]
  }
  const result = await restoreBundle(bundle, { overwrite: input.overwrite === true })
  return {
    bundle,
    sessionId: result.sessionId,
    restored: result.restored,
    skipped: result.skipped,
    registryRestored: result.registryRestored ?? '',
  }
}

/** 浏览器侧删除路由的绝对路径（见 routes.js 的文档-相对形式）。 */
export const SESSION_DELETE_PATH = '/api/session.delete'
/** 浏览器侧恢复路由的绝对路径。 */
export const SESSION_RESTORE_PATH = '/api/session.restore'

/**
 * 把 JSON 请求体读成对象；空体视为 {}。
 * @param {Request} request - Fetch 请求。
 * @returns {Promise<object>} 解析后的对象。
 */
async function readJsonBody(request) {
  const text = await request.text()
  if (text.trim() === '') return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new ToolArgsError(['request body must be a JSON object'])
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ToolArgsError(['request body must be a JSON object'])
  }
  return parsed
}

/**
 * 把一个执行体包成 Fetch 路由处理函数：成功返回 200 + JSON，参数错误返回 400，其余 500。
 * @param {(body: object) => Promise<object>} run - 执行体。
 * @returns {(request: Request) => Promise<Response>} Fetch 处理函数。
 */
function jsonRoute(run) {
  return async (request) => {
    try {
      const body = await readJsonBody(request)
      const value = await run(body)
      return Response.json(value, { status: 200 })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const status = error instanceof ToolArgsError ? 400 : 500
      return Response.json({ error: message }, { status })
    }
  }
}

/**
 * 注册 session_delete / session_restore 两个工具，以及浏览器侧调用的两条 HTTP 路由。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 提供 tools（与可选 connection）服务的上下文。
 * @returns {void}
 */
export function apply(ctx) {
  // 客户端右键菜单「删除会话」走这两条 exact Fetch 路由；connection 缺失时只失去 UI 入口，
  // 工具仍然可用，所以放在可选的 inject 里而不是硬依赖。
  ctx.inject(['connection'], (child) => {
    const connection = Reflect.get(child, 'connection')
    if (!connection?.fetch?.register) return
    child.effect(() => connection.fetch.register({
      path: SESSION_DELETE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: jsonRoute((body) => deleteSession({
        sessionId: body.sessionId ?? body.session_id,
        dryRun: body.dryRun ?? body.dry_run,
        confirm: body.confirm,
        force: body.force,
        includeRewind: body.includeRewind ?? body.include_rewind,
        trashDir: body.trashDir ?? body.trash_dir,
      }, ctx)),
    }), '@yanyuovo/dsh-session-delete: delete route')
    child.effect(() => connection.fetch.register({
      path: SESSION_RESTORE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: jsonRoute((body) => restoreSession({
        bundle: body.bundle,
        sessionId: body.sessionId ?? body.session_id,
        trashDir: body.trashDir ?? body.trash_dir,
        overwrite: body.overwrite,
      })),
    }), '@yanyuovo/dsh-session-delete: restore route')
  })
  ctx.tools.register(
    defineTool({
      name: 'session_delete',
      description:
        'Delete one DSH session for real: move its log directory, projection-cache file, rewind snapshots and workspace-registry references into one restorable trash bundle. Defaults to a dry run (dry_run=true) that only reports what would move; pass dry_run=false AND confirm=true to actually move anything.',
      parameters: {
        session_id: {
          type: 'string',
          required: true,
          description: 'Target session id, e.g. session-45a8fbce-295a-4703-85c7-5d065e89e29c.',
        },
        dry_run: {
          type: 'boolean',
          description: 'true (default) = report only. false needs confirm=true.',
        },
        confirm: {
          type: 'boolean',
          description: 'Must be true together with dry_run=false; a bare dry_run=false is refused.',
        },
        force: {
          type: 'boolean',
          description: 'Delete even when session.lock exists (the session may still be open).',
        },
        include_rewind: {
          type: 'boolean',
          description: 'Include $DSH_HOME/rewind-snapshots/<session> (default true).',
        },
        trash_dir: {
          type: 'string',
          description: 'Override the trash root (default ~/.Trash, fallback $DSH_HOME/trash).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            sessionId: { type: 'string', required: true },
            dryRun: { type: 'boolean', required: true },
            deleted: { type: 'boolean', required: true },
            targets: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  path: { type: 'string', required: true },
                  kind: { type: 'string', required: true },
                  bytes: { type: 'number', required: true },
                  files: { type: 'number', required: true },
                },
              },
            },
            totalBytes: { type: 'number', required: true },
            totalFiles: { type: 'number', required: true },
            workspaceRefs: { type: 'number', required: true },
            locked: { type: 'boolean', required: true },
            trashBundle: { type: 'string' },
            registryUpdate: { type: 'string' },
            liveRelease: {
              type: 'object',
              additionalProperties: false,
              properties: {
                released: { type: 'boolean', required: true },
                sources: { type: 'array', required: true, items: { type: 'string' } },
                disposed: { type: 'boolean', required: true },
              },
            },
            warnings: { type: 'array', required: true, items: { type: 'string' } },
          },
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: [
              `session ${value.sessionId} · ${value.dryRun ? 'DRY-RUN（未改盘）' : value.deleted ? '已删除（可恢复）' : '未删除'}`,
              `目标 ${value.targets.length} 项 / ${value.totalFiles} 文件 / ${value.totalBytes} 字节`,
              ...value.targets.map((t) => `  - [${t.kind}] ${t.path} (${t.bytes} B)`),
              value.trashBundle ? `回收包：${value.trashBundle}` : '回收包：-',
              value.registryUpdate ? `工作区注册表：${value.registryUpdate}` : '工作区注册表：无改动',
              value.liveRelease
                ? `宿主内存：${value.liveRelease.released ? `已释放（${value.liveRelease.sources.join(', ')}）` : '无条目'}${value.liveRelease.disposed ? '，已派发 disposed' : ''}`
                : '宿主内存：未处理',
              ...value.warnings.map((w) => `注意：${w}`),
            ].join('\n'),
          },
        ],
      },
      async execute(args) {
        return deleteSession({
          sessionId: args.session_id,
          dryRun: args.dry_run,
          confirm: args.confirm,
          force: args.force,
          includeRewind: args.include_rewind,
          trashDir: args.trash_dir,
        }, ctx)
      },
    }),
  )

  ctx.tools.register(
    defineTool({
      name: 'session_restore',
      description:
        'Restore a session previously moved by session_delete: put every payload back at its original path and re-add the workspace-registry references. Pass the trash bundle path printed by session_delete (or just the session id to pick the newest bundle).',
      parameters: {
        bundle: {
          type: 'string',
          description: 'Collection bundle directory, e.g. ~/.Trash/dsh-session-<id>-<stamp>. Omit to search by session_id.',
        },
        session_id: {
          type: 'string',
          description: 'Session id; used to locate the newest matching bundle when bundle is omitted.',
        },
        trash_dir: {
          type: 'string',
          description: 'Override the trash root searched when bundle is omitted.',
        },
        overwrite: {
          type: 'boolean',
          description: 'Overwrite files that already exist at their original path (default false).',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            bundle: { type: 'string', required: true },
            sessionId: { type: 'string', required: true },
            restored: { type: 'array', required: true, items: { type: 'string' } },
            skipped: {
              type: 'array',
              required: true,
              items: {
                type: 'object',
                additionalProperties: false,
                properties: {
                  path: { type: 'string', required: true },
                  reason: { type: 'string', required: true },
                },
              },
            },
            registryRestored: { type: 'string' },
          },
        },
        render: (_args, value) => [
          {
            type: 'text',
            text: [
              `恢复 ${value.sessionId}：${value.restored.length} 项已搬回，${value.skipped.length} 项跳过`,
              ...value.restored.map((p) => `  + ${p}`),
              ...value.skipped.map((s) => `  ! ${s.path} (${s.reason})`),
              value.registryRestored ? `工作区注册表已补回 ${value.registryRestored} 的引用` : '工作区注册表：未改动',
            ].join('\n'),
          },
        ],
      },
      async execute(args) {
        return restoreSession({
          bundle: args.bundle,
          sessionId: args.session_id,
          trashDir: args.trash_dir,
          overwrite: args.overwrite,
        })
      },
    }),
  )
}
