export interface AccountSummary {
  total: number;
  ready: number;
  warn: number;
  disabled: number;
  state: 'ok' | 'warn' | 'missing' | 'unknown';
  summary: string;
}

export interface PluginGuide {
  id: string;
  title: string;
  description: string;
  url?: string;
  urlLabel?: string;
  localFile?: string;
  localLabel?: string;
}

export interface PluginStatus {
  id: string;
  running: boolean;
  account: AccountSummary;
  guides?: PluginGuide[];
}

export interface PluginContext {
  pluginDir: string;
  manifest: Record<string, unknown>;
  store: {
    read: (key: string) => any;
    save: (key: string, value: any) => void;
  };
}

export interface PrismGatePlugin {
  id: string;
  service?: string;
  port?: number;
  guides?: (ctx: PluginContext) => PluginGuide[];
  isRunning?: (ctx: PluginContext) => Promise<boolean>;
  status: (ctx: PluginContext) => Promise<PluginStatus>;
  power?: (ctx: PluginContext, op: 'start' | 'stop') => Promise<boolean>;
  models: (ctx: PluginContext) => Promise<Array<{ id: string; category: string; computeTier?: string; notebookUrl?: string }>>;
  execute?: (ctx: PluginContext, body: { model: string; [field: string]: unknown }) => Promise<{ status: number; body: unknown }>;
  testModel?: (ctx: PluginContext, args: { model: string; prompt: string }) => Promise<any>;
  accounts: (ctx: PluginContext, op: string, args?: Record<string, unknown>) => Promise<any>;
}

export function summarizeAccounts(items?: Array<{ enabled?: boolean; status?: string }>): AccountSummary;
export function definePlugin(plugin: PrismGatePlugin): PrismGatePlugin;
export function createOpenAIHttpPlugin(spec: {
  id: string;
  baseUrl: string;
  capabilities?: string[];
  guides?: (ctx: PluginContext) => PluginGuide[];
}): PrismGatePlugin;
