/* @rainybox/dsh-session-delete — 浏览器半侧：会话右键菜单「删除会话」+ 二次确认对话框。
 *
 * 宿主半侧（lib/index.js）提供能力：POST /api/session.delete 与 /api/session.restore。
 * 这里只做 UI：菜单项 → 确认框（先 dry-run 列出将被搬走的落点）→ 真删 → 刷新会话列表。
 */
window.__ModuleLoader__.load({
  id: "@rainybox/dsh-session-delete",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require("react");
    const { createPortal } = require("react-dom");
    const h = React.createElement;

    const NAME = "@rainybox/dsh-session-delete";
    const NS = "sessionDelete";
    /** 浏览器侧走的文档-相对路由（宿主注册的是 /api/session.delete）。 */
    const DELETE_ROUTE = "api/session.delete";

    const DICT = {
      zh: {
        "menu.delete": "删除会话",
        "dialog.title": "删除会话",
        "dialog.intro": "把这次会话从磁盘上真正移走：会话日志、投影缓存、回滚快照、工作区注册表里的引用。",
        "dialog.body": "会话日志、投影缓存、回滚快照与工作区引用会一起移入回收站（{count} 项 / {files} 个文件 / {bytes}），可随时用「恢复会话」原样搬回。",
        "dialog.recoverable": "全部落点整体搬进回收站，可用「恢复会话」原样搬回。",
        "dialog.scanning": "正在统计将被移走的文件…",
        "dialog.targets": "将被移走 {count} 项 / {files} 个文件 / {bytes}",
        "dialog.locks": "会话仍持有锁（可能正在运行）：{locks}",
        "dialog.force": "仍要删除（强制）",
        "dialog.cancel": "取消",
        "dialog.confirm": "删除",
        "dialog.working": "删除中…",
        "dialog.failed": "删除失败：{reason}",
        "dialog.done": "已移入回收站：{bundle}",
        "dialog.empty": "没有找到该会话的落点（可能已删除，或 id 不属于本机）。",
        "dialog.noRefs": "工作区注册表：无引用",
      },
      en: {
        "menu.delete": "Delete session",
        "dialog.title": "Delete session",
        "dialog.intro": "Remove this session from disk for real: logs, projection cache, rewind snapshots and workspace-registry references.",
        "dialog.body": "Logs, projection cache, rewind snapshots and registry references move into the trash as one bundle ({count} item(s) / {files} file(s) / {bytes}); restore is always possible.",
        "dialog.recoverable": "Every payload moves into the trash as one bundle and can be restored verbatim.",
        "dialog.scanning": "Measuring what would move…",
        "dialog.targets": "{count} item(s) / {files} file(s) / {bytes} would move",
        "dialog.locks": "The session still holds a lock (it may be running): {locks}",
        "dialog.force": "Delete anyway (force)",
        "dialog.cancel": "Cancel",
        "dialog.confirm": "Delete",
        "dialog.working": "Deleting…",
        "dialog.failed": "Delete failed: {reason}",
        "dialog.done": "Moved to trash: {bundle}",
        "dialog.empty": "No payload found for this session (already deleted, or not from this machine).",
        "dialog.noRefs": "Workspace registry: no references",
      },
    };

    /** 极小的外部 store：右键菜单写入请求，overlay 里的对话框订阅它。 */
    function createStore(initial) {
      let value = initial;
      const listeners = new Set();
      return {
        get: () => value,
        set(next) {
          value = next;
          for (const listener of [...listeners]) listener();
        },
        subscribe(listener) {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      };
    }

    const store = createStore(null);

    /** 字节数变可读。 */
    function formatBytes(bytes) {
      if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
      const units = ["B", "KB", "MB", "GB", "TB"];
      let value = bytes;
      let unit = 0;
      while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
      }
      return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
    }

    /** 调一条宿主路由；非 2xx 抛带服务端 message 的 Error。 */
    async function post(route, body) {
      const response = await fetch(route, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        const reason = payload && typeof payload.error === "string" ? payload.error : `HTTP ${response.status}`;
        throw new Error(reason);
      }
      return payload ?? {};
    }

    const BACKDROP = {
      position: "fixed",
      inset: 0,
      zIndex: 2000,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      background: "rgba(0,0,0,0.42)",
      padding: "24px",
    };
    const CARD = {
      width: "min(420px, 100%)",
      maxHeight: "80vh",
      display: "flex",
      flexDirection: "column",
      gap: "12px",
      padding: "20px",
      borderRadius: "12px",
      background: "Canvas",
      color: "CanvasText",
      boxShadow: "0 18px 48px rgba(0,0,0,0.28)",
      font: "13px/1.5 system-ui, -apple-system, 'Segoe UI', sans-serif",
    };
    const MONO = {
      font: "11.5px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace",
      opacity: 0.82,
      wordBreak: "break-all",
    };

    /**
     * 确认对话框：挂载时先做一次 dry-run 让用户看清代价，确认后才真删。
     */
    function DeleteDialog({ t, sessions }) {
      const request = React.useSyncExternalStore(store.subscribe, store.get);
      const sessionId = request ? request.sessionId : null;
      const [phase, setPhase] = React.useState("idle");
      const [preview, setPreview] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [force, setForce] = React.useState(false);
      const busy = phase === "confirming";

      React.useEffect(() => {
        if (sessionId === null) return undefined;
        let cancelled = false;
        setPhase("scanning");
        setPreview(null);
        setError(null);
        setForce(false);
        post(DELETE_ROUTE, { sessionId, dryRun: true }).then((value) => {
          if (cancelled) return;
          setPreview(value);
          setPhase("ready");
        }).catch((reason) => {
          if (cancelled) return;
          setError(reason instanceof Error ? reason.message : String(reason));
          setPhase("ready");
        });
        return () => { cancelled = true; };
      }, [sessionId]);

      if (sessionId === null) return null;

      const close = () => {
        if (busy) return;
        store.set(null);
        setPreview(null);
        setError(null);
      };

      const confirm = () => {
        if (busy) return;
        setPhase("confirming");
        setError(null);
        post(DELETE_ROUTE, { sessionId, dryRun: false, confirm: true, force }).then((value) => {
          if (value && value.deleted) {
            // 宿主已经把会话从内存摘掉了 → 它自己会推 api-session/removed。
            // 但事件可能晚到或丢，本地先摘一次保证行立刻消失（幂等）。
            if (value.liveRelease && value.liveRelease.released) {
              try { sessions.handleSessionRemoved?.(sessionId); } catch { /* 忽略 */ }
            }
            // 列是 Host 权威的：再让 host 重算一次，磁盘已经搬走就不会再回来。
            try { void sessions.refresh(); } catch { /* 没有 sessions 服务时忽略 */ }
            // 删完就地关闭：不弹结果页，也不给第二次点击的机会。
            store.set(null);
            return;
          }
          setPhase("ready");
          setError((value.warnings ?? []).join("；") || t("dialog.empty"));
        }).catch((reason) => {
          setPhase("ready");
          setError(reason instanceof Error ? reason.message : String(reason));
        });
      };

      const locked = preview && preview.locked === true;
      const blocked = busy || phase === "scanning" || (locked && !force);
      const summary = preview
        ? t("dialog.body")
          .replace("{count}", String(preview.targets ? preview.targets.length : 0))
          .replace("{files}", String(preview.totalFiles ?? 0))
          .replace("{bytes}", formatBytes(preview.totalBytes ?? 0))
        : t("dialog.scanning");

      const node = h("div", {
        style: BACKDROP,
        onMouseDown: (event) => { if (event.target === event.currentTarget) close(); },
        onKeyDown: (event) => { if (event.key === "Escape") close(); },
        role: "presentation",
      }, h("div", {
        style: CARD,
        role: "dialog",
        "aria-modal": "true",
        "aria-label": t("dialog.title"),
      }, [
        h("div", { key: "title", style: { fontWeight: 600, fontSize: "15px" } }, t("dialog.title")),
        h("div", { key: "body", style: { opacity: 0.86 } }, summary),
        h("div", { key: "sid", style: MONO }, request.displayTitle
          ? `${request.displayTitle} · ${sessionId}`
          : sessionId),
        locked
          ? h("div", {
            key: "lock",
            style: { color: "#d9534f" },
          }, [
            h("div", { key: "m" }, t("dialog.locks").replace("{locks}", (preview.locksHint ?? "session.lock"))),
            h("label", { key: "f", style: { display: "flex", gap: "6px", alignItems: "center", marginTop: "4px" } }, [
              h("input", {
                key: "c",
                type: "checkbox",
                checked: force,
                onChange: (event) => setForce(event.target.checked),
              }),
              h("span", { key: "l" }, t("dialog.force")),
            ]),
          ])
          : null,
        error ? h("div", { key: "err", style: { color: "#d9534f" }, role: "alert" }, error) : null,
        h("div", {
          key: "actions",
          style: { display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "4px" },
        }, [
          h("button", {
            key: "cancel",
            type: "button",
            onClick: close,
            disabled: busy,
            style: {
              padding: "6px 14px",
              borderRadius: "8px",
              border: "1px solid rgba(127,127,127,0.42)",
              background: "transparent",
              color: "inherit",
              cursor: busy ? "default" : "pointer",
            },
          }, t("dialog.cancel")),
          h("button", {
            key: "go",
            type: "button",
            onClick: confirm,
            disabled: blocked,
            style: {
              padding: "6px 14px",
              borderRadius: "8px",
              border: "1px solid transparent",
              background: blocked ? "rgba(217,83,79,0.42)" : "#d9534f",
              color: "#fff",
              fontWeight: 500,
              cursor: blocked ? "default" : "pointer",
            },
          }, busy ? t("dialog.working") : t("dialog.confirm")),
        ]),
      ].filter((child) => child !== null && child !== undefined)));

      // shell.overlay 的容器可能在 React 树里，也可能被移进 portal 宿主；两者都用 body 承接，
      // 保证点开菜单后对话框一定能盖在最上层。
      const host = typeof document === "undefined" ? null : document.body;
      return host === null ? node : createPortal(node, host);
    }

    const inject = ["slots", "locale"];

    function apply(ctx) {
      const t = (key) => {
        try {
          return ctx.locale.bind(NS)(key);
        } catch {
          return (DICT.en[key] ?? key);
        }
      };
      ctx.effect(() => ctx.locale.register(NS, DICT), "@rainybox/dsh-session-delete: dictionaries");

      // 菜单项：会话右键菜单。contextMenus 不在时不注册（宿主工具仍然可用）。
      ctx.inject(["contextMenus"], (child) => {
        child.effect(() => child.contextMenus.register({
          id: "session-delete.delete",
          target: "session",
          order: 700,
          observe: () => [],
          resolve: (target) => [{
            id: "delete",
            label: t("menu.delete"),
            danger: true,
            separatorBefore: true,
            afterContent: true,
            run: () => {
              store.set({ sessionId: target.sessionId, displayTitle: target.displayTitle });
            },
          }],
        }), "@rainybox/dsh-session-delete: session menu");
      });

      // 对话框挂进 shell.overlay（官方模态框都住这里）。
      ctx.inject(["sessions"], (child) => {
        child.slots.inject("shell.overlay", () => child.slots.register({
          name: "shell.overlay",
          id: "@rainybox/dsh-session-delete.confirm",
          order: 40,
        }, () => h(DeleteDialog, { t, sessions: child.sessions })));
      });
    }

    exports.name = NAME;
    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  }
});
