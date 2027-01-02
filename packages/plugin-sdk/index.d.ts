export type PluginCapability = 'text' | 'image' | 'video' | 'music' | 'speech' | 'audio' | 'transcribe' | 'web' | 'build';

export type PluginKind = 'provider' | 'theme' | 'panel' | 'middleware';

export type ThemeVariant = Record<string, string> | { tokens: Record<string, string> };

export interface PluginThemeEffects {
  preset: 'none' | 'particles' | 'aurora' | 'grid-pulse' | 'rain' | 'spotlight';
  opacity?: number;
  speed?: number;
  density?: number;
  interactive?: boolean;
  colors?: string[];
}

export interface PluginThemeContribution {
  id: string;
  name: string;
  mode: 'dark' | 'light' | 'dual';
  tokens?: Record<string, string>;
  variants?: { dark: ThemeVariant; light: ThemeVariant };
  css?: string;
  effects?: PluginThemeEffects;
}

export type MiddlewareHook = 'pre-route' | 'pre-generate' | 'post-generate' | 'on-task-error';
export interface PluginMiddlewareContribution {
  hooks: MiddlewareHook[];
  order?: number;
  timeoutMs?: number;
}

export type PanelAction = {
  label: string;
  variant?: 'default' | 'primary' | 'ghost' | 'danger';
  payload?: Record<string, unknown>;
} & ({ actionId: string } | { id: string });
export type PanelField = {
  label: string;
  type?: 'text' | 'number' | 'checkbox' | 'textarea' | 'select';
  placeholder?: string;
  value?: string | number | boolean;
  defaultValue?: string | number | boolean;
  required?: boolean;
  options?: Array<string | { label: string; value: string }>;
} & ({ name: string } | { key: string });

export type PluginPanelBlock =
  | ({ type: 'actions'; title?: string } & ({ items: PanelAction[] } | { actions: PanelAction[] }))
  | ({ type: 'form'; title?: string; fields: PanelField[]; submitLabel?: string } &
      ({ actionId: string } | { submitActionId: string }))
  | {
      type: 'stats';
      items: Array<{ label: string; value: string; hint?: string }>;
    }
  | {
      type: 'notice';
      tone?: 'info' | 'warn' | 'success';
      text: string;
    }
  | {
      type: 'kv';
      title?: string;
      items: Array<{ key: string; value: string; copyable?: boolean }>;
    }
  | {
      type: 'table';
      title?: string;
      columns: string[];
      rows: string[][];
    }
  | {
      type: 'markdown';
      content: string;
    };

export interface PluginPanelSchema {
  title?: string;
  subtitle?: string;
  description?: string;
  blocks: PluginPanelBlock[];
}

export interface PluginPanelContribution {
  label: string;
  group?: 'workspace' | 'manage' | 'extensions';
  order?: number;
  refreshable?: boolean;
  icon?: string;
  schema?: PluginPanelSchema;
}

export type QuotaState = 'ok' | 'low' | 'exhausted' | 'unknown';

export interface PluginPermissions {
  network?: string[];
  cli?: string[];
  browser?: boolean;
  filesystem?: 'none' | 'plugin-data' | 'host';
}

export interface PluginPrerequisiteInstall {
  manager: 'pip' | 'npm' | 'uv';
  package: string;
}

export interface PluginPrerequisiteRegistry {
  type: 'pypi' | 'npm';
  package: string;
}

export interface PluginPrerequisite {
  kind: 'cli' | 'env';
  name: string;
  label?: string;
  hint?: string;
  command?: string;
  optional?: boolean;
  versionArgs?: string[];
  install?: PluginPrerequisiteInstall;
  registry?: PluginPrerequisiteRegistry;
  postInstallHint?: string;
}

export interface PluginUsage {
  summary: string;
  steps: string[];
  note?: string;
}

export interface PluginSecurityFinding {
  severity: 'high' | 'medium' | 'low';
  code: string;
  file: string;
  message: string;
}

export interface PluginSecurityReport {
  level: 'pass' | 'warn' | 'block';
  findings: PluginSecurityFinding[];
}

export interface HostCompatibilityResult {
  compatible: boolean;
  minHostVersion?: string;
  currentHostVersion?: string;
  reason?: string;
}

export interface PluginTier {
  id: string;
  label?: string;
  rank: number;
  tone?: 'info' | 'warn' | 'success' | 'muted' | 'accent';
}

