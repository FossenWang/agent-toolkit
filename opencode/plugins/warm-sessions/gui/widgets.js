// 面板共享 UI 基础件。
const ui = require("@opencode/ui");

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

module.exports = {
  txt,
  isBlankIgnoredKey,
  sectionHead,
  statCell,
  compactButton,
};
