// warm-sessions GUI part: session.header 保温面板入口 + 保温 side panel.
// arc = cumulative cache hit rate; center glyph + color = keep-warm state.
// GUI state is window-scoped: one routed session, one visible panel.
const plugin = require("@opencode/plugin");
const { createState } = require("./state.js");
const { createFormat } = require("./format.js");
const { registerHeader } = require("./header.js");

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const Layout = ctx.GetService("Layout");
  const Toast = ctx.GetService("Toast");
  const i18n = ctx.GetService("I18n");
  const system = ctx.GetService("System");

  const fmt = createFormat({ i18n, system });
  const state = createState({ ctx, Server, Sessions, Layout, Toast });
  state.connect();

  registerHeader(ctx, { state, fmt });

  // 面板及趋势/基础件只在首次实际渲染时加载。
  let panel;
  function getPanel() {
    if (!panel) {
      const { createPanel } = require("./panel.js");
      panel = createPanel({ state, fmt });
    }
    return panel;
  }

  ctx.AddPanel({
    id: "warm",
    title: "保温",
    description: "查看当前会话的保温状态、缓存命中率和开关",
    order: 40,
    width: 340,
    mobile: { title: "保温", order: 40, kind: "drawer" },
    onFocus: (props) => {
      if (props.sessionId) state.loadSnapshot(props.sessionId, props.directory);
    },
    onClose: () => {
      state.current.snapshot = null;
      state.changed.Fire();
    },
    render: (view, props) => {
      const sessionId = props.sessionId;
      const directory = props.directory;
      state.ensureSnapshot(sessionId, directory);
      // 读 SideWidth 会被宿主追踪；面板宽度变化时重新渲染趋势可见柱数
      const sideWidth = Layout.SideWidth();
      const version = `${sessionId}:${state.changed.Version()}:${view.dark}:${sideWidth}`;
      return view.Memo("warm-panel", version, () =>
        getPanel().renderPanel(view, sessionId, directory, sideWidth),
      );
    },
  });

  ctx.AddCommand({
    id: "open",
    title: "保温: 打开保温面板",
    description: "查看当前会话的保温状态和缓存命中率",
    section: "session",
    slash: { name: "warm" },
    requiresSession: true,
    run: () => {
      const session = Sessions.Routed();
      if (!session) return false;
      Layout.OpenPanel("warm", { sessionId: session.id });
    },
  });
});