export type ConfigField = {
  key: string;
  label: string;
  description?: string;
  placeholder?: string;
} & (
  | { type: 'boolean'; default?: boolean }
  | { type: 'string' | 'color'; default?: string }
  | { type: 'number'; min?: number; max?: number; step?: number; default?: number }
  | { type: 'select'; options: Array<{ label: string; value: string }>; default?: string }
);

export type SystemEventName = 'account.changed' | 'quota.changed' | 'task.started' | 'task.finished'
  | 'task.failed' | 'theme.changed' | 'plugin.lifecycle';
export const SYSTEM_EVENTS: readonly SystemEventName[];
export interface PluginEvent {
  type: SystemEventName;
  timestamp: number;
  payload: Record<string, unknown>;
}
export interface PluginContributions {
  views?: Array<{ id: string; title: string; icon?: string; placement?: string; order?: number }>;
  commands?: Array<{
    id: string;
    title: string;
    category?: string;
    shortcut?: string;
    description?: string;
    keywords?: string[];
    pageKey?: string;
    panelId?: string;
    actionId?: string;
  }>;
  settings?: ConfigField[];
  events?: SystemEventName[];
  mediaResolvers?: string[];
}
export function validateContributions(value: unknown): PluginContributions;
export interface ResolvedContributions extends Required<PluginContributions> {
  themes: PluginThemeContribution[];
  middleware: PluginMiddlewareContribution[];
}
export interface ContributionSummary {
  contributions: Array<ResolvedContributions & { pluginId: string }>;
  missingDependencies: string[];
}

export interface PluginManifest {
  id: string;
  name: string;
  family?: string;
  version: string;
  minHostVersion?: string;
  protocolVersion: 1;
  pluginKind?: PluginKind;
  contributes?: PluginContributions;
  configSchema?: ConfigField[];
  provides?: string[];
  requires?: string[];
  optionalDependencies?: string[];
  theme?: PluginThemeContribution;
  panel?: PluginPanelContribution;
  middleware?: PluginMiddlewareContribution;
  adapter?: string;
  entry?: string;
  capabilities?: PluginCapability[];
  service?: string;
  accountDriver?: 'web' | 'web+api-key' | 'api-key' | 'device-oauth' | 'none';
  runtime?: {
    type: 'openai-http';
    baseUrl: string;
  };
  summary?: string;
  notices?: string[];
  riskNote?: string;
  usage?: PluginUsage;
  permissions?: PluginPermissions;
  mediaHosts?: string[];
  accountPrompt?: {
    title?: string;
    identifierLabel?: string;
    identifierPlaceholder?: string;
    syncLabel?: string;
    labelField?: { label?: string; placeholder?: string };
    secretField?: { label?: string; placeholder?: string };
    hideBaseUrl?: boolean;
    extraFields?: Array<{
      key: string;
      label: string;
      type?: 'string' | 'password' | 'number' | 'boolean' | 'select' | 'textarea';
      default?: string;
      options?: Array<{ value: string; label: string; description?: string }>;
      min?: number;
      max?: number;
      step?: number;
      placeholder?: string;
      description?: string;
      optional?: boolean;
    }>;
  };
  creditsDisplay?: { label?: string; unit?: string; currency?: string };
  identityMissingHint?: string;
  tiers?: PluginTier[];
  prerequisites?: PluginPrerequisite[];
  panelIcon?: string;
  [key: string]: unknown;
}

export interface AccountSummary {
  total: number;
  ready: number;
  warn: number;
  disabled: number;
  state: 'ok' | 'warn' | 'missing' | 'unknown';
  summary: string;
}

export interface AccountQuotaItem {
  label: string;
  remaining: number;
  total: number;
  unit?: string;
  /** 默认仅展示。hard 需要指定模型或模态，多项条件必须同时匹配。 */
  enforcement?: 'hard' | 'display';
  modelId?: string;
  category?: string;
  modality?: string;
  /** 模型 ID 或模态名称 */
  scope?: string;
}

