// 文案与本地时间格式化；时区服务由 init 注入，避免模块级可变全局。
function createFormat({ i18n = null, system = null } = {}) {
  function pad2(n) {
    return String(n).padStart(2, "0");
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

  return {
    phaseLabel,
    pingResultLabel,
    stopReasonLabel,
    fmtPct,
    fmtTokens,
    fmtInt,
    fmtDuration,
    fmtDateTime,
    fmtLocalClock,
  };
}

module.exports = { createFormat };
