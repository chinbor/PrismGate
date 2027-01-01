import type { PanelSchema } from '../pages/DeclarativePanelView.js';

export type PanelRuntimeState = {
  schema: PanelSchema | null;
  loading: boolean;
  error: string;
  dynamic: boolean;
};

export type PanelRequestToken = {
  key: string;
  seq: number;
};

export const EMPTY_PANEL_RUNTIME_STATE: Readonly<PanelRuntimeState> = Object.freeze({
  schema: null,
  loading: false,
  error: '',
  dynamic: false,
});

export function panelStateKey(pluginId?: string | null, panelId?: string | null): string {
  const pid = String(pluginId || '').trim();
  const id = String(panelId || pid).trim();
  if (!pid && !id) return '';
  return `${pid}::${id}`;
}

export type PanelStateController = {
  getActiveKey: () => string;
  setActiveKey: (key: string) => void;
  getState: (key: string) => PanelRuntimeState;
  getSnapshot: () => Record<string, PanelRuntimeState>;
  begin: (
    key: string,
    options?: { silent?: boolean; dynamic?: boolean; preserveSchema?: boolean },
  ) => PanelRequestToken;
  isCurrent: (token: PanelRequestToken) => boolean;
  commit: (token: PanelRequestToken, patch: Partial<PanelRuntimeState>) => boolean;
  setStatic: (key: string, options?: { dynamic?: boolean; error?: string }) => void;
  clear: (key: string) => void;
};

/**
 * 按 `(pluginId, panelId)` 隔离的动态面板运行时状态控制器。
 * 任何面板请求都绑定单调序号与目标面板键，切换面板或有新请求发出时自动丢弃过期/错配响应。
 */
export function createPanelStateController(
  onChange?: (snapshot: Record<string, PanelRuntimeState>) => void,
): PanelStateController {
  let activeKey = '';
  let seqCounter = 0;
  const latestSeq = new Map<string, number>();
  let states: Record<string, PanelRuntimeState> = {};

  const emit = () => {
    if (onChange) onChange({ ...states });
  };

  const setEntry = (key: string, next: PanelRuntimeState) => {
    states = { ...states, [key]: next };
    emit();
  };

  return {
    getActiveKey() {
      return activeKey;
    },
    setActiveKey(nextKey: string) {
      const normalized = String(nextKey || '').trim();
      if (activeKey && activeKey !== normalized) {
        // 切换面板时让旧面板的所有在途请求立即失效，避免迟到响应写入状态。
        seqCounter += 1;
        latestSeq.set(activeKey, seqCounter);
        const prev = states[activeKey];
        if (prev?.loading) {
          setEntry(activeKey, { ...prev, loading: false });
        }
      }
      activeKey = normalized;
    },
    getState(key: string): PanelRuntimeState {
      return states[key] || { ...EMPTY_PANEL_RUNTIME_STATE };
    },
    getSnapshot() {
      return { ...states };
    },
    begin(key: string, options = {}): PanelRequestToken {
      seqCounter += 1;
      const seq = seqCounter;
      latestSeq.set(key, seq);
      const prev = states[key] || EMPTY_PANEL_RUNTIME_STATE;
      const next: PanelRuntimeState = {
        schema: options.preserveSchema === false ? null : prev.schema,
        loading: options.silent ? prev.loading : true,
        error: options.silent ? prev.error : '',
        dynamic: options.dynamic ?? prev.dynamic,
      };
      setEntry(key, next);
      return { key, seq };
    },
    isCurrent(token: PanelRequestToken): boolean {
      if (!token.key) return false;
      if (latestSeq.get(token.key) !== token.seq) return false;
      if (activeKey && activeKey !== token.key) return false;
      return true;
    },
    commit(token: PanelRequestToken, patch: Partial<PanelRuntimeState>): boolean {
      if (!token.key) return false;
      if (latestSeq.get(token.key) !== token.seq) return false;
      if (activeKey && activeKey !== token.key) return false;
      const prev = states[token.key] || EMPTY_PANEL_RUNTIME_STATE;
      setEntry(token.key, {
        ...prev,
        ...patch,
      });
      return true;
    },
    setStatic(key: string, options = {}) {
      if (!key) return;
      seqCounter += 1;
      latestSeq.set(key, seqCounter);
      setEntry(key, {
        schema: null,
        loading: false,
        error: options.error ?? '',
        dynamic: Boolean(options.dynamic),
      });
    },
    clear(key: string) {
      if (!key) return;
      seqCounter += 1;
      latestSeq.set(key, seqCounter);
      if (Object.prototype.hasOwnProperty.call(states, key)) {
        const next = { ...states };
        delete next[key];
        states = next;
        emit();
      }
    },
  };
}