export interface AccountInfo {
  source?: string;
  checkedAt: number;
  quotaState?: QuotaState;
  tier: string | null;
  refreshAt?: number;
  expiresAt: number | null;
  credits: number | null;
  creditsLabel?: string;
  creditsUnit?: string;
  creditsCurrency?: string;
  metrics?: { key: string; label: string; value: string | number; unit?: string; pct?: number }[];
  identityMissingHint?: string;
  tiers?: PluginTier[];
  /** @deprecated 历史兼容字段，只减不增；新插件请统一使用 metrics[] 声明通用指标。 */
  computeUnits?: number;
  /** @deprecated 历史兼容字段，只减不增；新插件请统一使用 metrics[] 声明通用指标。 */
  unitsPerHour?: number;
  tokens?: number;
  quotas?: AccountQuotaItem[];
  /** @deprecated 历史兼容字段，只减不增；新插件请统一使用 metrics[] 声明通用指标。 */
  runtimeCount?: number;
  /** @deprecated 历史兼容字段，只减不增；新插件请统一使用 metrics[] 或 note 展示。 */
  eligibleGpus?: string[];
  modelCount: number | null;
  note: string;
}

export interface AccountRecord {
  id: string;
  label: string;
  identity?: string;
  mode?: 'web' | 'api-key' | 'device-oauth';
  profileId?: string;
  baseUrl?: string;
  enabled: boolean;
  status: string;
  statusReason?: string;
  modelCount?: number;
  modelsUpdatedAt?: number;
  accountInfo?: AccountInfo;
  meta?: Record<string, string>;
}

export interface StoredAccount extends AccountRecord {
  revision?: string;
  apiKey?: string;
  session?: Record<string, unknown>;
  sessionRevision?: string;
  tier?: string;
  quotaState?: QuotaState;
  quota?: { remaining?: number; total?: number };
  quotas?: AccountQuotaItem[];
  cachedModels?: ModelInfo[];
  discoveryRevision?: string;
  updatedAt?: number;
}

export interface PluginGuide {
  id: string;
  kind?: string;
  profileScoped?: boolean;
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
  webUrl?: string;
  accountDriver?: PluginManifest['accountDriver'];
  usage?: PluginUsage;
  defaultUrl?: string;
  supportsWebAuth?: boolean;
}

export interface WebFetchInit {
  method?: string;
  headers?: Record<string, string>;
  redirect?: 'follow' | 'error' | 'manual';
  body?: string | Uint8Array | Buffer;
}

export interface WebFetchResponse {
  status: number;
  ok: boolean;
  url: string;
  headers: Record<string, string | string[]>;
  buffer: () => Buffer;
  text: () => string;
  json: () => any;
}

export interface WebEvalOptions {
  passive?: boolean;
  reload?: boolean;
  initScript?: string;
}

export interface PluginStore {
  read: (key: string) => any;
  save: (key: string, value: any) => void;
}

export interface PluginContext {
  pluginDir: string;
  manifest: PluginManifest;
  store: PluginStore;
  config: { get(): Record<string, unknown> };
  accounts: {
    list(): Array<StoredAccount & { revision: string }>;
    /** 成功后生成新 revision，账号不存在或版本已变化则返回 false。 */
    update(accountId: string, expectedRevision: string,
      patch: Partial<Omit<StoredAccount, 'id' | 'revision'>> & Record<string, unknown>): boolean;
  };
  lifecycle: { isRunning(): boolean };
  contributions: { list(): ContributionSummary };
  webFetch?: (profileId: string, url: string, init?: WebFetchInit) => Promise<WebFetchResponse>;
  webEval?: (profileId: string, url: string, script: string, opts?: WebEvalOptions) => Promise<any>;
}

export type ExtensionContext = Pick<PluginContext, 'manifest' | 'store' | 'accounts' | 'lifecycle' | 'contributions'> & {
  config: PluginContext['config'] & Record<string, unknown>;
};
export interface MiddlewarePayload {
  action: 'execute';
  request: { body?: Record<string, unknown>; [key: string]: unknown };
  result?: { body?: Record<string, unknown>; [key: string]: unknown };
  error?: string;
}

export interface MiddlewarePlugin {
  onEvent?(ctx: ExtensionContext, event: PluginEvent): void | Promise<void>;
  id?: string;
  middleware(ctx: ExtensionContext, hook: MiddlewareHook, payload: MiddlewarePayload):
    Partial<MiddlewarePayload> | void | Promise<Partial<MiddlewarePayload> | void>;
}

export interface PanelPlugin {
  onEvent?(ctx: ExtensionContext, event: PluginEvent): void | Promise<void>;
  id?: string;
  panelQuery?(ctx: ExtensionContext, args: Record<string, unknown>): PluginPanelSchema | Promise<PluginPanelSchema>;
  panelAction?(ctx: ExtensionContext, args: { actionId: string; payload: unknown }): unknown;
}

export interface ModelAccountOption {
  accountId: string;
  tier: string | null;
  requiredTier: string | null;
  quotaState: QuotaState;
  unavailableReason: 'offline' | 'tier' | 'exhausted' | 'busy' | null;
}

