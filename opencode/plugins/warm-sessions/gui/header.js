// 会话头部入口：保温状态环与中心标记。
const ui = require("@opencode/ui");
const theme = require("./theme.js");

const { STATE_COLORS, stateColor, ringColor, sunOps, moonOps } = theme;

function registerHeader(ctx, { state, fmt }) {
  const { current, headerChanged, togglePanel } = state;
  const { fmtPct, phaseLabel } = fmt;

  ctx.AddSlot({
    id: "header-icon",
    at: "session.header",
    order: 5,
    render: (view, props) => {
      const sessionId = props.sessionId;
      if (!sessionId) return null;
      const version = `${sessionId}:${headerChanged.Version()}:${view.dark}`;
      return view.Memo("warm-header-icon", version, () => {
        const button = current.sessionId === sessionId ? current.button : null;
        const phase = button && button.phase ? button.phase : "off";
        const rate = button && button.cumHitRate !== undefined ? button.cumHitRate : undefined;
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
}

module.exports = { registerHeader };
