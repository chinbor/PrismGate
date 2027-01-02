import { createHash } from 'node:crypto';

export const capabilities = ['text', 'image', 'video', 'music', 'speech', 'audio', 'transcribe', 'web', 'build'];

export const PLUGIN_KINDS = ['provider', 'theme', 'panel', 'middleware'];
export const SYSTEM_EVENTS = Object.freeze([
  'account.changed', 'quota.changed', 'task.started', 'task.finished', 'task.failed', 'theme.changed', 'plugin.lifecycle',
]);
const dependencyFields = ['provides', 'requires', 'optionalDependencies'];

const THEME_TOKEN_KEY_PATTERN = /^--prism-[a-z0-9-]{1,64}$/;
const THEME_TOKEN_UNSAFE_VALUE_PATTERN = /url\s*\(|expression\s*\(|@import|javascript:|[<>;{}\r\n]/i;
const THEME_ID_PATTERN = /^[a-z0-9-]{2,48}$/;
const PANEL_GROUPS = new Set(['workspace', 'manage', 'extensions']);
const NOTICE_TONES = new Set(['info', 'warn', 'success']);

export function validatePluginKind(value) {
  if (value === undefined || value === null || value === '') return 'provider';
  if (typeof value !== 'string' || !PLUGIN_KINDS.includes(value)) {
    throw Error(`插件类型 pluginKind 无效，仅支持 ${PLUGIN_KINDS.join(' / ')}`);
  }
  return value;
}

export function validateThemeTokens(tokens) {
  if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
    throw Error('主题 tokens 必须是非空对象');
  }
  const entries = Object.entries(tokens);
  if (entries.length === 0) {
    throw Error('主题 tokens 不能为空对象');
  }
  if (entries.length > 80) {
    throw Error('主题 tokens 最多允许定义 80 个变量');
  }
  const out = {};
  for (const [key, rawValue] of entries) {
    if (!THEME_TOKEN_KEY_PATTERN.test(key)) {
      throw Error(`主题变量名无效：${key}，仅允许 --prism-[a-z0-9-] 格式`);
    }
    if (typeof rawValue !== 'string' || rawValue.length > 120) {
      throw Error(`主题变量 ${key} 的值必须为长度不超过 120 的字符串`);
    }
    if (THEME_TOKEN_UNSAFE_VALUE_PATTERN.test(rawValue)) {
      throw Error(`主题变量 ${key} 包含不安全的 CSS 内容`);
    }
    const trimmed = rawValue.trim();
    if (!trimmed) {
      throw Error(`主题变量 ${key} 不能为空字符串`);
    }
    out[key] = trimmed;
  }
  return out;
}

const presets = ['none', 'particles', 'aurora', 'grid-pulse', 'rain', 'spotlight'];
const ranges = { opacity: [0, 1], speed: [0.2, 3], density: [0.2, 2] };
const hostFields = [
  { key: 'effectPreset', type: 'select', options: ['inherit', ...presets].map(value => ({ value })) },
  ...['effectsEnabled', 'effectInteractive', 'customCssEnabled'].map(key => ({ key, type: 'boolean' })),
  ...Object.entries(ranges).map(([name, [min, max]]) => ({
    key: 'effect' + name[0].toUpperCase() + name.slice(1), type: 'number', min, max,
  })),
];

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validColor(value) {
  if (typeof value !== 'string' || value.length > 128) return false;
  if (/^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/i.test(value)) return true;
  const match = /^(rgb|rgba|hsl|hsla)\(([^()]+)\)$/i.exec(value);
  if (!match) return false;
  const parts = match[2].split(',').map(x => x.trim());
  if (parts.length !== (match[1].length === 4 ? 4 : 3)) return false;
  return parts.every((part, i) => {
    const hsl = /^h/i.test(match[1]);
    const percent = part.endsWith('%');
    if (hsl && i < 3 && percent !== (i > 0)) return false;
    if (!/^(?:\d+|\d*\.\d+)%?$/.test(part)) return false;
    return Number.parseFloat(part) <= (percent ? 100 : i === 3 ? 1 : hsl ? 360 : 255);
  });
}

export function sanitizeThemeCss(css) {
  if (typeof css !== 'string' || css.length > 32768) throw Error('主题 CSS 无效或超过长度限制');
  const unsafe = /@import|(?:url|expression|(?:-webkit-)?image-set|src)\s*\(|behavior\s*:|javascript\s*:|-moz-binding|<\/style|\\|\u0000/i;
  if (unsafe.test(css) || unsafe.test(css.replace(/\/\*[\s\S]*?\*\//g, '')))
    throw Error('主题 CSS 包含不安全的规则');
  return css;
}

function validateEffects(effects) {
  if (!record(effects) || !presets.includes(effects.preset) ||
    Object.keys(effects).some(k => !['preset', ...Object.keys(ranges), 'interactive', 'colors'].includes(k)))
    throw Error('主题 effects 声明无效');
  for (const [key, [min, max]] of Object.entries(ranges)) {
    const n = effects[key];
    if (n !== undefined && (!Number.isFinite(n) || n < min || n > max)) throw Error('主题特效参数无效 ' + key);
  }
  const { interactive, colors } = effects;
  if (interactive !== undefined && typeof interactive !== 'boolean') throw Error('主题 interactive 无效');
  if (colors !== undefined && (!Array.isArray(colors) || colors.length > 6 || !colors.every(validColor)))
    throw Error('主题特效颜色无效');
  return effects;
}

function validValue(field, value) {
  switch (field.type) {
    case 'boolean': return typeof value === 'boolean';
    case 'string': return typeof value === 'string';
    case 'color': return validColor(value);
    case 'select': return field.options.some(option => option.value === value);
    case 'number': return Number.isFinite(value) &&
      (field.min === undefined || value >= field.min) && (field.max === undefined || value <= field.max);
    default: return false;
  }
}

export function validateConfigSchema(schema) {
  if (!Array.isArray(schema) || schema.length > 30) throw Error('configSchema 必须为最多 30 项的数组');
  const keys = new Set();
  const text = v => typeof v === 'string' && v.trim().length > 0;
  for (const field of schema) {
    if (!record(field) || !text(field.key) || !/^[a-zA-Z_][\w.-]{0,63}$/.test(field.key) ||
      ['__proto__', 'prototype', 'constructor'].includes(field.key) || keys.has(field.key) || !text(field.label) ||
      !['boolean', 'string', 'number', 'select', 'color'].includes(field.type) ||
      Object.keys(field).some(k => !['key','label','type','description','default','placeholder','min','max','step','options'].includes(k)) ||
      ['description', 'placeholder'].some(k => field[k] !== undefined && typeof field[k] !== 'string'))
      throw Error('configSchema 字段无效或重复');
    keys.add(field.key);
    if (['min', 'max', 'step'].some(k => field[k] !== undefined && (field.type !== 'number' || !Number.isFinite(field[k]))) ||
      field.min > field.max || field.step <= 0) throw Error('configSchema 数值范围无效');
    const options = field.options;
    if (field.type === 'select' ? !Array.isArray(options) || !options.length ||
      options.some(o => !record(o) || !text(o.value) || !text(o.label) ||
        Object.keys(o).some(k => !['value', 'label'].includes(k))) ||
      new Set(options.map(o => o.value)).size !== options.length : options !== undefined)
      throw Error('configSchema options 无效');
    if (field.default !== undefined && !validValue(field, field.default)) throw Error('configSchema 默认值无效');
  }
  return schema;
}

function validateNames(names, field) {
  if (!Array.isArray(names) || names.length > 128 || new Set(names).size !== names.length ||
      names.some(name => typeof name !== 'string' || !name || name.length > 128 || /[\s\0]/.test(name)))
    throw Error(`插件 ${field} 必须为不重复的非空字符串数组`);
}

const COMMAND_TEXT_FIELDS = ['category', 'shortcut', 'description', 'pageKey', 'panelId', 'actionId'];
const COMMAND_ID_PATTERN = /^[a-zA-Z][\w.-]*$/;
const PANEL_REF_PATTERN = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;

function validateCommandKeywords(keywords) {
  if (keywords === undefined) return;
  if (!Array.isArray(keywords) || keywords.length > 10)
    throw Error('contributes.commands.keywords 必须是最多 10 项的字符串数组');
  for (const item of keywords) {
    if (typeof item !== 'string' || !item.trim() || item.trim().length > 32)
      throw Error('contributes.commands.keywords 每项须为 1-32 个字符的非空字符串');
  }
}

export function validateContributions(value) {
  if (!record(value) || Object.keys(value).some(key =>
    !['views', 'commands', 'settings', 'events', 'mediaResolvers'].includes(key)))
    throw Error('插件 contributes 必须是有效的贡献点对象');
  const views = value.views;
  if (views !== undefined) {
    if (!Array.isArray(views)) throw Error('contributes.views 必须是数组');
    validateNames(views.map(item => item?.id), 'contributes.views.id');
    for (const item of views) {
      if (!record(item) || !COMMAND_ID_PATTERN.test(item.id) ||
          !optionalText(item.title, 'views.title', 128) ||
          Object.keys(item).some(k => !['id', 'title', 'icon', 'placement', 'order'].includes(k)))
        throw Error('contributes.views 声明无效');
      optionalText(item.icon, 'views.icon', 512);
      optionalText(item.placement, 'views.placement', 512);
      if (item.order !== undefined && !Number.isFinite(item.order)) throw Error('视图 order 必须为有限数字');
    }
  }
  const commands = value.commands;
  if (commands !== undefined) {
    if (!Array.isArray(commands)) throw Error('contributes.commands 必须是数组');
    validateNames(commands.map(item => item?.id), 'contributes.commands.id');
    for (const item of commands) {
      if (!record(item) || !COMMAND_ID_PATTERN.test(item.id) ||
          !optionalText(item.title, 'commands.title', 128) ||
          Object.keys(item).some(k => !['id', 'title', ...COMMAND_TEXT_FIELDS, 'keywords'].includes(k)))
        throw Error('contributes.commands 声明无效');
      for (const field of COMMAND_TEXT_FIELDS) optionalText(item[field], 'commands.' + field, 512);
      if (item.panelId !== undefined && !PANEL_REF_PATTERN.test(item.panelId.trim()))
        throw Error('contributes.commands.panelId 格式无效');
      if (item.actionId !== undefined && !PANEL_REF_PATTERN.test(item.actionId.trim()))
        throw Error('contributes.commands.actionId 格式无效');
      validateCommandKeywords(item.keywords);
    }
  }
  if (value.settings !== undefined) validateConfigSchema(value.settings);
  if (value.mediaResolvers !== undefined) validateNames(value.mediaResolvers, 'contributes.mediaResolvers');
  if (value.events !== undefined) {
    validateNames(value.events, 'contributes.events');
    if (value.events.some(name => !SYSTEM_EVENTS.includes(name))) throw Error('contributes.events 包含未知系统事件');
  }
  return value;
}

export function isDynamicPanelManifest(manifest) {
  return validatePluginKind(manifest?.pluginKind) === 'panel' && manifest?.entry === 'index.mjs';
}

export function validateCommandTargets(manifest) {
  const commands = manifest?.contributes?.commands;
  if (!Array.isArray(commands) || commands.length === 0) return;
  const kind = validatePluginKind(manifest?.pluginKind);
  const dynamicPanel = isDynamicPanelManifest(manifest);
  for (const item of commands) {
    if (item?.pageKey && item?.actionId)
      throw Error(`命令 ${item.id} 不能同时声明 pageKey 与 actionId`);
    if (item?.actionId && !dynamicPanel)
      throw Error(`命令 ${item.id} 声明了 actionId，但当前插件不是动态面板，无法执行 panelAction`);
    if (item?.panelId) {
      if (kind !== 'panel' || !manifest.panel)
        throw Error(`命令 ${item.id} 的 panelId 只能指向本插件面板`);
      if (item.panelId !== manifest.id)
        throw Error(`命令 ${item.id} 的 panelId 只能指向本插件面板（${manifest.id}）`);
    }
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function validateHttpRuntimeUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim() || baseUrl.length > 300)
    throw Error('运行时地址无效');
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw Error('无效的服务地址');
  }
  if (url.username || url.password)
    throw Error('运行时地址不允许包含凭据');
  if (url.search || url.hash)
    throw Error('请使用不含凭据和参数的 HTTPS 地址，本机调试可用 HTTP');
  const loopback = LOOPBACK_HOSTS.has(url.hostname);
  if (url.protocol === 'https:') {
    // 远程地址必须使用 HTTPS
  } else if (url.protocol === 'http:' && loopback) {
    // 仅本机回环允许 HTTP
  } else {
    throw Error('远程插件地址必须使用 HTTPS，仅本机回环允许 HTTP');
  }
  return url.origin + url.pathname.replace(/\/+$/, '');
}

export const COMMON_MANIFEST_FIELDS = [
  'id',
  'name',
  'family',
  'version',
  'protocolVersion',
  'pluginKind',
  'summary',
  'notices',
  'riskNote',
  'usage',
  'permissions',
  'prerequisites',
  'minHostVersion',
  'configSchema',
  'contributes',
  'provides',
  'requires',
  'optionalDependencies',
  'panelIcon',
];

// 同名设置由新声明覆盖，沿用旧设置的顺序与已保存的值。
export function pluginSettings(manifest) {
  const legacy = manifest.configSchema ?? [];
  const settings = manifest.contributes?.settings;
  if (!settings) return legacy;
  return [...new Map([...legacy, ...settings].map(field => [field.key, field])).values()];
}

// 升级后忽略旧版本遗留的失效字段，主动保存时严格拒绝无效输入。
export function resolvePluginConfig(manifest, saved, patch = {}) {
  const configSchema = pluginSettings(manifest);
  const fields = new Map(configSchema.map(field => [field.key, field]));
  if (manifest.pluginKind === 'theme')
    for (const field of hostFields) if (!fields.has(field.key)) fields.set(field.key, field);
  const defaults = Object.fromEntries(configSchema.filter(f => f.default !== undefined).map(f => [f.key, f.default]));
  if (!record(patch)) throw Error('插件配置必须为对象');
  const overrides = {};
  for (const source of [record(saved) ? saved : {}, patch]) {
    for (const [key, value] of Object.entries(source)) {
      if (fields.has(key) && validValue(fields.get(key), value)) overrides[key] = value;
      else if (source === patch) throw Error('插件配置字段或值无效 ' + key);
    }
  }
  return { configSchema, defaults, overrides, config: { ...defaults, ...overrides } };
}

export function validateThemeContribution(theme) {
  if (!theme || typeof theme !== 'object' || Array.isArray(theme)) {
    throw Error('主题插件缺少有效的 theme 声明');
  }
  const allowedKeys = new Set(['id', 'name', 'mode', 'tokens', 'variants', 'css', 'effects']);
  if (Object.keys(theme).some((k) => !allowedKeys.has(k))) {
    throw Error('主题声明包含未知字段');
  }
  if (typeof theme.id !== 'string' || !THEME_ID_PATTERN.test(theme.id)) {
    throw Error('主题 id 格式无效，须为 2-48 位小写字母、数字或短横线');
  }
  if (['default', 'dark', 'light', 'system'].includes(theme.id)) throw Error('主题 id 为内置保留标识');
  const name = typeof theme.name === 'string' ? theme.name.trim() : '';
  if (!name || name.length > 48) {
    throw Error('主题名称须为 1-48 个字符');
  }
  if (!['dark', 'light', 'dual'].includes(theme.mode)) {
    throw Error('主题 mode 仅支持 dark 或 light 或 dual');
  }
  let variants;
  if (theme.variants !== undefined) {
    if (!theme.variants || Object.keys(theme.variants).some(k => !['dark', 'light'].includes(k)))
      throw Error('主题 variants 仅支持 dark 和 light');
    const checked = variant => validateThemeTokens(
      variant?.tokens && Object.keys(variant).length === 1 ? variant.tokens : variant,
    );
    variants = { dark: checked(theme.variants.dark), light: checked(theme.variants.light) };
  }
  const tokens = theme.tokens === undefined && variants ? undefined : validateThemeTokens(theme.tokens);
  return { id: theme.id, name, mode: theme.mode,
    ...(theme.css !== undefined && { css: sanitizeThemeCss(theme.css) }),
    ...(theme.effects !== undefined && { effects: validateEffects(theme.effects) }), ...(tokens && { tokens }), ...(variants && { variants }) };
}

export const MIDDLEWARE_HOOKS = ['pre-route', 'pre-generate', 'post-generate', 'on-task-error'];

export function validateMiddlewareContribution(value) {
  const { hooks, order = 100, timeoutMs = 1500 } = value ?? {};
  if (!Array.isArray(hooks) || !hooks.length || new Set(hooks).size !== hooks.length ||
      !hooks.every(h => MIDDLEWARE_HOOKS.includes(h)) ||
      Object.keys(value).some(k => !['hooks', 'order', 'timeoutMs'].includes(k)))
    throw Error('中间件 middleware.hooks 必须声明有效且不重复的钩子');
  if (!Number.isFinite(order)) throw Error('中间件 order 必须是有限数字');
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 5000)
    throw Error('中间件 timeoutMs 须为 1-5000 毫秒');
  return { hooks: [...hooks], order, timeoutMs };
}

function panelIdentifier(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(value) ||
      ['constructor', 'prototype'].includes(value)) throw Error('面板操作或字段标识无效');
  return value;
}

function validatePanelText(value, fieldName, maxLen) {
  if (typeof value !== 'string') throw Error(`面板字段 ${fieldName} 必须为字符串`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw Error(`面板字段 ${fieldName} 长度须在 1-${maxLen} 个字符之间`);
  }
  return trimmed;
}

function validatePanelBlock(block, index) {
  if (!block || typeof block !== 'object' || Array.isArray(block)) {
    throw Error(`面板第 ${index + 1} 个块格式无效`);
  }
  const type = block.type;
  if (type === 'actions' || type === 'form') {
    const title = block.title === undefined ? {} : { title: validatePanelText(block.title, 'title', 64) };
    if (type === 'actions') {
      const actions = block.actions ?? block.items;
      if (!Array.isArray(actions) || !actions.length || actions.length > 12)
        throw Error('actions 块须包含 1-12 个操作');
      const items = actions.map(item => {
        const actionId = panelIdentifier(item?.actionId ?? item?.id);
        const label = validatePanelText(item.label, 'actions.label', 48);
        const out = { actionId, label };
        if (item.variant !== undefined) {
          if (!['default', 'primary', 'ghost', 'danger'].includes(item.variant)) throw Error('actions 按钮样式无效');
          out.variant = item.variant;
        }
        if (item.payload !== undefined) {
          if (!item.payload || typeof item.payload !== 'object' || Array.isArray(item.payload) ||
              JSON.stringify(item.payload).length > 4096) throw Error('actions 参数无效或过长');
          out.payload = item.payload;
        }
        return out;
      });
      return { type, ...title, items };
    }
    if (!Array.isArray(block.fields) || !block.fields.length || block.fields.length > 16)
      throw Error('form 块须包含 1-16 个字段');
    const fields = block.fields.map(field => {
      const name = panelIdentifier(field?.name ?? field?.key);
      const label = validatePanelText(field.label, 'form.label', 48);
      const input = field.type ?? 'text';
      if (!['text', 'number', 'checkbox', 'textarea', 'select'].includes(input))
        throw Error('form 字段类型无效');
      const out = { name, label, type: input };
      if (field.placeholder !== undefined) out.placeholder = validatePanelText(field.placeholder, 'placeholder', 120);
      if (field.required !== undefined) {
        if (typeof field.required !== 'boolean') throw Error('form.required 必须为布尔值');
        out.required = field.required;
      }
      const value = field.value ?? field.defaultValue;
      if (value !== undefined) {
        if (!(typeof value === 'boolean' || Number.isFinite(value) || (typeof value === 'string' && value.length <= 2000)))
          throw Error('form 字段默认值无效');
        out.value = value;
      }
      if (input === 'select') {
        if (!Array.isArray(field.options) || !field.options.length || field.options.length > 32)
          throw Error('form 下拉选项须为 1-32 项');
        out.options = field.options.map(option => ({
          label: validatePanelText(option?.label ?? option, 'option.label', 64),
          value: validatePanelText(option?.value ?? option, 'option.value', 120),
        }));
      }
      return out;
    });
    if (new Set(fields.map(f => f.name)).size !== fields.length) throw Error('form 字段重复');
    return { type, ...title, fields, actionId: panelIdentifier(block.actionId ?? block.submitActionId),
      submitLabel: validatePanelText(block.submitLabel ?? '提交', 'submitLabel', 48) };
  }
  if (type === 'stats') {
    if (!Array.isArray(block.items) || block.items.length === 0 || block.items.length > 12) {
      throw Error('stats 块的 items 须包含 1-12 项');
    }
    const items = block.items.map((item, i) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        throw Error(`stats 块第 ${i + 1} 项格式无效`);
      }
      const out = {
        label: validatePanelText(item.label, 'stats.items.label', 48),
        value: validatePanelText(item.value, 'stats.items.value', 64),
      };
      if (item.hint !== undefined) {
        out.hint = validatePanelText(item.hint, 'stats.items.hint', 120);
      }
      return out;
    });
    return { type: 'stats', items };
  }
  if (type === 'notice') {
    const out = {
      type: 'notice',
      text: validatePanelText(block.text, 'notice.text', 600),
    };
    if (block.tone !== undefined) {
      if (typeof block.tone !== 'string' || !NOTICE_TONES.has(block.tone)) {
        throw Error('notice 块 tone 仅支持 info、warn 或 success');
      }
      out.tone = block.tone;
    }
    return out;
  }
  if (type === 'kv') {
    if (!Array.isArray(block.items) || block.items.length === 0 || block.items.length > 32) {
      throw Error('kv 块的 items 须包含 1-32 项');
    }
    const out = {
      type: 'kv',
      ...(block.title !== undefined ? { title: validatePanelText(block.title, 'kv.title', 64) } : {}),
      items: block.items.map((item, i) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          throw Error(`kv 块第 ${i + 1} 项格式无效`);
        }
        const entry = {
          key: validatePanelText(item.key, 'kv.items.key', 64),
          value: validatePanelText(item.value, 'kv.items.value', 500),
        };
        if (item.copyable !== undefined) {
          if (typeof item.copyable !== 'boolean') throw Error('kv.items.copyable 必须为布尔值');
          entry.copyable = item.copyable;
        }
        return entry;
      }),
    };
    return out;
  }
  if (type === 'table') {
    if (!Array.isArray(block.columns) || block.columns.length === 0 || block.columns.length > 10) {
      throw Error('table 块的 columns 须包含 1-10 列');
    }
    const columns = block.columns.map((col, i) => validatePanelText(col, `table.columns[${i}]`, 48));
    if (!Array.isArray(block.rows) || block.rows.length > 100) {
      throw Error('table 块的 rows 须为数组且最多 100 行');
    }
    const rows = block.rows.map((row, rIdx) => {
      if (!Array.isArray(row) || row.length > columns.length) {
        throw Error(`table 块第 ${rIdx + 1} 行格式无效或列数超限`);
      }
      return row.map((cell, cIdx) => {
        if (typeof cell !== 'string' || cell.length > 300) {
          throw Error(`table 块第 ${rIdx + 1} 行第 ${cIdx + 1} 列内容无效或超长`);
        }
        return cell;
      });
    });
    return {
      type: 'table',
      ...(block.title !== undefined ? { title: validatePanelText(block.title, 'table.title', 64) } : {}),
      columns,
      rows,
    };
  }
  if (type === 'markdown') {
    if (typeof block.content !== 'string' || !block.content.trim() || block.content.length > 16384) {
      throw Error('markdown 块 content 须为非空字符串且不超过 16384 字符');
    }
    return { type: 'markdown', content: block.content };
  }
  throw Error(`不支持的面板块类型：${String(type)}`);
}