export interface ModelInfo {
  id: string;
  category: string;
  title?: string;
  computeTier?: string;
  guideUrl?: string;
  offlineGuide?: string | { label?: string; detail?: string };
  badge?: string | { label: string; accent?: boolean; title?: string };
  canTestWhenOffline?: boolean;
  tier?: string | null;
  requiredTier?: string | null;
  quotaState?: QuotaState;
  quota?: { remaining?: number; total?: number };
  remaining?: number;
  quotas?: AccountQuotaItem[];
  eligibleAccountCount?: number;
  totalAccountCount?: number;
  accountId?: string;
  accountIds?: string[];
  accountOptions?: ModelAccountOption[];
  unavailableReason?: 'offline' | 'tier' | 'exhausted' | 'busy' | null;
  source?: 'live' | 'cached' | 'capability' | string;
  offline?: boolean;
  allowed?: boolean;
  enabled?: boolean;
  [key: string]: unknown;
}

export interface WebCookie {
  name: string;
  value: string | number | boolean;
  domain?: string;
  path?: string;
  [key: string]: unknown;
}

export interface WebAuthConfig {
  webUrl?: string;
  cookieDomains: string[];
  requiredCookies: string[] | string[][];
  externalBrowserAuth?: boolean;
}

export interface SyncWebAccountArgs {
  profileId: string;
  label?: string;
  cookies?: WebCookie[];
  currentUrl?: string;
  interactive?: boolean;
  manual?: boolean;
  refreshInfo?: boolean;
}

export interface SyncWebAccountResult {
  ok: boolean;
  label: string;
  closeLogin: boolean;
  profileDir?: string;
}

export interface ExternalLoginResult {
  ok: boolean;
  label?: string;
  cookies?: WebCookie[];
  currentUrl?: string;
  profileDir?: string;
  error?: string;
}

export interface ExternalKeepaliveResult {
  ok: boolean;
  label?: string;
  cookies?: WebCookie[];
  currentUrl?: string;
  failure?: 'expired' | 'verification' | 'network' | 'error';
  error?: string;
}

export type PluginEndpoint =
  | { execution: 'plugin'; accountId: string; baseUrl?: string; revision?: string; profileId?: string; mode?: string }
  | { execution: 'openai-http'; accountId: string; baseUrl: string; apiKey: string; revision?: string; mode?: string }
  | { mode: 'web'; accountId: string; profileId: string; baseUrl: string; revision: string }
  | { mode: 'stdio'; accountId: string; baseUrl: string }
  | { mode?: 'api-key'; apiKey: string; accountId: string; baseUrl: string; revision?: string };

export interface PluginExecuteRequest {
  revision?: string;
  model: string;
  accountId?: string;
  profileId?: string;
  webRevision?: string;
  kind?: string;
  /** 本地运行标识（可选）。 */
  runId?: string;
  /** 轮询已有异步任务时非空；存在时插件须仅使用 remote 查询原任务，禁止重提。 */
  task?: unknown;
  /** 上游可恢复任务号；轮询时由宿主原样传回。 */
  remote?: string;
  body?: Record<string, unknown>;
  [field: string]: unknown;
}

export interface PluginExecuteResult {
  status?: number;
  /** Optional bounded idle grace for an initial 202 processing result with a remote ID. */
  keepAliveMs?: number;
  body?: any;
  audio?: unknown;
  delegateHttp?: boolean;
  markSessionFailure?: 'expired' | 'verification' | 'network' | 'error';
  invalidateModels?: boolean;
  [key: string]: unknown;
}

