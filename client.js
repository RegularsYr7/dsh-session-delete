/* @rainybox/dsh-session-delete — 浏览器半侧：会话右键菜单「删除会话」+ 二次确认对话框。
 *
 * 宿主半侧（lib/index.js）提供能力：POST /api/session.delete 与 /api/session.restore。
 * 这里只做 UI：菜单项 → 确认框 → 真删 → 刷新列表；删的是当前对话时把主视图挪走（见 planDeparture）。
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
    /** contextMenu.icon 槽位里的键，必须在 apply() 里注册同名图标。 */
    const ICON_KEY = "session-delete.trash";
    /** 浏览器侧走的文档-相对路由（宿主注册的是 /api/session.delete）。 */
    const DELETE_ROUTE = "api/session.delete";

    /**
     * 菜单图标：垃圾桶（线性、24 视框、跟随 currentColor）。
     * 槽位把 owner 数据以 { icon } 传进来，这里只用颜色继承，不读字段。
     */
    function TrashIcon() {
      return h("svg", {
        width: 16,
        height: 16,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.7,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "aria-hidden": "true",
        focusable: "false",
      }, [
        h("path", { key: "lid", d: "M3.5 6.2h17" }),
        h("path", { key: "neck", d: "M9.5 6.2V4.6a1.1 1.1 0 0 1 1.1-1.1h2.8a1.1 1.1 0 0 1 1.1 1.1v1.6" }),
        h("path", { key: "body", d: "M6.2 6.2l0.9 12.4a2 2 0 0 0 2 1.9h5.8a2 2 0 0 0 2-1.9l0.9-12.4" }),
        h("path", { key: "l1", d: "M10.3 10.3v6.4" }),
        h("path", { key: "l2", d: "M13.7 10.3v6.4" }),
      ]);
    }

    const DICT = {
      zh: {
        "menu.delete": "删除对话",
        "dialog.title": "删除对话",
        "dialog.body": "相关信息将移入回收站",
        "dialog.cancel": "取消",
        "dialog.confirm": "删除",
        "dialog.working": "删除中…",
        "dialog.empty": "没有找到该会话的落点（可能已删除，或 id 不属于本机）。",
      },
      en: {
        "menu.delete": "Delete conversation",
        "dialog.title": "Delete conversation",
        "dialog.body": "Related data moves into the trash.",
        "dialog.cancel": "Cancel",
        "dialog.confirm": "Delete",
        "dialog.working": "Deleting…",
        "dialog.empty": "No payload found for this session (already deleted, or not from this machine).",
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

    // ==== 删完之后的离场 ====
    // 「删除当前对话后主视图不关闭」的根因：删除只搬走了磁盘落点、宿主内存里的会话，
    // 并让列表 refresh；但当前主视图的选择在 uiWorkspace 里（selection store + mainReference，
    // retainedBy.mainView 那一格），它没有被通知，于是中央区继续挂在一条已经不存在的会话上。
    // 这里补上：删除前拍一张离场计划（是不是主视图 / 挂哪个工作区 / 该退到哪），
    // 删除成功后由 uiWorkspace 重新选一条；没有可退的就开一条新的 blank；
    // uiWorkspace 缺席时至少把中央面板切回对话，不留一个悬空视图。

    /** 安全取一个可选服务：宿主精简或插件不在地基里时返回 undefined，绝不抛。 */
    function service(ctx, name) {
      try {
        return ctx.get(name);
      } catch {
        return undefined;
      }
    }

    function snapshotOf(source) {
      try {
        return source === undefined || source === null ? undefined : source.getSnapshot();
      } catch {
        return undefined;
      }
    }

    /**
     * 某条会话现在是不是主视图。本地引用计数（retainInfo）是权威的，
     * 列表行上的 retainedBy 是它的投影；任一处说"是"就按主视图处理。
     */
    function isMainView(sessions, sessionId) {
      if (sessions === undefined || sessionId === undefined) return false;
      try {
        const live = sessions.retainInfo(sessionId);
        if (((snapshotOf(live) || {}).retainedBy || {}).mainView > 0) return true;
      } catch { /* 引用计数取不到就退回列表行 */ }
      try {
        const row = (snapshotOf(sessions.list) || {}).byId[sessionId];
        return ((row || {}).retainedBy || {}).mainView > 0;
      } catch {
        return false;
      }
    }

    /** 在候选 id 里挑第一条能用的会话：跳过被删的、已归档的，优先列表里真有行的。 */
    function pickSuccessor(candidates, rows, excluded, archived) {
      if (!Array.isArray(candidates) || candidates.length === 0) return undefined;
      const usable = candidates.filter((id) => id !== excluded && !archived.has(id));
      const listed = usable.find((id) => rows[id] !== undefined);
      return listed === undefined ? usable[0] : listed;
    }

    /**
     * 删除前拍一张离场计划。删完列表和会话都重算过，现场就没了，所以必须提前拍。
     * @returns { wasMain, workspaceId, successor }
     */
    function planDeparture(ctx, sessionId) {
      const sessions = service(ctx, "sessions");
      const wasMain = isMainView(sessions, sessionId);
      const rows = (snapshotOf(sessions && sessions.list) || {}).byId || {};
      const view = snapshotOf(service(ctx, "workspaces") && service(ctx, "workspaces").list);
      const archived = new Set((view && view.archivedSessionIds) || []);
      const holder = (view && Array.isArray(view.items))
        ? view.items.find((item) => Array.isArray(item.sessionIds) && item.sessionIds.includes(sessionId))
        : undefined;
      let successor = pickSuccessor(holder && holder.sessionIds, rows, sessionId, archived);
      if (successor === undefined) {
        successor = pickSuccessor(snapshotOf(sessions && sessions.list) && snapshotOf(sessions.list).ids,
          rows, sessionId, archived);
      }
      return {
        wasMain,
        workspaceId: holder && holder.workspaceId,
        successor,
      };
    }

    /**
     * 把主视图从被删会话上挪开。先等 sessions.refresh() 落定再选，避免选到幽灵行。
     * 顺序：同工作区的下一条会话 → 全局列表的下一条 → 该工作区新开一条 blank。
     */
    function depart(ctx, plan) {
      if (plan === undefined || !plan.wasMain) return;
      const navigation = service(ctx, "uiWorkspace");
      const layout = service(ctx, "layout");
      const sessions = service(ctx, "sessions");

      const openNext = () => {
        if (navigation !== undefined) {
          if (plan.successor !== undefined) {
            try {
              navigation.openSession(plan.successor);
              return;
            } catch { /* 目标已被一起删掉/不可寻址，落到底下的新 blank */ }
          }
          try {
            // 没有兄弟会话可退：在同一条工作区里新开一条 blank，用户不会掉出现场。
            navigation.startSession(plan.workspaceId);
            return;
          } catch { /* 工作区也没了，落到底下的面板兜底 */ }
        }
        if (layout !== undefined) {
          try { layout.selectPanel(null); } catch { /* 面板层不在时忽略 */ }
        }
      };

      let refreshed;
      try {
        refreshed = sessions === undefined ? undefined : sessions.refresh();
      } catch {
        refreshed = undefined;
      }
      if (refreshed === undefined || typeof refreshed.then !== "function") {
        openNext();
        return;
      }
      void Promise.resolve(refreshed).catch(() => {}).then(openNext);
    }

    const BACKDROP = {
      position: "fixed",
      inset: 0,
      zIndex: 2000,
      display: "flex",
      alignItems: "center",
      justifyContent: "center",
      background: "rgba(0,0,0,0.38)",
      backdropFilter: "blur(2px)",
      WebkitBackdropFilter: "blur(2px)",
      padding: "24px",
    };
    const CARD = {
      width: "min(348px, 100%)",
      flex: "0 0 auto",
      alignSelf: "center",
      boxSizing: "border-box",
      padding: "20px 20px 16px",
      borderRadius: "14px",
      background: "Canvas",
      color: "CanvasText",
      boxShadow: "0 24px 64px rgba(0,0,0,0.32), 0 1px 3px rgba(0,0,0,0.14)",
      font: "13px/1.5 system-ui, -apple-system, 'Segoe UI', sans-serif",
      cursor: "default",
    };
    const TITLE = { fontSize: "15px", lineHeight: "21px", fontWeight: 600, letterSpacing: "0.1px" };
    const HINT = { marginTop: "5px", fontSize: "12.5px", lineHeight: "18px", opacity: 0.6 };
    const ERROR = { marginTop: "9px", fontSize: "12.5px", lineHeight: "18px", color: "#e5484d" };
    const ACTIONS = { display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "20px" };
    const BTN = {
      minWidth: "68px",
      height: "31px",
      padding: "0 14px",
      borderRadius: "8px",
      fontSize: "13px",
      fontWeight: 500,
      fontFamily: "inherit",
      transition: "background 120ms ease, border-color 120ms ease, opacity 120ms ease",
    };
    /**
     * 确认对话框：标题 + 一行提示 + 取消/删除。删除成功后直接关闭，不留结果页。
     * 不做 dry-run、不显示计数、不因 session.lock 二次确认 —— 统一按强制删除提交。
     * 删的是当前对话时，主视图要跟着离开（见 planDeparture / depart）。
     */
    function DeleteDialog({ t, ctx, sessions }) {
      // 注册处把 sessions 直接传进来；万一宿主没挂上属性，再从 ctx 取一次（都不在时按"无服务"降级）。
      const live = sessions !== undefined && sessions !== null ? sessions : service(ctx, "sessions");
      const request = React.useSyncExternalStore(store.subscribe, store.get);
      const sessionId = request ? request.sessionId : null;
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState(null);
      const [hovered, setHovered] = React.useState(null);

      React.useEffect(() => {
        setBusy(false);
        setError(null);
      }, [sessionId]);

      if (sessionId === null) return null;

      const close = () => {
        if (busy) return;
        store.set(null);
        setError(null);
        setHovered(null);
      };

      const confirm = () => {
        if (busy) return;
        setBusy(true);
        setError(null);
        // 先拍现场：删完之后这条会话就不在列表里了，"它是不是当前对话"再也算不出来。
        const plan = planDeparture(ctx, sessionId);
        post(DELETE_ROUTE, { sessionId, dryRun: false, confirm: true, force: true }).then((value) => {
          if (value && value.deleted) {
            // 宿主已经把会话从内存摘掉了 → 它自己会推 api-session/removed。
            // 但事件可能晚到或丢，本地先摘一次保证行立刻消失（幂等）。
            if (value.liveRelease && value.liveRelease.released) {
              try { live && live.handleSessionRemoved && live.handleSessionRemoved(sessionId); } catch { /* 忽略 */ }
            }
            // 删的是当前对话：把主视图挪到兄弟会话或一条新 blank 上（内部会等 refresh 再选）。
            depart(ctx, plan);
            // 列是 Host 权威的：删的不是当前对话时这里补一次重算；是的话 depart 已经发过。
            if (!plan.wasMain) {
              try { if (live && live.refresh) void live.refresh(); } catch { /* 没有 sessions 服务时忽略 */ }
            }
            // 删完就地关闭：不弹结果页，也不给第二次点击的机会。
            store.set(null);
            return;
          }
          setBusy(false);
          setError((value.warnings ?? []).join("；") || t("dialog.empty"));
        }).catch((reason) => {
          setBusy(false);
          setError(reason instanceof Error ? reason.message : String(reason));
        });
      };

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
        h("div", { key: "title", style: TITLE }, t("dialog.title")),
        h("div", { key: "body", style: HINT }, t("dialog.body")),
        error ? h("div", { key: "err", style: ERROR, role: "alert" }, error) : null,
        h("div", { key: "actions", style: ACTIONS }, [
          h("button", {
            key: "cancel",
            type: "button",
            onClick: close,
            disabled: busy,
            onMouseEnter: () => setHovered("cancel"),
            onMouseLeave: () => setHovered(null),
            style: {
              ...BTN,
              border: "1px solid " + (hovered === "cancel" && !busy ? "rgba(127,127,127,0.62)" : "rgba(127,127,127,0.34)"),
              background: hovered === "cancel" && !busy ? "rgba(127,127,127,0.10)" : "transparent",
              color: "inherit",
              opacity: busy ? 0.5 : 1,
              cursor: busy ? "default" : "pointer",
            },
          }, t("dialog.cancel")),
          h("button", {
            key: "go",
            type: "button",
            onClick: confirm,
            disabled: busy,
            onMouseEnter: () => setHovered("go"),
            onMouseLeave: () => setHovered(null),
            style: {
              ...BTN,
              border: "1px solid transparent",
              background: busy ? "rgba(229,72,77,0.55)" : hovered === "go" ? "#cf3b40" : "#e5484d",
              color: "#fff",
              cursor: busy ? "default" : "pointer",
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

      // 菜单图标：往宿主的 contextMenu.icon 键槽注册一个，菜单项的 icon.key 才能解析成组件。
      ctx.slots.inject("contextMenu.icon", function* () {
        yield ctx.slots.register({ name: "contextMenu.icon", key: ICON_KEY }, TrashIcon);
      });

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
            icon: { key: ICON_KEY },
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
        }, () => h(DeleteDialog, { t, ctx: child, sessions: child.sessions })));
      });
    }

    exports.name = NAME;
    exports.inject = inject;
    exports.apply = apply;
    return module.exports;
  }
});
