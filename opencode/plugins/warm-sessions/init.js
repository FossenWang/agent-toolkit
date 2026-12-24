// warm-sessions GUI part: session.header 保温面板入口 + 保温 side panel.
// arc = cumulative cache hit rate; center glyph + color = keep-warm state.
// GUI state is window-scoped: one routed session, one visible panel.
const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC_ID = "warm-sessions";

const TREND_BAR_W = 5;
const TREND_GAP = 2;
const TREND_H = 46;
const TREND_COLORS = {
  light: { bar: "#86bd99", low: "#d5d5d4", latest: "#3f8f62" },
  dark: { bar: "#64a982", low: "#3b3b3a", latest: "#93cfa8" },
};

// 保温色（蜜桃橙）、暂停色（钢蓝，深色提亮）
// 未开启的入口环与上下文环一致：弧用图标色（近黑），轨道用 layer4；保温开关沿用设计稿中立灰
const STATE_COLORS = {
  warm: "#ea6a12",
  cool: { light: "#3b6ea5", dark: "#6a9bd2" },
  ringNeutral: { light: "#3a3a3a", dark: "#dbdbdb" },
  ringTrack: { light: "#dbdbdb", dark: "#5c5c5c" },
  switchNeutral: { light: "#8a8a8a", dark: "#b4b4b4" },
  switchTrack: { light: "#ececeb", dark: "#333332" },
  switchThumbOn: { light: "#ffffff", dark: "#171717" },
};

/** 开关与状态文字的颜色。 */
function stateColor(phase, dark) {
  if (phase === "scheduled") return STATE_COLORS.warm;
  if (phase === "stopped") return dark ? STATE_COLORS.cool.dark : STATE_COLORS.cool.light;
  return dark ? STATE_COLORS.switchNeutral.dark : STATE_COLORS.switchNeutral.light;
}

/** 入口环与中心标记的颜色；未开启时与上下文环一致。 */
function ringColor(phase, dark) {
  if (phase === "scheduled") return STATE_COLORS.warm;
  if (phase === "stopped") return dark ? STATE_COLORS.cool.dark : STATE_COLORS.cool.light;
  return dark ? STATE_COLORS.ringNeutral.dark : STATE_COLORS.ringNeutral.light;
}

function unwrapRpc(res) {
  if (!res || !res.ok) return undefined;
  const json = res.json;
  if (!json || typeof json !== "object") return undefined;
  if (json.output !== undefined) return json.output;
  if (json.data && typeof json.data === "object" && json.data.output !== undefined) return json.data.output;
  return undefined;
}

function rpcError(res) {
  if (!res) return "请求失败";
  if (res.error) return String(res.error);
  const json = res.json;
  if (json && typeof json === "object") {
    if (typeof json.message === "string") return json.message;
    const err = json.error || json.data;
    if (err && typeof err === "object" && typeof err.message === "string") return err.message;
  }
  return "请求失败";
}

function phaseLabel(phase) {
  if (phase === "scheduled") return "保温中";
  if (phase === "stopped") return "已暂停";
  return "未开启";
}

function pingResultLabel(result) {
  if (result === "warm") return "命中";
  if (result === "cache_miss") return "缓存未命中";
  if (result === "no_request") return "无请求";
  if (result === "failed") return "失败";
  return "—";
}

function stopReasonLabel(reason) {
  if (!reason) return "";
  const labels = {
    no_request: "没有真实请求锚点",
    expired: "缓存已过期",
    idle: "超过保温窗口",
    compacted: "上下文已压缩",
    cache_miss: "连续缓存未命中",
    ping_failed: "ping 失败",
    model_changed: "模型已切换",
    model_disallowed: "当前模型未允许保温",
  };
  return labels[reason] || reason;
}

function fmtPct(rate) {
  if (typeof rate !== "number" || !Number.isFinite(rate)) return "—";
  return (Math.max(0, Math.min(1, rate)) * 100).toFixed(2) + "%";
}

function fmtTokens(n) {
  if (!(n > 0)) return "0";
  if (n >= 1e6) return (Math.round(n / 1e4) / 100).toFixed(2) + "M";
  if (n >= 1e3) return (Math.round(n / 100) / 10).toFixed(1) + "k";
  return String(Math.round(n));
}