export function validatePanelSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    throw Error('面板 schema 必须是非空对象');
  }
  const allowedKeys = new Set(['title', 'subtitle', 'description', 'blocks']);
  if (Object.keys(schema).some((k) => !allowedKeys.has(k))) {
    throw Error('面板 schema 包含未知字段');
  }
  if (!Array.isArray(schema.blocks) || schema.blocks.length === 0 || schema.blocks.length > 24) {
    throw Error('面板 schema.blocks 须包含 1-24 个声明式块');
  }
  const out = {
    ...(schema.title !== undefined ? { title: validatePanelText(schema.title, 'schema.title', 80) } : {}),
    ...(schema.subtitle !== undefined || schema.description !== undefined
      ? { subtitle: validatePanelText(schema.subtitle ?? schema.description, 'schema.subtitle', 200) } : {}),
    ...(schema.description !== undefined ? { description: validatePanelText(schema.description, 'schema.description', 200) } : {}),
    blocks: schema.blocks.map((block, idx) => validatePanelBlock(block, idx)),
  };
  return out;
}

export function validatePanelContribution(panel, dynamic = false) {
  if (!panel || typeof panel !== 'object' || Array.isArray(panel)) {
    throw Error('面板插件缺少有效的 panel 声明');
  }
  const allowedKeys = new Set(['label', 'group', 'order', 'schema', 'refreshable', 'icon']);
  if (Object.keys(panel).some((k) => !allowedKeys.has(k))) {
    throw Error('面板声明包含未知字段');
  }
  const label = validatePanelText(panel.label, 'panel.label', 24);
  let group = 'extensions';
  if (panel.group !== undefined) {
    if (typeof panel.group !== 'string' || !PANEL_GROUPS.has(panel.group)) {
      throw Error('面板 group 仅支持 workspace、manage 或 extensions');
    }
    group = panel.group;
  }
  let order = 100;
  if (panel.order !== undefined) {
    if (typeof panel.order !== 'number' || !Number.isFinite(panel.order)) {
      throw Error('面板 order 必须为有限数字');
    }
    order = panel.order;
  }
  if (panel.refreshable !== undefined && typeof panel.refreshable !== 'boolean')
    throw Error('面板 refreshable 必须为布尔值');
  const schema = dynamic && panel.schema === undefined ? undefined : validatePanelSchema(panel.schema);
  if (panel.icon !== undefined && (typeof panel.icon !== 'string' || !/^[a-z0-9-]{1,32}$/.test(panel.icon)))
    throw Error('panel.icon 无效');
  return { label, group, order, ...(panel.icon && { icon: panel.icon }), ...(schema && { schema }),
    ...(panel.refreshable !== undefined && { refreshable: panel.refreshable }) };
}

