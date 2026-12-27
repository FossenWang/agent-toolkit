// 窗口状态、RPC 同步与面板动作。
const RPC_ID = "warm-sessions";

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

function thrownError(err) {
  if (err && typeof err === "object" && typeof err.message === "string") return err.message;
  if (err !== undefined && err !== null) return String(err);
  return "请求失败";
}

function createState({ ctx, Server, Sessions, Layout, Toast }) {
  const changed = ctx.CreateSignal();
  const headerChanged = ctx.CreateSignal();
  let statusSeq = 0;
  let snapshotSeq = 0;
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

  function sameHeaderButton(left, right) {
    if (left == null || right == null) return left === right;
    return (
      left.sessionID === right.sessionID &&
      left.phase === right.phase &&
      left.cumHitRate === right.cumHitRate
    );
  }

  function setButton(button) {
    if (sameHeaderButton(current.button, button)) return;
    current.button = button;
    headerChanged.Fire();
  }

  function panelVisible(sessionId) {
    if (!sessionId) return false;
    const state = Layout.PanelState("warm", sessionId);
    return state === "visible" || state === "selected";
  }

  function loadStatus(sessionId, directory) {
    if (!sessionId) return;
    const seq = ++statusSeq;
    task.spawn(async () => {
      let res;
      try {
        res = await Server.RpcAsync(RPC_ID, "status", { sessionID: sessionId }, { directory });
      } catch {
        return;
      }
      if (seq !== statusSeq || !res || !res.ok || current.sessionId !== sessionId) return;
      const data = unwrapRpc(res);
      if (!data || typeof data !== "object") return;
      setButton(data);
    });
  }

  function loadSnapshot(sessionId, directory) {
    if (!sessionId || current.sessionId !== sessionId) return;
    if (current.snapshotLoading) {
      current.snapshotDirty = true;
      return;
    }
    current.snapshotLoading = true;
    const seq = ++snapshotSeq;
    task.spawn(async () => {
      let res;
      let failure;
      try {
        res = await Server.RpcAsync(RPC_ID, "snapshot", { sessionID: sessionId }, { directory });
      } catch (err) {
        failure = err;
      }
      if (seq !== snapshotSeq || current.sessionId !== sessionId) return;
      current.snapshotLoading = false;
      // 加载期间又有新刷新请求：丢弃本次过期响应，直接重新加载，避免用旧数据覆盖状态。
      if (current.snapshotDirty) {
        current.snapshotDirty = false;
        loadSnapshot(sessionId, directory);
        return;
      }
      if (failure === undefined && res && res.ok) {
        const snap = unwrapRpc(res);
        if (snap && typeof snap === "object") {
          current.snapshot = snap;
          setButton({
            sessionID: snap.sessionID,
            phase: snap.phase,
            ...(snap.cumHitRate === undefined ? {} : { cumHitRate: snap.cumHitRate }),
          });
        }
      } else if (!current.snapshot) {
        current.snapshot = { error: failure === undefined ? rpcError(res) : thrownError(failure) };
      }
      changed.Fire();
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
    headerChanged.Fire();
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

  function dismissSelection() {
    if (current.selectedRequest === null) return;
    current.previewRequest = current.selectedRequest;
    current.selectedRequest = null;
    changed.Fire();
  }

  function resetSnapshot() {
    current.snapshot = null;
    changed.Fire();
  }

  function runAction(method) {
    const sessionId = current.sessionId;
    const directory = current.directory;
    if (!sessionId || current.busy) return;
    current.busy = true;
    changed.Fire();
    task.spawn(async () => {
      let res;
      let failure;
      try {
        res = await Server.RpcAsync(RPC_ID, method, { sessionID: sessionId }, { directory });
      } catch (err) {
        failure = err;
      }
      if (current.sessionId === sessionId) {
        current.busy = false;
        changed.Fire();
      }
      if (failure !== undefined) {
        Toast.Error(method === "enable" ? "开启保温失败" : "关闭保温失败", thrownError(failure));
      } else if (!res || !res.ok) {
        Toast.Error(method === "enable" ? "开启保温失败" : "关闭保温失败", rpcError(res));
      }
      if (current.sessionId === sessionId) {
        loadStatus(sessionId, directory);
        if (panelVisible(sessionId)) loadSnapshot(sessionId, directory);
      }
    });
  }

  function connect() {
    Server.OnEvent("rpc.warm-sessions.changed").Connect((event) => {
      const raw = event && event.data;
      const data = raw && (raw.sessionID ? raw : raw.data);
      if (!data || data.sessionID !== current.sessionId) return;
      setButton({
        sessionID: data.sessionID,
        phase: data.phase,
        ...(data.cumHitRate === undefined ? {} : { cumHitRate: data.cumHitRate }),
      });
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
  }

  return {
    changed,
    headerChanged,
    current,
    loadSnapshot,
    ensureSnapshot,
    togglePanel,
    dismissSelection,
    resetSnapshot,
    runAction,
    connect,
  };
}

module.exports = { createState };
