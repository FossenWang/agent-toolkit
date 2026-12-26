// 命中率趋势组件：窗口、滑条、柱图与明细交互。
const ui = require("@opencode/ui");
const widgets = require("./widgets.js");
const theme = require("./theme.js");

const { txt, sectionHead, statCell, compactButton, isBlankIgnoredKey } = widgets;
const { TREND_COLORS } = theme;

const TREND_BAR_W = 5;
const TREND_GAP = 2;
const TREND_H = 46;

function createTrend({ current, changed, fmt }) {
  const { fmtPct, fmtInt, fmtLocalClock } = fmt;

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
    const travel = Math.max(0, inner - thumbW);
    const thumbX = enabled ? Math.round(frac * travel) : 0;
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
      // 事件坐标相对整条滑轨；按滑块中心对齐指针，避免拖到 thumb 上时按 thumb 自身坐标的反馈抖动
      const pointerFrac = Math.max(0, Math.min(1, fraction));
      const fracOnTrack = travel > 0 ? Math.max(0, Math.min(1, (pointerFrac * inner - thumbW / 2) / travel)) : pointerFrac;
      const clamped = Math.max(0, Math.min(win.maxStart, Math.round(fracOnTrack * win.maxStart)));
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
        }),
      ],
    );
  }

  function renderTrend(view, requests, dark, sideWidth, minHitRate) {
    const total = requests.length;
    const win = trendWindow(total, sideWidth);
    const colors = dark ? TREND_COLORS.dark : TREND_COLORS.light;
    const rangeText = total === 0 ? "共 0 个请求" : `请求 ${win.start + 1}–${win.end} / 共 ${total}`;
    const bars = [];
    for (let i = win.start; i < win.end; i += 1) {
      const request = requests[i];
      const rate = Math.max(0, Math.min(1, request.hitRate));
      const selected = current.selectedRequest === i;
      const threshold = typeof minHitRate === "number" ? minHitRate : 0.8;
      const low = rate < threshold;
      const color = selected ? colors.selected : low ? colors.low : colors.bar;
      const hoverColor = low ? colors.lowHover : colors.hover;
      // 每列 7px（5px 柱 + 2px 间距），整列可悬停/点击
      const bar = ui.box({
        key: `bar-${i}`,
        w: TREND_BAR_W,
        h: Math.max(2, Math.round(TREND_H * rate)),
        fill: color,
        hover: selected ? color : hoverColor,
        corners: [2, 2, 0, 0],
      });
      const cell = ui.col(
        {
          key: `bar-cell-${i}`,
          w: TREND_BAR_W + TREND_GAP,
          h: TREND_H,
          justify: "end",
          hover: dark ? "#ffffff26" : "#00000014",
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

  return { renderTrend };
}

module.exports = { createTrend };