const RESERVED_SEG = /^(?:con|prn|aux|nul|com\d|lpt\d)(?:\..*)?$/i;
const HOST_PATTERN = /^(?:\*\.)?[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;
const CLI_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;
const ENV_PATTERN = /^[A-Z][A-Z0-9_]{1,63}$/;
const VERSION_ARG_PATTERN = /^[A-Za-z0-9._:/-]{1,40}$/;
const PACKAGE_NAME_PATTERN = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[A-Za-z0-9][A-Za-z0-9._-]{0,100}$/;
const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const INSTALL_MANAGERS = new Set(['pip', 'npm', 'uv']);
const REGISTRY_TYPES = new Set(['pypi', 'npm']);
const SAFE_DOC_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  'github.com',
  'w3.org',
  'example.com',
  'example.org',
  'schema.org',
]);

export function validateMinHostVersion(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !SEMVER_PATTERN.test(value.trim())) {
    throw Error('插件 minHostVersion 格式无效，须为规范 semver（如 1.0.0）');
  }
  return value.trim();
}

function parseSemverParts(raw) {
  const cleaned = String(raw || '').trim().replace(/^v/i, '');
  if (!SEMVER_PATTERN.test(cleaned)) return null;
  const dashIdx = cleaned.indexOf('-');
  const coreStr = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const preStr = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';
  const core = coreStr.split('.').map((n) => Number.parseInt(n, 10));
  const pre = preStr ? preStr.split('.') : [];
  return { core, pre };
}

