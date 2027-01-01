import type { PluginEvent, SystemEventName } from '../../plugin-sdk/index.js';
// @ts-expect-error SDK 校验模块没有独立的 .d.mts 声明
import { SYSTEM_EVENTS } from '../../plugin-sdk/validation.mjs';
import type { ResolvedPluginEntry } from './plugin-registry.js';

export { SYSTEM_EVENTS };

type Subscriber = Pick<ResolvedPluginEntry, 'id' | 'enabled' | 'manifest' | 'layer'>;
type EventBusOptions = {
  entries: () => readonly Subscriber[];
  invoke: (id: string, event: PluginEvent, signal: AbortSignal) => Promise<void> | void;
  timeoutMs?: number;
  onError?: (id: string, type: SystemEventName, timedOut: boolean) => void;
};

// 兼容大小写、请求头、蛇形字段及 accessToken 等复合名称。禁止调用对象自带的 toJSON。
const sensitive = /apikey|token|cookie|password|authorization|secret|credential/i;
function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 20) return null;
  if (Array.isArray(value)) return value.map(item => sanitize(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !sensitive.test(key.replace(/[^a-z0-9]/gi, '')) && key !== '__proto__')
      .map(([key, item]) => [key, sanitize(item, depth + 1)]));
  }
  return ['string', 'number', 'boolean'].includes(typeof value) ? value : null;
}

export class PluginEventBus {
  private readonly options: EventBusOptions;

  constructor(options: EventBusOptions) {
    this.options = options;
  }

  /** 先复制脱敏快照，下一轮再查当前启用状态。调用方无需等待订阅者。 */
  publish(type: SystemEventName, payload: Record<string, unknown>, source?: string): void {
    if (!SYSTEM_EVENTS.includes(type)) return;
    const event = { type, timestamp: Date.now(), payload: sanitize(payload) as Record<string, unknown> };
    setImmediate(() => {
      for (const { id, manifest, enabled, layer } of this.options.entries()) {
        if (id === source || !enabled || manifest.adapter === 'node-stdio' || manifest.runtime ||
            !(manifest.codePlugin === true || (layer === 'builtin' && manifest.entry)) ||
            !Array.isArray(manifest.contributes?.events) || !manifest.contributes.events.includes(type)) continue;
        void this.dispatch(id, structuredClone(event));
      }
    });
  }

  private async dispatch(id: string, event: PluginEvent) {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    try {
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(controller.signal.reason);
        }, this.options.timeoutMs ?? 5000);
      });
      await Promise.race([deadline, this.options.invoke(id, event, controller.signal)]);
    } catch {
      // 不转发异常文本，插件可能把上下文或凭据拼进错误信息。
      this.options.onError?.(id, event.type, controller.signal.aborted);
    } finally {
      clearTimeout(timer);
    }
  }
}
