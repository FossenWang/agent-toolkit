// 状态配色与图标矢量图形。
const TREND_COLORS = {
  light: { bar: "#86bd99", low: "#d5d5d4", selected: "#3f8f62", hover: "#5aa67b", lowHover: "#a6a6a4" },
  dark: { bar: "#64a982", low: "#3b3b3a", selected: "#93cfa8", hover: "#b8e8c9", lowHover: "#6b6b69" },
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

module.exports = {
  TREND_COLORS,
  STATE_COLORS,
  stateColor,
  ringColor,
  sunOps,
  moonOps,
};