function compareSemverParts(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    const pa = a.pre[i];
    const pb = b.pre[i];
    if (pa === undefined) return -1;
    if (pb === undefined) return 1;
    if (pa === pb) continue;
    const na = /^\d+$/.test(pa);
    const nb = /^\d+$/.test(pb);
    if (na && nb) return Number(pa) > Number(pb) ? 1 : -1;
    if (na) return -1;
    if (nb) return 1;
    return pa > pb ? 1 : -1;
  }
  return 0;
}

export function checkHostCompatibility(minHostVersion, currentHostVersion) {
  const min = typeof minHostVersion === 'string' ? minHostVersion.trim().replace(/^v/i, '') : '';
  const cur = typeof currentHostVersion === 'string' ? currentHostVersion.trim().replace(/^v/i, '') : '';
  if (!min || !cur) {
    return {
      compatible: true,
      ...(min ? { minHostVersion: min } : {}),
      ...(cur ? { currentHostVersion: cur } : {}),
    };
  }
  const minParsed = parseSemverParts(min);
  if (!minParsed) {
    return {
      compatible: false,
      minHostVersion: min,
      currentHostVersion: cur,
      reason: `插件 minHostVersion 格式无效：${min}`,
    };
  }
  const curParsed = parseSemverParts(cur);
  if (!curParsed) {
    return { compatible: true, minHostVersion: min, currentHostVersion: cur };
  }
  if (compareSemverParts(curParsed, minParsed) < 0) {
    return {
      compatible: false,
      minHostVersion: min,
      currentHostVersion: cur,
      reason: `当前 PrismGate 版本（${cur}）低于插件最低要求版本（${min}），请先升级客户端`,
    };
  }
  return { compatible: true, minHostVersion: min, currentHostVersion: cur };
}

