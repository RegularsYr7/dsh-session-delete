# @rainybox/dsh-session-delete

Delete a DSH session for real. The "delete session" action in the DSH session list only removes
the row; the session leaves four footprints on disk. This plugin collects all four and **moves,
never shreds** them into a single restorable trash bundle, so `session_restore` can put every byte back.

It ships a host-side tool pair (`session_delete` / `session_restore`), a right-click entry in the
session list (red "Delete session"), and a confirmation dialog rendered on `shell.overlay`.

## Install

Install from npm, or straight from source:

```sh
npm i @rainybox/dsh-session-delete
# or from source:
git clone https://github.com/RegularsYr7/dsh-session-delete.git
cd dsh-session-delete
dsh plugin --profile desktop add link:$PWD
```

or add `"@rainybox/dsh-session-delete": "link:/absolute/path/to/dsh-session-delete"` to the dependencies of
`~/.dsh/profiles/desktop/package.json` (keep `link:`, not `file:` — `file:` is copied into a
frozen snapshot and later edits stop taking effect), add `@rainybox/dsh-session-delete` to `dsh.profile.bundles`,
then `pnpm install` and restart DSH. Client modules are only scanned when the registry is
constructed, so a new `dsh.client` declaration never appears on a hot reload.

Requires DSH `>=0.2.2-rc.1 <0.3.0-0` and Node `>=22.12.0`.

## TL;DR

- `session_delete { session_id, dry_run: false, confirm: true }` — plan first, then move.
- `session_restore { bundle }` or `{ session_id }` — move the bundle back where it came from.
- `dry_run` defaults to **true**; nothing touches disk until `confirm=true` as well.
- A live `session.lock` blocks the delete unless `force=true`.

The full behaviour reference (paths, HTTP routes, host rules, GUI details) follows in Chinese.

---

# @rainybox/dsh-session-delete（harness 侧实现）

DSH 的「删除会话」在 UI 上只是把会话从列表里拿掉，磁盘上还有四处落点。本插件把四处一起收口，
并且**只搬不删**：所有目标整体挪进一个回收集合包，`session_restore` 可原样搬回。

## 一次删除会动到什么

| 落点 | 路径 | 说明 |
| --- | --- | --- |
| 会话日志目录 | `$DSH_HOME/sessions/<workspace-slug>/session-<id>/` | `session.v4.jsonl.zstd` + `session.lock` |
| 投影缓存 | `$DSH_HOME/storages/**` 下以会话 id 命名的文件 | `session_projcache/sessions/session-<id>.json` 等 |
| 回滚快照 | `$DSH_HOME/rewind-snapshots/<session-id>/` | dsh-rewind-plugin 的 SnapshotStore 根目录 |
| 工作区注册表 | `$DSH_HOME/storages/workspace.json` | `workspaces[].sessionIds`、`global.archivedSessionIds`、`global.pinnedSessionIds` |

## 暴露给 harness 的工具

- `session_delete` — 参数：`session_id`（必填）、`dry_run`（默认 true）、`confirm`、`force`、`include_rewind`、`trash_dir`。
  默认只出计划；真删必须 `dry_run=false` + `confirm=true`；`session.lock` 存在时拒绝，除非 `force=true`。
- `session_restore` — 参数：`bundle` 或 `session_id`（+ `trash_dir`、`overwrite`）。

## GUI（浏览器半边）

`client.js` 给会话右键菜单加一条红色「删除会话 / Delete session」（`order: 700`，`separatorBefore` + `afterContent`），
点开是 `shell.overlay` 上的确认框「删除对话 / 相关信息将移入回收站」+ 取消/删除两键。不做 dry-run、
不摊计数、不因 `session.lock` 二次确认：点「删除」即按 `{dryRun:false, confirm:true, force:true}`
提交 `api/session.delete`，成功后对话框就地关闭。

删的是**当前对话**时，主视图要跟着离开 —— 这是 `planDeparture` / `depart` 负责的部分：

1. 提交前先拍现场 `planDeparture(ctx, sessionId)`：`wasMain`（`retainInfo().retainedBy.mainView > 0`
   或列表行上的同名字段）、`workspaceId`（`workspaces.list` 里 `sessionIds` 含该会话的那条），
   `successor`（同工作区的下一条会话，跳过被删的与 `archivedSessionIds` 里的）
2. 成功后 `depart(ctx, plan)`：等 `sessions.refresh()` 落定 → `uiWorkspace.openSession(successor)`；
   没有兄弟会话就 `uiWorkspace.startSession(workspaceId)` 在同工作区开一条 blank；
   `uiWorkspace` 缺席时最后退到 `layout.selectPanel(null)`
3. 删的不是当前对话时只补一次 `sessions.refresh()`（清掉侧栏幽灵行）

根因：宿主删除只把会话标 `removed` 并从 store 摘掉、推 `api-session/removed`，而「哪条会话是主视图」
在 `uiWorkspace` 的私有 selection store（`dsh.sessions.current`）+ `retainedBy.mainView` 里，
删除路径根本不通知它（只有归档走 `clearArchivedCurrent`）——所以必须插件自己调 `uiWorkspace`。

四条宿主规则（踩过才知道）：

1. `package.json` 必须有 `exports["./client"]`，否则宿主抛
   `client-modules: <pkg> declares dsh.client but exports no "./client" bundle`
2. `dsh.client.platform` 必须是 `"web"`，其它值直接返回 `null`、不挂载
3. `ClientModuleRegistry` 只在**构造期**扫一遍 loader entries，之后靠 `internal/plugin` 事件增量 flush，
   没有 rescan —— 新增/修改 `dsh.client` **声明**（`platform`/`inject`/`exports["./client"]`）必须重启 DSH 才进模块图
4. 只改 `client.js` **内容**不用重启：随包发布的 `@deepseek-ai/dsh-client-hmr` 以默认 500ms 轮询每个
   graph 行的 bundle 的 mtime/ctime/size，变化后推向浏览器并原地重执行插件（React state 丢失，会话与工作区不丢）

HTTP 路由（浏览器侧用文档相对路径 `fetch('api/session.delete')`）：

| 路由 | 方法 | 用途 |
| --- | --- | --- |
| `/api/session.delete` | POST | body `{sessionId, dryRun, confirm, force}`，返回与 `session_delete` 同形 |
| `/api/session.restore` | POST | body `{bundle?, sessionId?, overwrite?}` |

两者都只对 owner Peer 可达（`ConnectionFetchRoute` 契约，其它 Peer 403）；`ToolArgsError` → 400，其余 → 500。

## 注册

```sh
dsh plugin --profile desktop add link:$PWD
```

或在 profile 的 `package.json` `dsh.profile.bundles` 里加上 `@rainybox/dsh-session-delete` 后 `pnpm install`。

**用 `link:` 不要用 `file:`** —— `file:` 会被 pnpm 复制成冻结副本，之后改 `client.js` / `src/index.js` 都不生效。
