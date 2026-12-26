// 保温面板：内容渲染与开关；由 init 在首次渲染前按需加载。
const ui = require("@opencode/ui");
const widgets = require("./widgets.js");
const theme = require("./theme.js");
const { createTrend } = require("./trend.js");

const { txt, sectionHead, statCell, isBlankIgnoredKey } = widgets;
const { STATE_COLORS, stateColor } = theme;

function createPanel({ state, fmt }) {
  const { current, changed, ensureSnapshot, runAction } = state;
  const { stopReasonLabel, fmtDateTime, phaseLabel, fmtPct, fmtTokens, fmtDuration, pingResultLabel } = fmt;
  const { renderTrend } = createTrend({ current, changed, fmt });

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
        renderTrend(view, requests, view.dark, sideWidth, snap.minHitRate),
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

  return { renderPanel };
}

module.exports = { createPanel };