export interface WebProviderOptions {
  id: string;
  webUrl: string;
  defaultUrl?: string;
  cookieDomains?: string[];
  requiredCookies?: string[] | string[][];
  externalBrowserAuth?: boolean;
  googleIdentity?: boolean;
  accountInfoNote?: string;
  loginReady?: (page: URL) => boolean;
  pageIdentity?: (origin: string, mask: (value: string) => string | null, reveal: boolean) => string | null;
  externalIdentity?: (
    ctx: PluginContext,
    args: { profileId: string; account?: StoredAccount; refresh: boolean; reveal: boolean },
  ) => Promise<string | null | undefined> | string | null | undefined;
  extractSession?: (
    ctx: PluginContext,
    args: { cookies: WebCookie[]; currentUrl: string; profileId: string; label?: string },
  ) => Promise<{ session: Record<string, unknown>; label?: string }> | { session: Record<string, unknown>; label?: string };
  readAccountInfo?: (
    ctx: PluginContext,
    args: { profileId: string; session: Record<string, unknown> },
  ) => Promise<Partial<AccountInfo> | null | undefined> | Partial<AccountInfo> | null | undefined;
  models?: (ctx: PluginContext, account: StoredAccount) => Promise<ModelInfo[]> | ModelInfo[];
  discoverModels?: (ctx: PluginContext, account: StoredAccount) => Promise<ModelInfo[]> | ModelInfo[];
  execute?: (
    ctx: PluginContext,
    req: PluginExecuteRequest & {
      account: StoredAccount;
      saveSession: (nextSession: Record<string, unknown>) => void;
    },
  ) => Promise<PluginExecuteResult>;
  testModel?: (
    ctx: PluginContext,
    args: { model: string; prompt: string; kind?: string; account: StoredAccount },
  ) => Promise<any>;
  guides?: (ctx: PluginContext) => PluginGuide[];
  externalLogin?: (ctx: PluginContext, args: Record<string, unknown>) => Promise<ExternalLoginResult>;
  externalKeepalive?: (
    ctx: PluginContext,
    args: { profileId?: string; accountId?: string },
  ) => Promise<ExternalKeepaliveResult>;
  onRemoveAccount?: (
    ctx: PluginContext,
    args: { accountId?: string; profileId?: string },
  ) => Promise<void> | void;
}