function fmtInt(n) {
  // 宿主 JS 运行时的 toLocaleString 可能忽略 locale，这里手动加千分位
  return String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

function fmtDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return "—";
  if (ms >= 3_600_000) {
    const h = ms / 3_600_000;
    return `${Number.isInteger(h) ? h : h.toFixed(1)} 小时`;
  }
  if (ms >= 60_000) {
    const m = ms / 60_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)} 分钟`;
  }
  return `${Math.round(ms / 1000)} 秒`;
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

let i18n = null;
let system = null;

/** 用宿主 System.UtcOffset 的本地时区偏移格式化本地时间。 */
function localParts(ms) {
  let offsetMin = -new Date(ms).getTimezoneOffset();
  if (system) {
    try {
      offsetMin = system.UtcOffset(ms) / 60;
    } catch {}
  } else if (i18n) {
    try {
      const zone = i18n.Date(ms, "timeZone");
      const m = /([+-])\s*(\d+)(?::(\d+))?/.exec(zone || "");
      if (m) offsetMin = (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] || 0));
    } catch {}
  }
  const d = new Date(ms + offsetMin * 60_000);
  return {
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    second: d.getUTCSeconds(),
  };
}

/** 本地时间 MM-DD HH:MM:SS（固定时间点，不显示倒计时）。 */
function fmtDateTime(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  const p = localParts(ms);
  return `${pad2(p.month)}-${pad2(p.day)} ${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

/** 本地时间 HH:MM:SS。 */
function fmtLocalClock(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "—";
  const p = localParts(ms);
  return `${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

function shortId(id) {
  return id.length > 14 ? `${id.slice(0, 12)}…` : id;
}

function isBlankIgnoredKey(key) {
  return (
    key.startsWith("bar-") ||
    key.startsWith("slider-") ||
    key === "warm-trend-slider" ||
    key === "warm-switch" ||
    key === "warm-switch-thumb" ||
    key === "warm-detail-toggle" ||
    key === "warm-detail-toggle-label" ||
    key.startsWith("warm-trend-detail") ||
    key.startsWith("stat-") ||
    key.startsWith("warm-detail-grid")
  );
}

/** 文本统一用 ui.markdown 渲染（宿主里唯一真正可选中复制的文本节点）。 */
function txt(content, props) {
  const p = props || {};
  const size = typeof p.size === "number" ? p.size : 12;
  const lineHeight = typeof p.lineHeight === "number" ? p.lineHeight : Math.round(size * 1.35);
  const weight = p.weight;
  let source = String(content);
  if (weight === "semibold" || weight === "bold" || weight === "medium") source = `**${source}**`;
  return ui.markdown({ selectable: true, source, size, lineHeight, shrink: true });
}

function sunOps(color, hollow) {
  const ops = [
    hollow
      ? { kind: "circle", center: [10, 10], radius: 3.6, stroke: color, strokeWidth: 1.0 }
      : { kind: "circle", center: [10, 10], radius: 3.6, fill: color },
  ];
  for (let i = 0; i < 8; i += 1) {
    const angle = -Math.PI / 2 + (i * Math.PI) / 4;
    const nx = Math.cos(angle);
    const ny = Math.sin(angle);
    const px = -ny;
    const py = nx;
    const tipR = 6.2;
    const baseR = 4.1;
    const half = 1.15;
    const tip = [10 + nx * tipR, 10 + ny * tipR];
    const b1 = [10 + nx * baseR + px * half, 10 + ny * baseR + py * half];
    const b2 = [10 + nx * baseR - px * half, 10 + ny * baseR - py * half];
    ops.push({ kind: "polygon", points: [tip, b1, b2], fill: color });
  }
  return ops;
}

function moonOps(color) {
  return [
    {
      kind: "path",
      d: "M10.77 5.99 A4.26 4.26 0 1 0 12.9 12.63 A3.44 3.44 0 0 1 10.77 5.99 Z",
      fill: color,
    },
    {
      kind: "path",
      d: "M12.1 7.47 H14.65 L12.1 9.53 H14.65",
      stroke: color,
      strokeWidth: 1,
      cap: "round",
      join: "round",
    },
  ];
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server");
  const Sessions = ctx.GetService("Sessions");
  const Layout = ctx.GetService("Layout");
  const Toast = ctx.GetService("Toast");
  i18n = ctx.GetService("I18n");
  system = ctx.GetService("System");

  const changed = ctx.CreateSignal();
  const current = {
    sessionId: null,
    directory: null,
    button: null,
    snapshot: null,
    snapshotLoading: false,
    snapshotDirty: false,
    busy: false,
    trendStart: 0,
    trendPinned: false,
    previewRequest: null,
    selectedRequest: null,
    detailExpanded: false,
  };

  function panelVisible(sessionId) {
    if (!sessionId) return false;
    const state = Layout.PanelState("warm", sessionId);
    return state === "visible" || state === "selected";
  }

  function loadStatus(sessionId, directory) {
    if (!sessionId) return;
    task.spawn(async () => {
      const res = await Server.RpcAsync(RPC_ID, "status", { sessionID: sessionId }, { directory });
      if (!res.ok || current.sessionId !== sessionId) return;
      const data = unwrapRpc(res);
      if (!data || typeof data !== "object") return;
      current.button = data;
      changed.Fire();
    });
  }

  function loadSnapshot(sessionId, directory) {
    if (!sessionId || current.sessionId !== sessionId) return;
    if (current.snapshotLoading) {
      current.snapshotDirty = true;
      return;
    }
    current.snapshotLoading = true;
    task.spawn(async () => {
      const res = await Server.RpcAsync(RPC_ID, "snapshot", { sessionID: sessionId }, { directory });
      if (current.sessionId !== sessionId) {
        current.snapshotLoading = false;
        return;
      }
      current.snapshotLoading = false;
      if (res.ok) {
        const snap = unwrapRpc(res);
        if (snap && typeof snap === "object") {
          current.snapshot = snap;
          current.button = {
            sessionID: snap.sessionID,
            phase: snap.phase,
            ...(snap.hitRate === undefined ? {} : { hitRate: snap.hitRate }),
          };
        }
      } else if (!current.snapshot) {
        current.snapshot = { error: rpcError(res) };
      }
      changed.Fire();
      if (current.snapshotDirty) {
        current.snapshotDirty = false;
        loadSnapshot(sessionId, directory);
      }
    });
  }

  function ensureSnapshot(sessionId, directory) {
    if (!sessionId || current.sessionId !== sessionId) return;
    if (current.snapshot === null && !current.snapshotLoading) loadSnapshot(sessionId, directory);
  }

  function handleSession(session) {
    const sessionId = session ? session.id : null;
    const directory = session ? session.directory : null;
    if (sessionId === current.sessionId) {
      current.directory = directory;
      return;
    }
    current.sessionId = sessionId;
    current.directory = directory;
    current.button = null;
    current.snapshot = null;
    current.snapshotLoading = false;
    current.snapshotDirty = false;
    current.busy = false;
    current.trendStart = 0;
    current.trendPinned = false;
    current.previewRequest = null;
    current.selectedRequest = null;
    current.detailExpanded = false;
    changed.Fire();
    if (!sessionId) return;
    loadStatus(sessionId, directory);
    if (panelVisible(sessionId)) loadSnapshot(sessionId, directory);
  }

  function togglePanel(sessionId) {
    if (!sessionId) return;
    Layout.TogglePanel("warm", { sessionId });
    if (panelVisible(sessionId)) loadSnapshot(sessionId, current.directory);
    changed.Fire();
  }

  function runAction(method) {
    const sessionId = current.sessionId;
    const directory = current.directory;
    if (!sessionId || current.busy) return;
    current.busy = true;
    changed.Fire();
    task.spawn(async () => {
      const res = await Server.RpcAsync(RPC_ID, method, { sessionID: sessionId }, { directory });
      if (current.sessionId === sessionId) {
        current.busy = false;
        changed.Fire();
      }
      if (res.ok) {
        // 开关操作静默完成，不弹 toast
      } else {
        Toast.Error(method === "enable" ? "开启保温失败" : "关闭保温失败", rpcError(res));
      }
      if (current.sessionId === sessionId) {
        loadStatus(sessionId, directory);
        if (panelVisible(sessionId)) loadSnapshot(sessionId, directory);
      }
    });
  }

  Server.OnEvent("rpc.warm-sessions.changed").Connect((event) => {
    const raw = event && event.data;
    const data = raw && (raw.sessionID ? raw : raw.data);
    if (!data || data.sessionID !== current.sessionId) return;
    current.button = {
      sessionID: data.sessionID,
      phase: data.phase,
      ...(data.hitRate === undefined ? {} : { hitRate: data.hitRate }),
    };
    changed.Fire();
    if (panelVisible(current.sessionId)) loadSnapshot(current.sessionId, current.directory);
  });

  Server.Connected.Connect((connected) => {
    if (!connected || !current.sessionId) return;
    loadStatus(current.sessionId, current.directory);
    if (panelVisible(current.sessionId)) loadSnapshot(current.sessionId, current.directory);
  });

  Sessions.RoutedChanged.Connect((session) => handleSession(session));
  const routed = Sessions.Routed();
  if (routed) handleSession(routed);

  function sectionHead(title, note) {
    return txt(note ? `**${title}**  ·  ${note}` : `**${title}**`, { size: 11, weight: "semibold", color: "text-weak" });
  }

  function statCell(label, value, opts) {
    const o = opts || {};
    return ui.col(
      {
        key: `stat-${label}`,
        ...(o.full ? { w: "full" } : { grow: 1 }),
        minW: o.minW ?? 0,
        gap: 2,
        pad: 8,
        fill: o.fill || "surface-1",
        radius: 8,
        border: "border-weak",
        borderWidth: 1,
      },
      [
        txt(label, { size: 10.5, color: "text-weak" }),
        txt(value, { size: 13, weight: "semibold", color: "text-strong", tabular: true }),
      ],
    );
  }

  function compactButton(view, key, label, onPress) {
    return ui.box(
      {
        key,
        h: 22,
        px: 8,
        center: true,
        radius: 6,
        fill: "surface-1",
        border: "border-weak",
        borderWidth: 1,
        hover: "surface-hover",
        press: "surface-press",
        cursor: "pointer",
        role: "button",
        label,
        onPress: view.Handler(onPress),
      },
      [ui.text(label, { key: `${key}-label`, size: 11, color: "text-base" })],
    );
  }

  function tipRow(label, value, mono) {
    return ui.row({ key: `tip-${label}`, w: "full", justify: "between", gap: 12, align: "center" }, [
      txt(label, { size: 10.5, color: "text-weak" }),
      txt(value, {
        size: 10.5,
        color: "text-base",
        tabular: mono !== true,
        mono: mono === true,
        textAlign: "end",
      }),
    ]);
  }

  function trendWindow(total, sideWidth) {
    const width = sideWidth > 0 ? sideWidth : 340;
    const inner = Math.max(40, width - 28);
    const fit = Math.max(1, Math.floor((inner + TREND_GAP) / (TREND_BAR_W + TREND_GAP)));
    const visible = Math.min(fit, total);
    const maxStart = Math.max(0, total - visible);
    const start = current.trendPinned ? Math.max(0, Math.min(maxStart, current.trendStart)) : maxStart;
    return { start, end: start + visible, visible, maxStart, total };
  }

  function trendSlider(view, win, dark, sideWidth) {
    const width = sideWidth > 0 ? sideWidth : 340;
    const inner = Math.max(40, width - 28);
    const enabled = win.maxStart > 0;
    const frac = enabled ? Math.max(0, Math.min(1, win.start / win.maxStart)) : 0;
    // 滚动条样式：滑块宽度按可见窗口占比，颜色比主文字浅，避免像进度条一样抢视觉
    const thumbW = win.total > 0 ? Math.min(inner, Math.max(24, Math.round((inner * win.visible) / win.total))) : inner;
    const thumbX = enabled ? Math.round(frac * Math.max(0, inner - thumbW)) : 0;
    const thumbColor = dark ? "#6f6f6f" : "#c4c4c4";
    const thumbHover = dark ? "#8a8a8a" : "#a8a8a8";
    const rest = dark ? "#333332" : "#ececeb";
    const setFromEvent = (event) => {
      let fraction;
      if (event && typeof event.fx === "number") fraction = event.fx;
      else if (event && typeof event.x === "number" && typeof event.width === "number" && event.width > 0) {
        fraction = event.x / event.width;
      }
      if (typeof fraction !== "number" || !Number.isFinite(fraction)) return;
      const clamped = Math.max(0, Math.min(win.maxStart, Math.round(Math.max(0, Math.min(1, fraction)) * win.maxStart)));
      if (clamped === current.trendStart && current.trendPinned === (clamped < win.maxStart)) return;
      current.trendStart = clamped;
      current.trendPinned = clamped < win.maxStart;
      current.previewRequest = null;
      changed.Fire();
    };
    const handler = view.Handler(setFromEvent);
    return ui.box(
      {
        key: "warm-trend-slider",
        w: "full",
        h: 18,
        role: "slider",
        label: "趋势窗口起始请求",
        cursor: enabled ? "pointer" : "default",
        opacity: enabled ? 1 : 0.4,
        disabled: !enabled,
        onPress: handler,
        onDrag: handler,
      },
      [
        ui.box({ key: "slider-track", w: "full", h: 6, radius: 3, fill: rest, pin: { top: 6, left: 0 } }),
        ui.box({
          key: "slider-thumb",
          w: thumbW,
          h: 8,
          radius: 4,
          fill: thumbColor,
          hover: thumbHover,
          pin: { top: 5, left: thumbX },
          onPress: handler,
          onDrag: handler,
        }),
      ],
    );
  }

  function renderTrend(view, requests, dark, sideWidth) {
    const total = requests.length;
    const win = trendWindow(total, sideWidth);
    const colors = dark ? TREND_COLORS.dark : TREND_COLORS.light;
    const rangeText = total === 0 ? "共 0 个请求" : `请求 ${win.start + 1}–${win.end} / 共 ${total}`;
    const bars = [];
    for (let i = win.start; i < win.end; i += 1) {
      const request = requests[i];
      const rate = Math.max(0, Math.min(1, request.hitRate));
      const color = i === total - 1 ? colors.latest : rate < 0.8 ? colors.low : colors.bar;
      // 每列 7px（5px 柱 + 2px 间距），整列可悬停/点击
      const bar = ui.box({
        key: `bar-${i}`,
        w: TREND_BAR_W,
        h: Math.max(2, Math.round(TREND_H * rate)),
        fill: color,
        corners: [2, 2, 0, 0],
      });
      const cell = ui.col(
        {
          key: `bar-cell-${i}`,
          w: TREND_BAR_W + TREND_GAP,
          h: TREND_H,
          justify: "end",
          hover: dark ? "#ffffff0a" : "#00000008",
          cursor: "default",
          onHover: view.Handler((event) => {
            const inside = !!(event && event.entered);
            if (!inside || !current.detailExpanded || current.selectedRequest !== null) return;
            if (current.previewRequest !== i) {
              current.previewRequest = i;
              changed.Fire();
            }
          }),
          onPress: view.Handler(() => {
            if (!current.detailExpanded) {
              current.detailExpanded = true;
              current.selectedRequest = i;
              current.previewRequest = null;
              changed.Fire();
              return;
            }
            if (current.selectedRequest === i) {
              current.previewRequest = i;
              current.selectedRequest = null;
              changed.Fire();
              return;
            }
            if (current.selectedRequest !== i || current.previewRequest !== null) {
              current.selectedRequest = i;
              current.previewRequest = null;
              changed.Fire();
            }
          }),
        },
        [bar],
      );
      bars.push(cell);
    }

    const chart =
      total === 0
        ? ui.box({ key: "warm-trend-empty", w: "full", h: TREND_H, center: true }, [
            txt("尚无请求", { size: 11, color: "text-weaker" }),
          ])
        : ui.row(
            {
              key: "warm-trend-chart",
              w: "full",
              gap: 0,
              align: "end",
              h: TREND_H,
              justify: "start",
            },
            bars,
          );

    const blankHandler = view.Handler((event) => {
      const key = event && event.key ? String(event.key) : "";
      if (isBlankIgnoredKey(key)) return;
      if (current.selectedRequest !== null) {
        current.previewRequest = current.selectedRequest;
        current.selectedRequest = null;
        changed.Fire();
      }
    });

    const plot = ui.col(
      {
        key: "warm-trend-plot",
        w: "full",
        gap: 2,
        onPress: blankHandler,
      },
      [
        chart,
        ui.box({ key: "warm-trend-baseline", w: "full", h: 1, fill: "border-weak" }),
        // 窄空白点击区；面板其它空白也能解除锁定
        ui.box({ key: "warm-trend-blank", w: "full", h: 4, fill: "bg-base", onPress: blankHandler }),
      ],
    );

    const slider = trendSlider(view, win, dark, sideWidth);
    // 明细卡片默认收起：点击柱展开并锁定；点击已锁定柱或空白解除锁定
    const picked =
      typeof current.previewRequest === "number"
        ? current.previewRequest
        : typeof current.selectedRequest === "number"
          ? current.selectedRequest
          : total - 1;
    const detailIdx = picked >= 0 && picked < total ? picked : null;
    let detail = null;
    if (current.detailExpanded && detailIdx !== null) {
      const request = requests[detailIdx];
      const detailRate = Math.max(0, Math.min(1, request.hitRate));
      const locked = current.previewRequest === null && current.selectedRequest === detailIdx;
      detail = ui.col(
        {
          key: "warm-trend-detail",
          w: "full",
          gap: 6,
          pad: 8,
          fill: "surface-1",
          radius: 8,
          border: "border-weak",
          borderWidth: 1,
        },
        [
          txt(
            `**messages[${request.index}]**  ${fmtLocalClock(request.at)}${locked ? "  ·  已锁定" : ""}`,
            { size: 11, color: "text-strong" },
          ),
          ui.row({ key: "warm-detail-grid", w: "full", gap: 6, wrap: true }, [
            statCell("命中率", fmtPct(detailRate), { fill: "bg-base", minW: 86 }),
            statCell("缓存读取", fmtInt(request.cacheRead), { fill: "bg-base", minW: 86 }),
            statCell("未命中输入", fmtInt(request.input), { fill: "bg-base", minW: 86 }),
            statCell("输出", fmtInt(request.output), { fill: "bg-base", minW: 86 }),
          ]),
        ],
      );
    }

    return ui.col({ key: "warm-trend", w: "full", gap: 4, onPress: blankHandler }, [
      sectionHead("命中率趋势", rangeText),
      plot,
      slider,
      ui.row({ key: "warm-detail-toggle-row", w: "full", gap: 8, align: "center", justify: "start" }, [
        compactButton(view, "warm-detail-toggle", current.detailExpanded ? "收起明细" : "展开明细", () => {
          current.detailExpanded = !current.detailExpanded;
          changed.Fire();
        }),
        txt("点击柱展开并锁定明细；点击空白解除锁定", { size: 10, color: "text-weaker" }),
      ]),
      ...(detail ? [detail] : []),
    ]);
  }

  function switchControl(view, { checked, disabled, color, dark, help, onPress }) {
    const trackFill = checked
      ? color
      : dark
        ? STATE_COLORS.switchTrack.dark
        : STATE_COLORS.switchTrack.light;
    const thumbColor = checked
      ? dark
        ? STATE_COLORS.switchThumbOn.dark
        : STATE_COLORS.switchThumbOn.light
      : color;
    return ui.box(
      {
        key: "warm-switch",
        w: 32,
        h: 18,
        mt: 1,
        radius: 9,
        fill: trackFill,
        border: color,
        borderWidth: 1,
        role: "switch",
        label: "保温开关",
        help,
        cursor: disabled ? "default" : "pointer",
        opacity: disabled ? 0.5 : 1,
        disabled,
        onPress: view.Handler(onPress),
      },
      [
        ui.box({
          key: "warm-switch-thumb",
          w: 14,
          h: 14,
          radius: 7,
          fill: thumbColor,
          pin: { top: 2, left: checked ? 16 : 2 },
        }),
      ],
    );
  }

  function renderPanel(view, sessionId, directory, sideWidth) {
    if (current.sessionId !== sessionId) {
      return ui.col({ w: "full", h: "full", pad: 16, gap: 8, fill: "bg-base" }, [
        txt("正在读取保温状态…", { color: "text-weak", size: 12 }),
      ]);
    }
    const snap = current.snapshot;
    if (!snap || !snap.phase) {
      ensureSnapshot(sessionId, directory);
      return ui.col({ w: "full", h: "full", pad: 16, gap: 8, fill: "bg-base" }, [
        txt("正在读取保温状态…", { color: "text-weak", size: 12 }),
        snap && snap.error ? txt(snap.error, { color: "text-weak", size: 12 }) : ui.spacer(),
      ]);
    }

    const phase = snap.phase;
    const scheduled = phase === "scheduled";
    const rate = snap.hitRate ? snap.hitRate.cumulative : undefined;
    const requests = Array.isArray(snap.requests) ? snap.requests : [];
    const sums = requests.reduce(
      (acc, request) => {
        acc.cacheRead += request.cacheRead || 0;
        acc.input += request.input || 0;
        acc.output += request.output || 0;
        return acc;
      },
      { cacheRead: 0, input: 0, output: 0 },
    );
    const lp = snap.lastPing;
    const disabled = current.busy;
    const model = snap.model ? `${snap.model.providerID} / ${snap.model.id}` : "—";
    const reason = stopReasonLabel(snap.stopReason);
    const color = stateColor(phase, view.dark);
    const switchOn = phase !== "off";
    const nextText = scheduled && snap.nextPingAt ? fmtDateTime(snap.nextPingAt) : "—";
    const expireText = scheduled && snap.expiresAt ? fmtDateTime(snap.expiresAt) : "—";

    const bodyBlankHandler = view.Handler((event) => {
      const key = event && event.key ? String(event.key) : "";
      if (isBlankIgnoredKey(key)) return;
      if (current.selectedRequest !== null) {
        current.previewRequest = current.selectedRequest;
        current.selectedRequest = null;
        changed.Fire();
      }
    });

    const body = ui.col(
      { key: "warm-body", w: "full", grow: 1, gap: 12, pad: 14, scrollY: true, onPress: bodyBlankHandler },
      [
      ui.row({ key: "warm-toggle-row", w: "full", gap: 8, align: "center", justify: "start" }, [
        ui.text("保温", { size: 12, weight: "medium", color: "text-weak" }),
        switchControl(view, {
          checked: switchOn,
          disabled,
          color,
          dark: view.dark,
          help: switchOn ? `保温开关：已开启（${phaseLabel(phase)}），点击关闭` : "保温开关：未开启，点击开启",
          onPress: () => runAction(switchOn ? "disable" : "enable"),
        }),
        txt(
          `**${phaseLabel(phase)}**${reason ? `（${reason}）` : ""}${snap.error ? `  ${snap.error}` : ""}`,
          { size: 12, color },
        ),
      ]),
      ui.col({ key: "warm-hit", gap: 4 }, [
        txt(fmtPct(rate), { size: 28, weight: "semibold", tabular: true, color: "text-strong" }),
        txt("累计缓存命中率", { size: 12, color: "text-weak" }),
      ]),
      ui.col({ key: "warm-tokens", w: "full", gap: 6 }, [
        sectionHead("Token 统计", "累计"),
        ui.row({ key: "warm-token-grid", w: "full", gap: 6 }, [
          statCell("缓存读取", fmtTokens(sums.cacheRead)),
          statCell("未命中输入", fmtTokens(sums.input)),
          statCell("输出", fmtTokens(sums.output)),
        ]),
      ]),
      renderTrend(view, requests, view.dark, sideWidth),
      ui.divider(),
      ui.col({ key: "warm-ping", w: "full", gap: 6 }, [
        sectionHead("最近 ping"),
        ui.row({ key: "warm-ping-grid", w: "full", gap: 6 }, [
          statCell("结果", lp ? pingResultLabel(lp.result) : "—"),
          statCell("命中率", lp ? fmtPct(lp.hitRate) : "—"),
          statCell("耗时", lp && typeof lp.durationMs === "number" ? `${(lp.durationMs / 1000).toFixed(2)}s` : "—"),
        ]),
        ...(lp && lp.error
          ? [ui.row({ key: "warm-ping-error-row", w: "full", gap: 6 }, [statCell("错误", String(lp.error), { full: true })])]
          : []),
      ]),
      ui.col({ key: "warm-plan", w: "full", gap: 6 }, [
        sectionHead("计划"),
        ui.row({ key: "warm-plan-grid", w: "full", gap: 6 }, [
          statCell("下次 ping", nextText),
          statCell("窗口到期", expireText),
        ]),
      ]),
      ui.col({ key: "warm-config", w: "full", gap: 6 }, [
        sectionHead("配置"),
        statCell("模型", model, { full: true }),
        ui.row({ key: "warm-config-grid", w: "full", gap: 6 }, [
          statCell("interval", fmtDuration(snap.intervalMs)),
          statCell("duration", fmtDuration(snap.durationMs)),
        ]),
      ]),
      ],
    );

    return ui.col({ w: "full", h: "full", fill: "bg-base" }, [body]);
  }

  ctx.AddSlot({
    id: "header-icon",
    at: "session.header",
    order: 5,
    render: (view, props) => {
      const sessionId = props.sessionId;
      if (!sessionId) return null;
      const version = `${sessionId}:${changed.Version()}:${view.dark}`;
      return view.Memo("warm-header-icon", version, () => {
        const button = current.sessionId === sessionId ? current.button : null;
        const phase = button && button.phase ? button.phase : "off";
        const rate = button && button.hitRate ? button.hitRate.cumulative : undefined;
        const pct = typeof rate === "number" && Number.isFinite(rate) ? Math.max(0, Math.min(1, rate)) : 0;
        const color = ringColor(phase, view.dark);
        const glyphColor = phase === "off" ? stateColor("off", view.dark) : color;
        const track = view.dark ? STATE_COLORS.ringTrack.dark : STATE_COLORS.ringTrack.light;
        // 18px 画布、描边再细一点（viewBox 20 下 stroke 1.65、r≈9.18）
        const ringStroke = 1.65;
        const ringR = 10 - ringStroke / 2;
        const shapes = [
          { kind: "circle", center: [10, 10], radius: ringR, stroke: track, strokeWidth: ringStroke },
        ];
        if (pct > 0) {
          shapes.push({
            kind: "arc",
            center: [10, 10],
            radius: ringR,
            startAngle: -Math.PI / 2,
            endAngle: -Math.PI / 2 + Math.PI * 2 * pct,
            stroke: color,
            strokeWidth: ringStroke,
            cap: "round",
          });
        }
        shapes.push(...(phase === "stopped" ? moonOps(glyphColor) : sunOps(glyphColor, phase === "off")));
        const label = button
          ? `保温面板入口 · 累计缓存命中 ${fmtPct(rate)} · ${phaseLabel(phase)}`
          : "保温面板入口";
        return ui.box(
          {
            key: "warm-header",
            w: 26,
            h: 26,
            center: true,
            radius: 7,
            hover: "surface-hover",
            press: "surface-press",
            cursor: "pointer",
            role: "button",
            label,
            help: label,
            onPress: view.Handler(() => togglePanel(sessionId)),
          },
          [ui.canvas({ key: "warm-icon", w: 18, h: 18, viewBox: [20, 20], shapes })],
        );
      });
    },
  });

  ctx.AddPanel({
    id: "warm",
    title: "保温",
    description: "查看当前会话的保温状态、缓存命中率和开关",
    order: 40,
    width: 340,
    mobile: { title: "保温", order: 40, kind: "drawer" },
    onFocus: (props) => {
      if (props.sessionId) loadSnapshot(props.sessionId, props.directory);
    },
    onClose: () => {
      current.snapshot = null;
      changed.Fire();
    },
    render: (view, props) => {
      const sessionId = props.sessionId;
      const directory = props.directory;
      ensureSnapshot(sessionId, directory);
      // 读 SideWidth 会被宿主追踪；面板宽度变化时重新渲染趋势可见柱数
      const sideWidth = Layout.SideWidth();
      const version = `${sessionId}:${changed.Version()}:${view.dark}:${sideWidth}`;
      return view.Memo("warm-panel", version, () => renderPanel(view, sessionId, directory, sideWidth));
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