function stripJsComments(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  let quote = '';
  while (i < n) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < n) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i++;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      out += ' ';
      i += 2;
      while (i < n && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      out += ' ';
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function isAllowedHost(host, allowedList) {
  const h = host.toLowerCase().replace(/\.+$/, '');
  for (const docHost of SAFE_DOC_HOSTS) {
    if (h === docHost || h.endsWith('.' + docHost)) return true;
  }
  for (const pattern of allowedList) {
    const p = String(pattern || '').trim().toLowerCase();
    if (!p) continue;
    if (p.startsWith('*.')) {
      const base = p.slice(2);
      if (h === base || h.endsWith('.' + base)) return true;
    } else if (h === p) {
      return true;
    }
  }
  return false;
}

export function scanPluginSecurity(files, manifest = {}) {
  const findings = [];
  const perms = manifest && typeof manifest === 'object' ? manifest.permissions || {} : {};
  const hasCliPerm = Array.isArray(perms.cli) && perms.cli.length > 0;
  const fsPermNone = perms.filesystem === 'none';
  const networkWhitelist = Array.isArray(perms.network) && perms.network.length > 0 ? perms.network : null;

  const entries = files && typeof files === 'object' ? Object.entries(files) : [];
  const hasCode = entries.some(([file, rawContent]) => typeof rawContent === 'string' && /\.(?:mjs|js|cjs)$/i.test(file));
  const declaredPermissions = manifest && typeof manifest === 'object' ? manifest.permissions : undefined;
  if (hasCode && (declaredPermissions === undefined || declaredPermissions === null)) {
    const restricted = manifest?.pluginKind === 'middleware' || manifest?.pluginKind === 'panel' ||
      manifest?.adapter === 'node-stdio';
    findings.push({
      severity: 'medium',
      code: 'UNDECLARED_PERMISSIONS',
      file: 'prism-plugin.json',
      message: restricted
        ? '未声明权限。该插件仍在受限进程中运行，请核对来源后再安装。'
        : '未声明权限，将以完整本机权限运行',
    });
  }
  for (const [file, rawContent] of entries) {
    if (typeof rawContent !== 'string' || !/\.(?:mjs|js|cjs)$/i.test(file)) continue;
    const cleaned = stripJsComments(rawContent);

    if (/(?<![.$\w])eval\s*\(/.test(cleaned) || /(?<![.$\w])new\s+Function\s*\(/.test(cleaned)) {
      findings.push({
        severity: 'high',
        code: 'UNSAFE_EVAL',
        file,
        message: '检测到动态代码执行（eval 或 new Function），存在任意代码注入风险',
      });
    }

    if (/(?:import\s+(?:[\s\S]*?\s+from\s+)?|require\s*\(\s*|import\s*\(\s*)['"](?:node:)?vm['"]/.test(cleaned)) {
      findings.push({
        severity: 'high',
        code: 'UNSAFE_VM',
        file,
        message: '检测到导入 node:vm 模块，禁止绕过宿主隔离上下文执行代码',
      });
    }

    if (
      !hasCliPerm &&
      /(?:import\s+(?:[\s\S]*?\s+from\s+)?|require\s*\(\s*|import\s*\(\s*)['"](?:node:)?child_process['"]/.test(
        cleaned,
      )
    ) {
      findings.push({
        severity: 'high',
        code: 'UNDECLARED_CHILD_PROCESS',
        file,
        message: '未在 permissions.cli 中声明命令权限却导入了 child_process 模块',
      });
    }

    if (
      /(?:import\s+(?:[\s\S]*?\s+from\s+)?|require\s*\(\s*|import\s*\(\s*)['"](?:node:)?worker_threads['"]/.test(
        cleaned,
      )
    ) {
      findings.push({
        severity: 'high',
        code: 'UNSAFE_WORKER_THREADS',
        file,
        message: '检测到导入 node:worker_threads 模块，禁止在插件内脱离沙箱启动工作线程',
      });
    }

    if (
      fsPermNone &&
      /(?:import\s+(?:[\s\S]*?\s+from\s+)?|require\s*\(\s*|import\s*\(\s*)['"](?:node:)?fs(?:\/promises)?['"]/.test(
        cleaned,
      )
    ) {
      findings.push({
        severity: 'medium',
        code: 'UNDECLARED_FS',
        file,
        message: '清单声明 filesystem 为 none，但源码导入了文件系统模块（fs）',
      });
    }

    const envMatch = cleaned.match(
      /\bprocess\.env(?:\.(GITHUB_TOKEN|AWS_SECRET(?:_ACCESS_KEY)?|OPENAI_API_KEY|ANTHROPIC_API_KEY|NPM_TOKEN)\b|\s*\[\s*['"](GITHUB_TOKEN|AWS_SECRET(?:_ACCESS_KEY)?|OPENAI_API_KEY|ANTHROPIC_API_KEY|NPM_TOKEN)['"]\s*\])/,
    );
    if (envMatch) {
      const varName = envMatch[1] || envMatch[2];
      findings.push({
        severity: 'medium',
        code: 'SENSITIVE_ENV_ACCESS',
        file,
        message: `检测到直接读取敏感环境变量 ${varName}`,
      });
    }

    if (networkWhitelist) {
      const undeclaredHosts = new Set();
      const urlRe = /https:\/\/([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+)/g;
      for (const match of cleaned.matchAll(urlRe)) {
        const host = match[1].toLowerCase();
        if (!isAllowedHost(host, networkWhitelist)) {
          undeclaredHosts.add(host);
        }
      }
      if (undeclaredHosts.size > 0) {
        const list = Array.from(undeclaredHosts).slice(0, 5).join(', ');
        findings.push({
          severity: 'medium',
          code: 'UNDECLARED_NETWORK_HOST',
          file,
          message: `源码包含未在 permissions.network 白名单中声明的外连域名：${list}`,
        });
      }
    }

    const hasLongEncoded = /['"`][A-Za-z0-9+/=_-]{2001,}['"`]/.test(cleaned);
    const hasDecodeCall =
      /\batob\s*\(/.test(cleaned) ||
      /Buffer\.from\s*\([\s\S]{0,160}['"](?:base64|hex)['"]/.test(cleaned);
    if (hasLongEncoded && hasDecodeCall) {
      findings.push({
        severity: 'medium',
        code: 'OBFUSCATED_PAYLOAD',
        file,
        message: '检测到超长编码字符串与解码调用组合，疑似混淆或隐藏载荷',
      });
    }
  }

  let level = 'pass';
  if (findings.some((f) => f.severity === 'high')) level = 'block';
  else if (findings.some((f) => f.severity === 'medium')) level = 'warn';

  return { level, findings };
}

export const UNSAFE_SVG_RE =
  /<script\b|<foreignObject\b|<iframe\b|<object\b|<embed\b|\bon[a-z]+\s*=|javascript:|data:|(?:xlink:)?href\s*=\s*["']?\s*(?:https?:|\/\/|javascript:)/i;

export function isCodeManifest(m) {
  if (m?.pluginKind === 'middleware' || m?.pluginKind === 'panel') return m.entry === 'index.mjs';
  if (m?.pluginKind && m.pluginKind !== 'provider') return false;
  return (
    typeof m?.entry === 'string' &&
    /^[a-zA-Z0-9_-]+\.m?js$/.test(m.entry) &&
    m.adapter === m.id &&
    (m.accountDriver === undefined || ['web', 'web+api-key', 'api-key', 'device-oauth'].includes(m.accountDriver))
  );
}

export function safeFile(name) {
  if (typeof name !== 'string' || !name || name.length > 160) return false;
  if (name.includes('\\') || name.includes('..') || name.startsWith('/') || name.endsWith('/')) return false;
  const parts = name.split('/');
  if (parts.length > 3) return false;
  const file = parts[parts.length - 1];
  if (!/^[a-z0-9][a-z0-9_.-]*\.(?:mjs|json|md|svg|ipynb)$/i.test(file) || RESERVED_SEG.test(file)) return false;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i];
    if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(seg) || seg.toLowerCase() === 'node_modules' || RESERVED_SEG.test(seg)) {
      return false;
    }
  }
  return true;
}

export function validateSvgIcon(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > 16384) throw Error('icon.svg 不能为空且须小于 16 KiB');
  if (!/^(?:<\?xml[^>]*\?>\s*)?<svg\b[\s\S]*<\/svg>$/i.test(trimmed)) throw Error('icon.svg 必须是有效的纯 SVG 矢量文件');
  if (UNSAFE_SVG_RE.test(trimmed)) throw Error('icon.svg 包含不允许的脚本、事件或外链属性');
  return true;
}

export function safeSvgDataUrl(raw) {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || Buffer.byteLength(trimmed, 'utf8') > 16384) return undefined;
  if (!/^(?:<\?xml[^>]*\?>\s*)?<svg\b[\s\S]*<\/svg>$/i.test(trimmed)) return undefined;
  if (UNSAFE_SVG_RE.test(trimmed)) return undefined;
  return 'data:image/svg+xml;base64,' + Buffer.from(trimmed, 'utf8').toString('base64');
}

export function safeIconDataUrl(raw) {
  if (typeof raw !== 'string' || !raw.startsWith('data:image/svg+xml;base64,') || raw.length > 24576) return undefined;
  try {
    return safeSvgDataUrl(Buffer.from(raw.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8'));
  } catch {
    return undefined;
  }
}

export function validatePermissions(raw) {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('插件权限声明格式无效');
  const allowed = new Set(['network', 'cli', 'browser', 'filesystem']);
  if (Object.keys(raw).some((k) => !allowed.has(k))) throw Error('插件权限声明包含未知字段');
  const out = {};
  if (raw.network !== undefined) {
    if (
      !Array.isArray(raw.network) ||
      raw.network.length > 16 ||
      !raw.network.every((h) => typeof h === 'string' && h.length <= 128 && HOST_PATTERN.test(h.trim()))
    )
      throw Error('插件网络域名权限声明无效');
    out.network = Array.from(new Set(raw.network.map((h) => h.trim().toLowerCase())));
  }
  if (raw.cli !== undefined) {
    if (
      !Array.isArray(raw.cli) ||
      raw.cli.length > 8 ||
      !raw.cli.every((c) => typeof c === 'string' && CLI_PATTERN.test(c.trim()))
    )
      throw Error('插件 CLI 权限声明无效');
    out.cli = Array.from(new Set(raw.cli.map((c) => c.trim())));
  }
  if (raw.browser !== undefined) {
    if (typeof raw.browser !== 'boolean') throw Error('插件浏览器权限声明无效');
    out.browser = raw.browser;
  }
  if (raw.filesystem !== undefined) {
    if (raw.filesystem !== 'none' && raw.filesystem !== 'plugin-data' && raw.filesystem !== 'host')
      throw Error('插件文件系统权限声明无效');
    out.filesystem = raw.filesystem;
  }
  return Object.keys(out).length ? out : undefined;
}

function isSafePackageName(raw) {
  return typeof raw === 'string' && !raw.includes('..') && PACKAGE_NAME_PATTERN.test(raw);
}

export function validatePrerequisites(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 8) throw Error('插件环境依赖声明格式无效');
  const allowed = new Set([
    'kind',
    'name',
    'label',
    'hint',
    'command',
    'optional',
    'versionArgs',
    'install',
    'registry',
    'postInstallHint',
  ]);
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw Error('插件环境依赖条目无效');
    if (Object.keys(item).some((k) => !allowed.has(k))) throw Error('插件环境依赖包含未知字段');
    const kind = item.kind;
    if (kind !== 'cli' && kind !== 'env') throw Error('插件环境依赖类型仅支持 cli 或 env');
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (kind === 'cli' ? !CLI_PATTERN.test(name) : !ENV_PATTERN.test(name))
      throw Error('插件环境依赖名称无效: ' + name);
    const entry = { kind, name };
    for (const key of ['label', 'hint', 'command']) {
      if (item[key] !== undefined) {
        if (typeof item[key] !== 'string' || !item[key].trim() || item[key].length > 200)
          throw Error('插件环境依赖说明字段无效');
        entry[key] = item[key].trim();
      }
    }
    if (item.optional !== undefined) {
      if (typeof item.optional !== 'boolean') throw Error('插件环境依赖 optional 字段无效');
      entry.optional = item.optional;
    }
    if (kind !== 'cli') {
      for (const cliOnly of ['versionArgs', 'install', 'registry', 'postInstallHint']) {
        if (item[cliOnly] !== undefined) throw Error(`插件环境依赖 ${cliOnly} 仅支持 cli 类型`);
      }
      out.push(entry);
      continue;
    }
    if (item.versionArgs !== undefined) {
      if (
        !Array.isArray(item.versionArgs) ||
        item.versionArgs.length > 4 ||
        !item.versionArgs.every((arg) => typeof arg === 'string' && VERSION_ARG_PATTERN.test(arg))
      ) {
        throw Error('插件环境依赖 versionArgs 参数无效');
      }
      entry.versionArgs = [...item.versionArgs];
    }
    if (item.install !== undefined) {
      if (!item.install || typeof item.install !== 'object' || Array.isArray(item.install)) {
        throw Error('插件环境依赖 install 声明格式无效');
      }
      const installKeys = Object.keys(item.install);
      if (installKeys.some((k) => k !== 'manager' && k !== 'package')) {
        throw Error('插件环境依赖 install 包含未知字段');
      }
      const { manager, package: pkg } = item.install;
      if (typeof manager !== 'string' || !INSTALL_MANAGERS.has(manager)) {
        throw Error('插件环境依赖 install.manager 仅支持 pip、npm 或 uv');
      }
      if (!isSafePackageName(pkg)) {
        throw Error('插件环境依赖 install.package 包名不安全或格式无效');
      }
      entry.install = { manager, package: pkg };
    }
    if (item.registry !== undefined) {
      if (!item.registry || typeof item.registry !== 'object' || Array.isArray(item.registry)) {
        throw Error('插件环境依赖 registry 声明格式无效');
      }
      const regKeys = Object.keys(item.registry);
      if (regKeys.some((k) => k !== 'type' && k !== 'package')) {
        throw Error('插件环境依赖 registry 包含未知字段');
      }
      const { type, package: pkg } = item.registry;
      if (typeof type !== 'string' || !REGISTRY_TYPES.has(type)) {
        throw Error('插件环境依赖 registry.type 仅支持 pypi 或 npm');
      }
      if (!isSafePackageName(pkg)) {
        throw Error('插件环境依赖 registry.package 包名不安全或格式无效');
      }
      entry.registry = { type, package: pkg };
    }
    if (item.postInstallHint !== undefined) {
      if (
        typeof item.postInstallHint !== 'string' ||
        !item.postInstallHint.trim() ||
        item.postInstallHint.length > 240
      ) {
        throw Error('插件环境依赖 postInstallHint 字段无效');
      }
      entry.postInstallHint = item.postInstallHint.trim();
    }
    out.push(entry);
  }
  return out.length ? out : undefined;
}

export const ACCOUNT_PROMPT_KEYS = [
  'title',
  'identifierLabel',
  'identifierPlaceholder',
  'syncLabel',
  'labelField',
  'secretField',
  'hideBaseUrl',
  'extraFields',
];
const ACCOUNT_PROMPT_FIELD_KEYS = ['label', 'placeholder'];
export const ACCOUNT_PROMPT_EXTRA_TYPES = ['string', 'password', 'number', 'boolean', 'select', 'textarea'];
export const ACCOUNT_PROMPT_EXTRA_KEYS = [
  'key',
  'label',
  'type',
  'default',
  'options',
  'min',
  'max',
  'step',
  'placeholder',
  'description',
  'optional',
];
const ACCOUNT_PROMPT_OPTION_KEYS = ['value', 'label', 'description'];
const ACCOUNT_META_KEY = /^[a-zA-Z][a-zA-Z0-9_-]{0,31}$/;
const CREDITS_DISPLAY_KEYS = ['label', 'unit', 'currency'];
const TIER_KEYS = ['id', 'rank', 'label', 'tone'];
const TIER_TONES = new Set(['info', 'warn', 'success', 'muted', 'accent']);

function optionalText(value, field, max) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max)
    throw Error(`插件清单字段 ${field} 格式无效`);
  return value.trim();
}

function validateAccountPromptField(raw, field) {
  if (raw === undefined) return undefined;
  if (!record(raw) || Object.keys(raw).some((k) => !ACCOUNT_PROMPT_FIELD_KEYS.includes(k)))
    throw Error('插件 accountPrompt.' + field + ' 声明无效');
  const out = {};
  const label = optionalText(raw.label, 'accountPrompt.' + field + '.label', 64);
  const placeholder = optionalText(raw.placeholder, 'accountPrompt.' + field + '.placeholder', 120);
  if (label) out.label = label;
  if (placeholder) out.placeholder = placeholder;
  return Object.keys(out).length ? out : undefined;
}

function validateAccountPromptExtraFields(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 6) throw Error('插件 accountPrompt.extraFields 声明无效');
  const out = raw.map((item) => {
    if (!record(item) || Object.keys(item).some((k) => !ACCOUNT_PROMPT_EXTRA_KEYS.includes(k)))
      throw Error('插件 accountPrompt.extraFields 条目无效');
    const key = optionalText(item.key, 'accountPrompt.extraFields.key', 32);
    if (!key || !ACCOUNT_META_KEY.test(key)) throw Error('插件 accountPrompt.extraFields.key 格式无效');
    const label = optionalText(item.label, 'accountPrompt.extraFields.label', 64);
    if (!label) throw Error('插件 accountPrompt.extraFields.label 格式无效');
    const entry = { key, label };
    let fieldType = 'string';
    if (item.type !== undefined) {
      if (!ACCOUNT_PROMPT_EXTRA_TYPES.includes(item.type))
        throw Error('插件 accountPrompt.extraFields.type 仅支持 ' + ACCOUNT_PROMPT_EXTRA_TYPES.join(' / '));
      fieldType = item.type;
      entry.type = item.type;
    }
    if (fieldType === 'select') {
      if (!Array.isArray(item.options) || !item.options.length || item.options.length > 20)
        throw Error('插件 accountPrompt.extraFields.options 须为 1-20 项数组');
      const options = item.options.map((opt) => {
        if (!record(opt) || Object.keys(opt).some((k) => !ACCOUNT_PROMPT_OPTION_KEYS.includes(k)))
          throw Error('插件 accountPrompt.extraFields.options 条目无效');
        const value = optionalText(opt.value, 'accountPrompt.extraFields.options.value', 64);
        const optLabel = optionalText(opt.label, 'accountPrompt.extraFields.options.label', 64);
        if (!value || !optLabel) throw Error('插件 accountPrompt.extraFields.options 缺少 value 或 label');
        const normalized = { value, label: optLabel };
        const optDesc = optionalText(opt.description, 'accountPrompt.extraFields.options.description', 160);
        if (optDesc) normalized.description = optDesc;
        return normalized;
      });
      if (new Set(options.map((opt) => opt.value)).size !== options.length)
        throw Error('插件 accountPrompt.extraFields.options.value 重复');
      entry.options = options;
    } else if (item.options !== undefined) {
      throw Error('仅 select 类型的 accountPrompt.extraFields 可声明 options');
    }
    for (const numKey of ['min', 'max', 'step']) {
      if (item[numKey] !== undefined) {
        if (fieldType !== 'number' || typeof item[numKey] !== 'number' || !Number.isFinite(item[numKey]))
          throw Error('仅 number 类型的 accountPrompt.extraFields 可声明有限数值 ' + numKey);
        entry[numKey] = item[numKey];
      }
    }
    if (entry.min !== undefined && entry.max !== undefined && entry.min > entry.max)
      throw Error('插件 accountPrompt.extraFields.min 不能大于 max');
    if (entry.step !== undefined && entry.step <= 0)
      throw Error('插件 accountPrompt.extraFields.step 必须为正数');
    if (item.default !== undefined) {
      const def = optionalText(item.default, 'accountPrompt.extraFields.default', 128);
      if (!def) throw Error('插件 accountPrompt.extraFields.default 格式无效');
      if (fieldType === 'select' && !entry.options.some((opt) => opt.value === def))
        throw Error('插件 accountPrompt.extraFields.default 须匹配 options 中的 value');
      if (fieldType === 'boolean' && def !== 'true' && def !== 'false')
        throw Error('boolean 类型的 accountPrompt.extraFields.default 须为 "true" 或 "false"');
      if (fieldType === 'number') {
        const parsed = Number(def);
        if (!Number.isFinite(parsed) || (entry.min !== undefined && parsed < entry.min) || (entry.max !== undefined && parsed > entry.max))
          throw Error('number 类型的 accountPrompt.extraFields.default 须为合法数字且在范围内');
      }
      entry.default = def;
    }
    const placeholder = optionalText(item.placeholder, 'accountPrompt.extraFields.placeholder', 120);
    if (placeholder) entry.placeholder = placeholder;
    const description = optionalText(item.description, 'accountPrompt.extraFields.description', 200);
    if (description) entry.description = description;
    if (item.optional !== undefined) {
      if (typeof item.optional !== 'boolean') throw Error('插件 accountPrompt.extraFields.optional 无效');
      entry.optional = item.optional;
    }
    return entry;
  });
  if (new Set(out.map((item) => item.key)).size !== out.length)
    throw Error('插件 accountPrompt.extraFields.key 重复');
  return out;
}

export function validateAccountPrompt(raw) {
  if (raw === undefined) return undefined;
  if (!record(raw) || Object.keys(raw).some((k) => !ACCOUNT_PROMPT_KEYS.includes(k)))
    throw Error('插件 accountPrompt 声明无效');
  const out = {};
  for (const key of ['title', 'identifierLabel', 'identifierPlaceholder', 'syncLabel']) {
    const value = optionalText(raw[key], 'accountPrompt.' + key, key === 'identifierPlaceholder' ? 120 : 64);
    if (value) out[key] = value;
  }
  const labelField = validateAccountPromptField(raw.labelField, 'labelField');
  if (labelField) out.labelField = labelField;
  const secretField = validateAccountPromptField(raw.secretField, 'secretField');
  if (secretField) out.secretField = secretField;
  if (raw.hideBaseUrl !== undefined) {
    if (typeof raw.hideBaseUrl !== 'boolean') throw Error('插件 accountPrompt.hideBaseUrl 无效');
    out.hideBaseUrl = raw.hideBaseUrl;
  }
  const extraFields = validateAccountPromptExtraFields(raw.extraFields);
  if (extraFields) out.extraFields = extraFields;
  return Object.keys(out).length ? out : undefined;
}

export function validateAccountMeta(raw) {
  if (raw === undefined) return undefined;
  if (!record(raw)) throw Error('账号 meta 必须是平面字符串对象');
  const keys = Object.keys(raw);
  if (keys.length > 16) throw Error('账号 meta 最多 16 项');
  const out = {};
  for (const key of keys) {
    if (key === 'apiKey' || key === '__proto__' || key === 'constructor' || key === 'prototype')
      throw Error('账号 meta 键无效');
    if (!ACCOUNT_META_KEY.test(key)) throw Error('账号 meta 键无效');
    if (typeof raw[key] !== 'string') throw Error('账号 meta 值必须是字符串');
    const value = raw[key].trim();
    if (value.length > 256) throw Error('账号 meta 值最多 256 个字符');
    out[key] = value;
  }
  return out;
}

export function mergeAccountMeta(previous, incoming) {
  if (incoming === undefined) return publicAccountMeta(previous);
  const patch = validateAccountMeta(incoming);
  const next = { ...(publicAccountMeta(previous) || {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === '') delete next[key];
    else next[key] = value;
  }
  delete next.apiKey;
  return Object.keys(next).length ? next : undefined;
}

export function publicAccountMeta(raw) {
  if (!record(raw)) return undefined;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'apiKey' || !ACCOUNT_META_KEY.test(key) || typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 256) continue;
    out[key] = trimmed;
  }
  return Object.keys(out).length ? out : undefined;
}

export function validateCreditsDisplay(raw) {
  if (raw === undefined) return undefined;
  if (!record(raw) || Object.keys(raw).some((k) => !CREDITS_DISPLAY_KEYS.includes(k)))
    throw Error('插件 creditsDisplay 声明无效');
  const out = {};
  for (const key of CREDITS_DISPLAY_KEYS) {
    const value = optionalText(raw[key], 'creditsDisplay.' + key, 24);
    if (value) out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

export function validateTiers(raw) {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.length > 16) throw Error('插件 tiers 声明无效');
  const out = raw.map((item) => {
    if (!record(item) || Object.keys(item).some((k) => !TIER_KEYS.includes(k)))
      throw Error('插件 tiers 条目无效');
    const id = optionalText(item.id, 'tiers.id', 40);
    if (!id || !/^[\p{L}\d +_-]{1,40}$/u.test(id)) throw Error('插件 tiers.id 格式无效');
    if (!Number.isFinite(item.rank)) throw Error('插件 tiers.rank 必须是有限数字');
    const entry = { id, rank: item.rank };
    const label = optionalText(item.label, 'tiers.label', 40);
    if (label) entry.label = label;
    if (item.tone !== undefined) {
      if (typeof item.tone !== 'string' || !TIER_TONES.has(item.tone)) throw Error('插件 tiers.tone 无效');
      entry.tone = item.tone;
    }
    return entry;
  });
  if (new Set(out.map((item) => item.id.toLowerCase())).size !== out.length) throw Error('插件 tiers.id 重复');
  return out;
}

export function validateIdentityMissingHint(raw) {
  return optionalText(raw, 'identityMissingHint', 200);
}

export function validatePanelIcon(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^[a-z0-9./_-]{1,64}$/i.test(raw.trim()))
    throw Error('插件 panelIcon 格式无效');
  return raw.trim();
}

export const PROVIDER_DECLARATIVE_FIELDS = [
  'contributes',
  ...dependencyFields,
  'accountPrompt',
  'identityMissingHint',
  'creditsDisplay',
  'mediaHosts',
  'tiers',
  'panelIcon',
];

export function validateDeclarativeManifestFields(manifest) {
  if (!manifest || typeof manifest !== 'object') return {};
  const declarations = {};
  for (const field of dependencyFields) {
    if (manifest[field] === undefined) continue;
    validateNames(manifest[field], field);
    declarations[field] = manifest[field];
  }
  if (manifest.contributes !== undefined) {
    declarations.contributes = validateContributions(manifest.contributes);
    if (manifest.contributes.settings) validateConfigSchema(pluginSettings(manifest));
    validateCommandTargets(manifest);
  }
  const accountPrompt = validateAccountPrompt(manifest.accountPrompt);
  const identityMissingHint = validateIdentityMissingHint(manifest.identityMissingHint);
  const creditsDisplay = validateCreditsDisplay(manifest.creditsDisplay);
  const tiers = validateTiers(manifest.tiers);
  const panelIcon = validatePanelIcon(manifest.panelIcon);
  if (manifest.mediaHosts !== undefined) validatePermissions({ network: manifest.mediaHosts });
  return {
    ...declarations,
    ...(accountPrompt ? { accountPrompt } : {}),
    ...(identityMissingHint ? { identityMissingHint } : {}),
    ...(creditsDisplay ? { creditsDisplay } : {}),
    ...(tiers ? { tiers } : {}),
    ...(panelIcon ? { panelIcon } : {}),
  };
}

export function codeFiles(pkg, m) {
  if (m?.configSchema !== undefined) validateConfigSchema(m.configSchema);
  validateDeclarativeManifestFields(m);
  const extension = m?.pluginKind === 'middleware' || m?.pluginKind === 'panel';
  if (m?.pluginKind === 'middleware') validateMiddlewareContribution(m.middleware);
  if (m?.pluginKind === 'panel') validatePanelContribution(m.panel, true);
  if (
    !isCodeManifest(m) ||
    m.runtime !== undefined ||
    !Array.isArray(pkg.files) ||
    !pkg.files.length ||
    pkg.files.length > 40 ||
    !pkg.files.every(safeFile) ||
    ![...(extension ? [] : ['README.md']), 'prism-plugin.json', m.entry].every((f) => pkg.files.includes(f)) ||
    typeof m.id !== 'string' ||
    !/^[a-z][a-z0-9-]{1,62}$/.test(m.id) ||
    /^(auto|group|openai-http|node-stdio|constructor|prototype|con|prn|aux|nul|com\d|lpt\d)$/.test(m.id) ||
    (m.service !== undefined && (typeof m.service !== 'string' || !/^[a-z][a-z0-9-]{0,70}$/.test(m.service))) ||
    !['./prism-plugin.json', 'prism-plugin.json'].includes(pkg.prismGate?.manifest) ||
    m.protocolVersion !== 1 ||
    (!extension && (
      !Array.isArray(m.capabilities) ||
      !m.capabilities.length ||
      !m.capabilities.every((c) => capabilities.includes(c)) ||
      new Set(m.capabilities).size !== m.capabilities.length
    ))
  )
    throw Error('代码插件声明或文件列表无效');
  if (m.mediaHosts !== undefined) validatePermissions({ network: m.mediaHosts });
  validatePermissions(m.permissions);
  validatePrerequisites(m.prerequisites);
  validateMinHostVersion(m.minHostVersion);
  const names = [...pkg.files];
  if (!names.includes('package.json')) names.push('package.json');
  if (new Set(names.map((n) => n.toLowerCase())).size !== names.length) throw Error('代码插件文件名重复');
  return names.sort();
}

export function bundleDigest(names, files) {
  const hash = createHash('sha256');
  let total = 0;
  for (const name of [...names].sort()) {
    const data = files[name];
    if (!safeFile(name) || typeof data !== 'string' || /[\0\uFFFD]/.test(data) || Buffer.from(data).toString() !== data)
      throw Error('代码插件文件缺失或编码无效');
    const size = Buffer.byteLength(data);
    if (size > 262144 || (total += size) > 2097152) throw Error('代码插件文件过大');
    hash.update(name).update('\0').update(data).update('\0');
  }
  return hash.digest('hex');
}