export interface PrismGatePlugin {
  onEvent?(ctx: PluginContext, event: PluginEvent): void | Promise<void>;
  id: string;
  service?: string;
  port?: number;
  guides?: (ctx: PluginContext) => PluginGuide[];
  isRunning?: (ctx: PluginContext) => Promise<boolean>;
  status: (ctx: PluginContext) => Promise<PluginStatus>;
  power?: (ctx: PluginContext, op: 'start' | 'stop') => Promise<boolean>;
  endpoint?: (
    ctx: PluginContext,
    args?: { accountId?: string },
  ) => PluginEndpoint | Promise<PluginEndpoint>;
  models: (
    ctx: PluginContext,
    args?: { accountId?: string; pausedAccountIds?: string[]; force?: boolean },
  ) => Promise<ModelInfo[]>;
  refreshModels?: (
    ctx: PluginContext,
    args?: { accountId?: string; pausedAccountIds?: string[] },
  ) => Promise<ModelInfo[]>;
  syncWebAccount?: (ctx: PluginContext, args?: SyncWebAccountArgs) => Promise<SyncWebAccountResult>;
  webAuthConfig?: (ctx?: PluginContext) => WebAuthConfig;
  externalLogin?: (ctx: PluginContext, args?: Record<string, unknown>) => Promise<ExternalLoginResult>;
  externalKeepalive?: (
    ctx: PluginContext,
    args?: { profileId?: string; accountId?: string; manual?: boolean; refreshInfo?: boolean; label?: string },
  ) => Promise<ExternalKeepaliveResult | SyncWebAccountResult>;
  execute?: (ctx: PluginContext, body: PluginExecuteRequest) => Promise<PluginExecuteResult>;
  executeStream?: (ctx: PluginContext, body: PluginExecuteRequest) => AsyncIterable<unknown> | Promise<PluginExecuteResult>;
  cancel?: (ctx: PluginContext, args?: { id?: string; [key: string]: unknown }) => Promise<boolean | void>;
  testModel?: (ctx: PluginContext, args: { model: string; prompt: string; kind?: string }) => Promise<any>;
  /** 设备授权登录起步（accountDriver: 'device-oauth'）。 */
  deviceAuthStart?: (ctx: PluginContext, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** 设备授权登录轮询（accountDriver: 'device-oauth'）。 */
  deviceAuthPoll?: (ctx: PluginContext, args?: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** 账号管理入口；标准 op 闭集含 accounts（列表） / addAccount / updateAccount / toggleAccount / removeAccount / sync / revealIdentity（设备授权可含 login / poll / submitCode）。 */
  accounts: (ctx: PluginContext, op: string, args?: Record<string, unknown>) => Promise<any>;
}

export interface PluginFactoryTools {
  provider: typeof provider;
  webProvider: typeof webProvider;
  buildCookieHeader: typeof buildCookieHeader;
  cookieMap: typeof cookieMap;
  buildSapisidAuth: typeof buildSapisidAuth;
  failoverError: typeof failoverError;
}

export function summarizeAccounts(items?: Array<{ enabled?: boolean; status?: string }>): AccountSummary;
export function definePlugin(plugin: PrismGatePlugin): PrismGatePlugin;
export function definePlugin<T extends (MiddlewarePlugin | PanelPlugin) & { id: string }>(plugin: T): T;
export function createOpenAIHttpPlugin(spec: {
  id: string;
  baseUrl: string;
  capabilities?: string[];
  guides?: (ctx: PluginContext) => PluginGuide[];
}): PrismGatePlugin;
export function webProvider(spec: WebProviderOptions): PrismGatePlugin;
export function provider(spec: {
  id: string;
  webUrl?: string;
  defaultUrl?: string;
  guides?: (ctx: PluginContext) => PluginGuide[];
}): PrismGatePlugin;
export function buildCookieHeader(cookies?: WebCookie[]): string;
export function cookieMap(cookies?: WebCookie[]): Map<string, string>;
export function buildSapisidAuth(cookies: WebCookie[], origin: string): string;
export function normalizeBaseUrl(value: string): string;

export interface MockStore extends PluginStore {
  snapshot: () => Record<string, any>;
}

export interface MockWebFetchCall {
  profileId: string;
  url: string;
  init: WebFetchInit;
}

export interface MockWebFetchRouteResult {
  ok?: boolean;
  status?: number;
  url?: string;
  headers?: Record<string, string | string[]>;
  body?: unknown;
  text?: string | (() => string);
  json?: unknown;
  buffer?: () => Buffer;
}

export type MockWebFetchHandler = (
  url: string,
  init?: WebFetchInit,
  profileId?: string,
) => Promise<MockWebFetchRouteResult | unknown> | MockWebFetchRouteResult | unknown;

export type MockWebFetchRoutes =
  | Record<string, MockWebFetchRouteResult | MockWebFetchHandler | unknown>
  | MockWebFetchHandler;

export interface MockWebFetchFn {
  (profileId: string, url: string, init?: WebFetchInit): Promise<WebFetchResponse>;
  (url: string, init?: WebFetchInit): Promise<WebFetchResponse>;
  calls: MockWebFetchCall[];
}

export interface MockPluginContextOptions {
  id?: string;
  name?: string;
  manifest?: Partial<PluginManifest>;
  accounts?: Array<Partial<StoredAccount>>;
  store?: PluginStore;
  webFetch?: MockWebFetchFn | MockWebFetchRoutes;
  webEval?: (profileId: string, url: string, script: string, opts?: WebEvalOptions) => Promise<any>;
  dataDir?: string;
}

export interface MockPluginContext extends PluginContext {
  dataDir: string;
  webFetch: MockWebFetchFn;
  webEval: (profileId: string, url: string, script: string, opts?: WebEvalOptions) => Promise<any>;
}

export type FailoverCooldownScope = 'model' | 'account';

export interface FailoverErrorOptions {
  status?: 429 | 403;
  scope?: FailoverCooldownScope;
  cooldownScope?: FailoverCooldownScope;
  retryAfterMs?: number;
  code?: string;
  error?: string;
}

export interface FailoverErrorResponse {
  status: 429 | 403;
  retryable: true;
  cooldownScope: FailoverCooldownScope;
  retryAfterMs: number;
  body: {
    code: string;
    retryable: true;
    error: string;
  };
}

export function failoverError(options?: FailoverErrorOptions): FailoverErrorResponse;
export function evaluateEntitlement(input?: {
  accountRequired?: boolean;
  account?: Partial<StoredAccount> | Record<string, unknown>;
  model?: Partial<ModelInfo> | Record<string, unknown>;
  evidence?: boolean;
  tiers?: PluginTier[] | string[];
}): {
  state: 'authorized' | 'denied' | 'unknown' | 'no_account_required';
  accountId?: string;
  tier: string | null;
  requiredTier: string | null;
  quotaState: QuotaState;
  unavailableReason: string | null;
  tiers?: unknown;
};
export function formatUnavailableReason(code?: string | null, detail?: unknown): string | null;
export function createMockStore(initial?: Record<string, any>): MockStore;
export function createMockWebFetch(routes?: MockWebFetchRoutes): MockWebFetchFn;
export function createMockPluginContext(options?: MockPluginContextOptions): MockPluginContext;
export function assertFailoverContract(
  response: any,
  expected?: { status?: 429 | 403; scope?: FailoverCooldownScope; cooldownScope?: FailoverCooldownScope },
): any;
