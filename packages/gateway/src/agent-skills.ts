import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PRISM_SKILL_NAME = 'prismgate';
export const PRISM_SKILL_VERSION = '1.1.0';
const DEFAULT_KEY_FILE_PLACEHOLDER = '<前往「API 接入」签发子密钥并保存至本地文件后填入路径>';
const TOML_BEGIN_MARKER = '# prismgate:begin (managed by PrismGate MCP & Skills)';
const TOML_END_MARKER = '# prismgate:end';

export type AgentTargetId =
  | 'claude-code'
  | 'claude-desktop'
  | 'codex'
  | 'antigravity'
  | 'gemini-cli'
  | 'opencode'
  | 'pi'
  | 'cursor'
  | 'copilot'
  | 'deepseek-harness'
  | 'droid'
  | 'qoder'
  | 'qoder-cn'
  | 'grok-cli'
  | 'zcode'
  | 'workbuddy'
  | 'workbuddy-ai'
  | 'codebuddy'
  | 'openmausbot'
  | 'trae-cn'
  | 'qwen'
  | 'kimi'
  | 'cline'
  | 'windsurf'
  | 'zed';

export type AgentSkillTargetId = AgentTargetId;

export type McpConfigFormat = 'mcpServers' | 'opencode' | 'codex-toml' | 'zcode';

export type AgentTargetDef = {
  id: AgentTargetId;
  label: string;
  description: string;
  detectPaths: (homeDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string[];
  skillDir: ((homeDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string) | null;
  mcpConfig:
    | {
        format: McpConfigFormat;
        configPath: (homeDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform) => string;
        note: string;
      }
    | null;
};

function resolveAppDataDir(homeDir: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    return env.APPDATA && env.APPDATA.trim() ? env.APPDATA.trim() : path.join(homeDir, 'AppData', 'Roaming');
  }
  if (platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support');
  }
  return env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : path.join(homeDir, '.config');
}

function resolveEnvDir(env: NodeJS.ProcessEnv, key: string, fallback: string): string {
  const val = env[key];
  return typeof val === 'string' && val.trim() ? path.resolve(val.trim()) : fallback;
}

function resolveClaudeDesktopConfigDir(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string {
  if (platform === 'win32') {
    const appData = resolveAppDataDir(homeDir, env, platform);
    const classicDir = path.join(appData, 'Claude');
    if (fs.existsSync(classicDir)) return classicDir;

    const localAppData =
      env.LOCALAPPDATA && env.LOCALAPPDATA.trim()
        ? env.LOCALAPPDATA.trim()
        : path.join(homeDir, 'AppData', 'Local');
    const packagesDir = path.join(localAppData, 'Packages');
    if (fs.existsSync(packagesDir)) {
      try {
        const entries = fs.readdirSync(packagesDir, { withFileTypes: true });
        for (const entry of entries) {
          if (!entry.isDirectory() || !entry.name.startsWith('Claude_')) continue;
          const msixDir = path.join(packagesDir, entry.name, 'LocalCache', 'Roaming', 'Claude');
          if (fs.existsSync(msixDir)) return msixDir;
        }
      } catch {}
    }
    return classicDir;
  }
  return path.join(resolveAppDataDir(homeDir, env, platform), 'Claude');
}

function resolveQoderCnDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  if (env.QODERCN_CONFIG_DIR && env.QODERCN_CONFIG_DIR.trim()) {
    return path.resolve(env.QODERCN_CONFIG_DIR.trim());
  }
  const dashed = path.join(homeDir, '.qoder-cn');
  if (fs.existsSync(dashed)) return dashed;
  const plain = path.join(homeDir, '.qodercn');
  if (fs.existsSync(plain)) return plain;
  return dashed;
}

function resolveKimiDir(homeDir: string, env: NodeJS.ProcessEnv): string {
  if (env.KIMI_CODE_HOME && env.KIMI_CODE_HOME.trim()) {
    return path.resolve(env.KIMI_CODE_HOME.trim());
  }
  const v2 = path.join(homeDir, '.kimi-code');
  if (fs.existsSync(v2)) return v2;
  if (env.KIMI_SHARE_DIR && env.KIMI_SHARE_DIR.trim()) {
    return path.resolve(env.KIMI_SHARE_DIR.trim());
  }
  return path.join(homeDir, '.kimi');
}

export const AGENT_TARGETS: readonly AgentTargetDef[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    description: 'Anthropic CLI Agent，支持全局 skills 符号链接与 ~/.claude.json MCP 配置。',
    detectPaths: (home, env) => [
      resolveEnvDir(env, 'CLAUDE_CONFIG_DIR', path.join(home, '.claude')),
      path.join(home, '.claude.json'),
    ],
    skillDir: (home, env) => path.join(resolveEnvDir(env, 'CLAUDE_CONFIG_DIR', path.join(home, '.claude')), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home) => path.join(home, '.claude.json'),
      note: '合并写入 ~/.claude.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    description: 'Claude 桌面客户端，与 Claude Code 共用 ~/.claude/skills 并同步 claude_desktop_config.json。',
    detectPaths: (home, env, platform) => [resolveClaudeDesktopConfigDir(home, env, platform)],
    skillDir: (home, env) => path.join(resolveEnvDir(env, 'CLAUDE_CONFIG_DIR', path.join(home, '.claude')), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env, platform) =>
        path.join(resolveClaudeDesktopConfigDir(home, env, platform), 'claude_desktop_config.json'),
      note: '合并写入 claude_desktop_config.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'codex',
    label: 'Codex',
    description: 'OpenAI Codex CLI / 桌面端，支持 skills 符号链接与 config.toml MCP 托管块。',
    detectPaths: (home, env) => [resolveEnvDir(env, 'CODEX_HOME', path.join(home, '.codex'))],
    skillDir: (home, env) => path.join(resolveEnvDir(env, 'CODEX_HOME', path.join(home, '.codex')), 'skills'),
    mcpConfig: {
      format: 'codex-toml',
      configPath: (home, env) => path.join(resolveEnvDir(env, 'CODEX_HOME', path.join(home, '.codex')), 'config.toml'),
      note: '以托管注释块写入 ~/.codex/config.toml 的 [mcp_servers.prismgate]',
    },
  },
  {
    id: 'antigravity',
    label: 'Antigravity',
    description: 'Antigravity 应用与 CLI，支持 ~/.gemini/config/skills 与 mcp_config.json。',
    detectPaths: (home) => [
      path.join(home, '.gemini', 'antigravity'),
      path.join(home, '.gemini', 'antigravity-cli'),
      path.join(home, '.gemini', 'config'),
    ],
    skillDir: (home) => path.join(home, '.gemini', 'config', 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home) => path.join(home, '.gemini', 'config', 'mcp_config.json'),
      note: '合并写入 ~/.gemini/config/mcp_config.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'gemini-cli',
    label: 'Gemini CLI',
    description: 'CLI Agent，支持 ~/.gemini/skills 符号链接与 ~/.gemini/settings.json。',
    detectPaths: (home) => [path.join(home, '.gemini', 'settings.json')],
    skillDir: (home) => path.join(home, '.gemini', 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home) => path.join(home, '.gemini', 'settings.json'),
      note: '合并写入 ~/.gemini/settings.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    description: 'OpenCode Agent，支持 skills 符号链接与 opencode.json 本地 MCP 节点。',
    detectPaths: (home) => [path.join(home, '.config', 'opencode')],
    skillDir: (home) => path.join(home, '.config', 'opencode', 'skills'),
    mcpConfig: {
      format: 'opencode',
      configPath: (home) => path.join(home, '.config', 'opencode', 'opencode.json'),
      note: '合并写入 ~/.config/opencode/opencode.json 的 mcp.prismgate',
    },
  },
  {
    id: 'pi',
    label: 'Pi',
    description: 'Pi Coding Agent，支持 ~/.pi/agent/skills 符号链接与 ~/.pi/agent/mcp.json。',
    detectPaths: (home, env) => [
      resolveEnvDir(env, 'PI_CODING_AGENT_DIR', path.join(home, '.pi', 'agent')),
      path.join(home, '.pi'),
    ],
    skillDir: (home, env) =>
      path.join(resolveEnvDir(env, 'PI_CODING_AGENT_DIR', path.join(home, '.pi', 'agent')), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env) =>
        path.join(resolveEnvDir(env, 'PI_CODING_AGENT_DIR', path.join(home, '.pi', 'agent')), 'mcp.json'),
      note: '合并写入 ~/.pi/agent/mcp.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'cursor',
    label: 'Cursor',
    description: 'Cursor IDE Agent，支持 ~/.cursor/skills 符号链接与 ~/.cursor/mcp.json。',
    detectPaths: (home) => [path.join(home, '.cursor')],
    skillDir: (home) => path.join(home, '.cursor', 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home) => path.join(home, '.cursor', 'mcp.json'),
      note: '合并写入 ~/.cursor/mcp.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot',
    description: 'GitHub Copilot CLI / IDE，支持 ~/.copilot/skills 与 mcp-config.json。',
    detectPaths: (home, env) => [resolveEnvDir(env, 'COPILOT_HOME', path.join(home, '.copilot'))],
    skillDir: (home, env) => path.join(resolveEnvDir(env, 'COPILOT_HOME', path.join(home, '.copilot')), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env) =>
        path.join(resolveEnvDir(env, 'COPILOT_HOME', path.join(home, '.copilot')), 'mcp-config.json'),
      note: '合并写入 ~/.copilot/mcp-config.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'deepseek-harness',
    label: 'DeepSeek Harness',
    description: 'DeepSeek Harness（dsh），支持 ~/.dsh/skills 符号链接与 ~/.dsh/mcp.json MCP 同步。',
    detectPaths: (home, env) => [resolveEnvDir(env, 'DSH_HOME', path.join(home, '.dsh'))],
    skillDir: (home, env) => path.join(resolveEnvDir(env, 'DSH_HOME', path.join(home, '.dsh')), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env) => path.join(resolveEnvDir(env, 'DSH_HOME', path.join(home, '.dsh')), 'mcp.json'),
      note: '合并写入 ~/.dsh/mcp.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'droid',
    label: 'Droid',
    description: 'Factory Droid CLI，支持 ~/.factory/skills 符号链接与 ~/.factory/mcp.json。',
    detectPaths: (home, env) => [
      env.FACTORY_HOME_OVERRIDE && env.FACTORY_HOME_OVERRIDE.trim()
        ? path.join(path.resolve(env.FACTORY_HOME_OVERRIDE.trim()), '.factory')
        : path.join(home, '.factory'),
    ],
    skillDir: (home, env) =>
      path.join(
        env.FACTORY_HOME_OVERRIDE && env.FACTORY_HOME_OVERRIDE.trim()
          ? path.join(path.resolve(env.FACTORY_HOME_OVERRIDE.trim()), '.factory')
          : path.join(home, '.factory'),
        'skills',
      ),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env) =>
        path.join(
          env.FACTORY_HOME_OVERRIDE && env.FACTORY_HOME_OVERRIDE.trim()
            ? path.join(path.resolve(env.FACTORY_HOME_OVERRIDE.trim()), '.factory')
            : path.join(home, '.factory'),
          'mcp.json',
        ),
      note: '合并写入 ~/.factory/mcp.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'qoder',
    label: 'Qoder',
    description: 'Qoder 国际版，支持 ~/.qoder/skills 符号链接与 settings.json MCP 同步。',
    detectPaths: (home, env) => [resolveEnvDir(env, 'QODER_CONFIG_DIR', path.join(home, '.qoder'))],
    skillDir: (home, env) => path.join(resolveEnvDir(env, 'QODER_CONFIG_DIR', path.join(home, '.qoder')), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env) =>
        path.join(resolveEnvDir(env, 'QODER_CONFIG_DIR', path.join(home, '.qoder')), 'settings.json'),
      note: '合并写入 ~/.qoder/settings.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'qoder-cn',
    label: 'Qoder CN',
    description: 'Qoder 国内版，支持 ~/.qoder-cn/skills 符号链接与 settings.json MCP 同步。',
    detectPaths: (home, env) => [
      resolveQoderCnDir(home, env),
      path.join(home, '.qodercn'),
      path.join(home, '.qoder-cn'),
    ],
    skillDir: (home, env) => path.join(resolveQoderCnDir(home, env), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env) => path.join(resolveQoderCnDir(home, env), 'settings.json'),
      note: '合并写入 Qoder CN settings.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'grok-cli',
    label: 'Grok Build CLI',
    description: 'Grok Build CLI，支持 ~/.grok/skills 符号链接与 config.toml MCP 托管块。',
    detectPaths: (home, env) => [resolveEnvDir(env, 'GROK_HOME', path.join(home, '.grok'))],
    skillDir: (home, env) => path.join(resolveEnvDir(env, 'GROK_HOME', path.join(home, '.grok')), 'skills'),
    mcpConfig: {
      format: 'codex-toml',
      configPath: (home, env) =>
        path.join(resolveEnvDir(env, 'GROK_HOME', path.join(home, '.grok')), 'config.toml'),
      note: '以托管注释块写入 ~/.grok/config.toml 的 [mcp_servers.prismgate]',
    },
  },
  {
    id: 'zcode',
    label: 'ZCode',
    description: 'ZCode 桌面客户端，支持 ~/.zcode/skills 符号链接与 cli/config.json MCP 配置。',
    detectPaths: (home) => [path.join(home, '.zcode')],
    skillDir: (home) => path.join(home, '.zcode', 'skills'),
    mcpConfig: {
      format: 'zcode',
      configPath: (home) => path.join(home, '.zcode', 'cli', 'config.json'),
      note: '合并写入 ~/.zcode/cli/config.json 的 mcp.servers.prismgate',
    },
  },
  {
    id: 'workbuddy',
    label: 'WorkBuddy',
    description: 'WorkBuddy 客户端，支持 ~/.workbuddy/skills 符号链接与 mcp.json。',
    detectPaths: (home, env) => [resolveEnvDir(env, 'WORKBUDDY_CONFIG_DIR', path.join(home, '.workbuddy'))],
    skillDir: (home, env) =>
      path.join(resolveEnvDir(env, 'WORKBUDDY_CONFIG_DIR', path.join(home, '.workbuddy')), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env) =>
        path.join(resolveEnvDir(env, 'WORKBUDDY_CONFIG_DIR', path.join(home, '.workbuddy')), 'mcp.json'),
      note: '合并写入 ~/.workbuddy/mcp.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'workbuddy-ai',
    label: 'WorkBuddy AI',
    description: 'WorkBuddy 国际版，支持 ~/.workbuddy-ai/skills 符号链接与 mcp.json。',
    detectPaths: (home) => [path.join(home, '.workbuddy-ai')],
    skillDir: (home) => path.join(home, '.workbuddy-ai', 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home) => path.join(home, '.workbuddy-ai', 'mcp.json'),
      note: '合并写入 ~/.workbuddy-ai/mcp.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'codebuddy',
    label: 'CodeBuddy',
    description: 'CodeBuddy CLI / IDE，支持 ~/.codebuddy/skills 符号链接与 .mcp.json / mcp.json。',
    detectPaths: (home, env) => [resolveEnvDir(env, 'CODEBUDDY_CONFIG_DIR', path.join(home, '.codebuddy'))],
    skillDir: (home, env) =>
      path.join(resolveEnvDir(env, 'CODEBUDDY_CONFIG_DIR', path.join(home, '.codebuddy')), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env) => {
        const dir = resolveEnvDir(env, 'CODEBUDDY_CONFIG_DIR', path.join(home, '.codebuddy'));
        for (const name of ['.mcp.json', 'mcp.json']) {
          const candidate = path.join(dir, name);
          if (fs.existsSync(candidate)) return candidate;
        }
        return path.join(dir, '.mcp.json');
      },
      note: '合并写入 ~/.codebuddy/.mcp.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'openmausbot',
    label: 'OpenMausBot',
    description: 'OpenMausBot 平台，支持 ~/.openmausbot/imported-skills 符号链接。',
    detectPaths: (home, env) => [resolveEnvDir(env, 'OMB_DATA_DIR', path.join(home, '.openmausbot'))],
    skillDir: (home, env) =>
      path.join(resolveEnvDir(env, 'OMB_DATA_DIR', path.join(home, '.openmausbot')), 'imported-skills'),
    mcpConfig: null,
  },
  {
    id: 'trae-cn',
    label: 'TRAE CN',
    description: 'TRAE 国内版 IDE，支持 ~/.trae-cn/skills 与 User/mcp.json 自动配置。',
    detectPaths: (home, env, platform) => [
      path.join(home, '.trae-cn'),
      path.join(resolveAppDataDir(home, env, platform), 'Trae CN'),
    ],
    skillDir: (home) => path.join(home, '.trae-cn', 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env, platform) =>
        path.join(resolveAppDataDir(home, env, platform), 'Trae CN', 'User', 'mcp.json'),
      note: '合并写入 Trae CN/User/mcp.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'qwen',
    label: 'Qwen Code',
    description: 'Qwen Code CLI，支持 ~/.qwen/skills 符号链接与 settings.json MCP 配置。',
    detectPaths: (home, env) => [resolveEnvDir(env, 'QWEN_HOME', path.join(home, '.qwen'))],
    skillDir: (home, env) => path.join(resolveEnvDir(env, 'QWEN_HOME', path.join(home, '.qwen')), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env) => path.join(resolveEnvDir(env, 'QWEN_HOME', path.join(home, '.qwen')), 'settings.json'),
      note: '合并写入 ~/.qwen/settings.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'kimi',
    label: 'Kimi Code',
    description: 'Kimi Code CLI / 桌面端，支持 ~/.kimi-code/skills 与 mcp.json。',
    detectPaths: (home, env) => [
      resolveKimiDir(home, env),
      path.join(home, '.kimi-code'),
      path.join(home, '.kimi'),
    ],
    skillDir: (home, env) => path.join(resolveKimiDir(home, env), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env) => path.join(resolveKimiDir(home, env), 'mcp.json'),
      note: '合并写入 Kimi Code mcp.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'cline',
    label: 'Cline',
    description: 'Cline CLI，支持 ~/.cline/skills 符号链接与 data/settings/cline_mcp_settings.json。',
    detectPaths: (home, env) => [resolveEnvDir(env, 'CLINE_DIR', path.join(home, '.cline'))],
    skillDir: (home, env) => path.join(resolveEnvDir(env, 'CLINE_DIR', path.join(home, '.cline')), 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home, env) => {
        if (env.CLINE_MCP_SETTINGS_PATH && env.CLINE_MCP_SETTINGS_PATH.trim()) {
          return path.resolve(env.CLINE_MCP_SETTINGS_PATH.trim());
        }
        const dataDir =
          env.CLINE_DATA_DIR && env.CLINE_DATA_DIR.trim()
            ? path.resolve(env.CLINE_DATA_DIR.trim())
            : path.join(resolveEnvDir(env, 'CLINE_DIR', path.join(home, '.cline')), 'data');
        return path.join(dataDir, 'settings', 'cline_mcp_settings.json');
      },
      note: '合并写入 cline_mcp_settings.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'windsurf',
    label: 'Windsurf',
    description: 'Windsurf IDE，支持 ~/.codeium/windsurf/skills 与 mcp_config.json。',
    detectPaths: (home) => [path.join(home, '.codeium', 'windsurf')],
    skillDir: (home) => path.join(home, '.codeium', 'windsurf', 'skills'),
    mcpConfig: {
      format: 'mcpServers',
      configPath: (home) => path.join(home, '.codeium', 'windsurf', 'mcp_config.json'),
      note: '合并写入 ~/.codeium/windsurf/mcp_config.json 的 mcpServers.prismgate',
    },
  },
  {
    id: 'zed',
    label: 'Zed',
    description: 'Zed 编辑器，支持 ~/.agents/skills 共享技能目录符号链接。',
    detectPaths: (home, env, platform) => [
      path.join(home, '.config', 'zed'),
      path.join(resolveAppDataDir(home, env, platform), 'Zed'),
    ],
    skillDir: (home) => path.join(home, '.agents', 'skills'),
    mcpConfig: null,
  },
];

// 兼容旧名称导出
export const AGENT_SKILL_TARGETS = AGENT_TARGETS;

export type SkillPolicyConfig = {
  exposeImage?: boolean;
  exposeVideo?: boolean;
  exposeAudio?: boolean;
  disabledTools?: string[];
  enabledTools?: string[];
};

export type RenderSkillOptions = {
  baseUrl?: string;
  enabled?: boolean;
  config?: SkillPolicyConfig | null;
};

export type CustomSkillTarget = {
  id: string;
  label: string;
  skillsDir: string;
};

export type LibraryOptions = RenderSkillOptions & {
  libraryRoot?: string;
  entryPath?: string;
  nodePath?: string;
  apiKeyFile?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  customTargets?: CustomSkillTarget[];
};

export type SkillLinkStatus = 'linked' | 'copied' | 'drifted' | 'unlinked' | 'unsupported';
export type McpSyncStatus = 'synced' | 'outdated' | 'unconfigured' | 'conflict' | 'unsupported';

export type AgentIntegrationStatus = {
  id: string;
  label: string;
  description: string;
  detected: boolean;
  isCustom?: boolean;
  skill: {
    supported: boolean;
    status: SkillLinkStatus;
    skillsDir: string | null;
    installDir: string | null;
    linkTarget: string | null;
    installedVersion: string | null;
  };
  mcp: {
    supported: boolean;
    status: McpSyncStatus;
    configPath: string | null;
    format: McpConfigFormat | null;
    note: string | null;
  };
};

export type AgentLibraryPaths = {
  libraryRoot: string;
  skillsRoot: string;
  skillDir: string;
  skillFilePath: string;
  scriptFilePath: string;
  mcpRoot: string;
  mcpManifestPath: string;
};

export function resolveDefaultLibraryRoot(serviceHome?: string): string {
  if (typeof serviceHome === 'string' && serviceHome.trim()) {
    return path.join(path.resolve(serviceHome), 'agent-library');
  }
  return path.join(os.tmpdir(), 'prismgate-agent-library');
}

export function resolveLibraryPaths(libraryRoot: string): AgentLibraryPaths {
  const root = path.resolve(libraryRoot);
  const skillsRoot = path.join(root, 'skills');
  const skillDir = path.join(skillsRoot, PRISM_SKILL_NAME);
  const mcpRoot = path.join(root, 'mcp');
  return {
    libraryRoot: root,
    skillsRoot,
    skillDir,
    skillFilePath: path.join(skillDir, 'SKILL.md'),
    scriptFilePath: path.join(skillDir, 'scripts', 'prismgate.mjs'),
    mcpRoot,
    mcpManifestPath: path.join(mcpRoot, 'prismgate.json'),
  };
}

export function normalizeLocalBaseUrl(raw?: string): string {
  const candidate = typeof raw === 'string' && raw.trim() ? raw.trim() : 'http://127.0.0.1:18998';
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('本机网关地址无效');
  }
  if (
    parsed.protocol !== 'http:' ||
    parsed.hostname !== '127.0.0.1' ||
    parsed.username ||
    parsed.password ||
    !parsed.port
  ) {
    throw new Error('Skill 仅允许绑定本机 127.0.0.1 HTTP 网关地址');
  }
  return `http://127.0.0.1:${parsed.port}`;
}

function isCapabilityAllowed(
  kind: 'image' | 'video' | 'audio',
  enabled: boolean,
  config?: SkillPolicyConfig | null,
): boolean {
  if (!enabled) return false;
  if (!config || typeof config !== 'object') return true;
  if (kind === 'image' && config.exposeImage === false) return false;
  if (kind === 'video' && config.exposeVideo === false) return false;
  if (kind === 'audio' && config.exposeAudio === false) return false;
  return true;
}

export function renderSkillMarkdown(options: RenderSkillOptions = {}): string {
  const baseUrl = normalizeLocalBaseUrl(options.baseUrl);
  const enabled = options.enabled !== false;
  const allowImage = isCapabilityAllowed('image', enabled, options.config);
  const allowVideo = isCapabilityAllowed('video', enabled, options.config);
  const allowAudio = isCapabilityAllowed('audio', enabled, options.config);

  const capabilityLines = [
    '- **模型与路由查询**：`models`、`capabilities`、`route`、`analytics`、`task`、`cancel`',
    `- **图片生成（文生图 / 图生图）**：${allowImage ? '已启用（默认 `auto/image-best`）' : '当前已被本机策略禁用'}`,
    `- **视频生成（文生 / 图生 / 延长）**：${allowVideo ? '已启用（默认 `auto/video-best`）' : '当前已被本机策略禁用'}`,
    `- **音乐 / 配音 TTS / 语音转写 ASR**：${allowAudio ? '已启用（默认 `auto/music-best`、`auto/tts-best`、`auto/transcribe-best`）' : '当前已被本机策略禁用'}`,
  ].join('\n');

  const examples: string[] = [
    '```bash',
    '# 1. 查看当前可用模型与推荐别名',
    'node scripts/prismgate.mjs models',
    'node scripts/prismgate.mjs route --model auto/image-best --strategy balanced',
  ];

  if (allowImage) {
    examples.push(
      '',
      '# 2. 文生图 / 图生图（自动轮询并将结果落盘，返回 local_files）',
      'node scripts/prismgate.mjs image --prompt "赛博朋克雨夜霓虹街景" --aspect-ratio 16:9 --save ./output/scene.png',
    );
  }
  if (allowVideo) {
    examples.push(
      '',
      '# 3. 文生视频 / 图生视频',
      'node scripts/prismgate.mjs video --prompt "镜头缓慢推进，雨滴落在霓虹积水上" --aspect-ratio 16:9 --save ./output/clip.mp4',
    );
  }
  if (allowAudio) {
    examples.push(
      '',
      '# 4. 配音合成（TTS）、音乐生成与本地音频转写（ASR）',
      'node scripts/prismgate.mjs tts --prompt "欢迎使用本机多模态聚合网关" --save ./output/voice.mp3',
      'node scripts/prismgate.mjs music --prompt "轻快温暖的电子 Lo-Fi 背景音乐" --save ./output/bgm.mp3',
      'node scripts/prismgate.mjs transcribe --file ./input/audio.mp3',
    );
  }
  examples.push(
    '',
    '# 5. 查询或取消异步任务',
    'node scripts/prismgate.mjs task --id <task_id> --kind image',
    'node scripts/prismgate.mjs cancel --id <task_id>',
    '```',
  );

  return `---
name: ${PRISM_SKILL_NAME}
description: 调用本机 PrismGate 多模态聚合网关执行图片生成、视频生成、音乐生成、语音合成（TTS）、音频转写（ASR）及模型/路由查询。当用户需要通过本机 PrismGate 生成多媒体素材或查询可用模型时使用。
metadata:
  version: "${PRISM_SKILL_VERSION}"
  gateway: "${baseUrl}"
  managed_by: "prismgate-library"
---

# PrismGate 本机多模态技能

通过随技能附带的零依赖脚本 \`scripts/prismgate.mjs\` 直接调用本机 PrismGate HTTP 网关（默认 \`${baseUrl}\`），无需常驻 MCP 子进程，也不占用长驻上下文。本技能由 PrismGate 托管库统一维护，并通过符号链接分发到各 Agent。

## 当前可用能力

${capabilityLines}

## 鉴权说明（已自动就绪，禁止明文写入技能文件）

本技能已自动关联本机专用子密钥文件（仅当前用户可读，不含明文密钥），通常**无需手动配置环境变量**即可直接运行。如需覆盖或切换到其他子密钥，支持以下环境变量（优先级从高到低）：

- \`PRISMGATE_API_KEY\`：直接传入子密钥（仅限当前进程环境变量，不要写入仓库或日志）
- \`PRISMGATE_API_KEY_FILE\`：指向自定义本地密钥文件路径
- \`PRISMGATE_API_BASE\`：覆盖本机网关地址（仅允许 \`http://127.0.0.1:<port>\`，默认 \`${baseUrl}\`）

## 常用命令

请在本技能目录下运行（或使用本技能 \`scripts/prismgate.mjs\` 的绝对路径）：

${examples.join('\n')}

## 执行规范

1. **优先使用 \`auto/*\` 路由别名**：先用 \`models\` 或 \`route\` 检查当前可用模型，除非用户指定具体模型，否则保持默认 \`auto/*\`。
2. **明确保存路径**：生成图片、视频或音频时，尽量传入 \`--save <目标路径>\`；未指定时脚本会自动落盘到系统临时目录并在 JSON 的 \`local_files\` 字段返回绝对路径。
3. **仅限本机回环**：脚本强制只连接 \`127.0.0.1\`，并受 PrismGate 本机权限策略实时约束。
4. **故障排查**：若返回 \`未配置本机子密钥\` 或 \`HTTP 401\`，提示用户前往 PrismGate「API 接入」签发子密钥并配置环境变量；若返回连接失败，确认 PrismGate 客户端正在运行。
`;
}

export function renderSkillScript(options: { baseUrl?: string; apiKeyFile?: string } = {}): string {
  const defaultBaseUrl = normalizeLocalBaseUrl(options.baseUrl);
  const defaultKeyFile =
    typeof options.apiKeyFile === 'string' && options.apiKeyFile.trim() ? options.apiKeyFile.trim() : '';
  return `#!/usr/bin/env node
// PrismGate Agent Skill CLI v${PRISM_SKILL_VERSION}
// 零外部依赖，仅支持连接本机 127.0.0.1 PrismGate 网关。
import { readFile, writeFile, stat, mkdtemp, mkdir } from 'node:fs/promises';
import { dirname, extname, join, parse, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';

const DEFAULT_BASE = ${JSON.stringify(defaultBaseUrl)};
const DEFAULT_KEY_FILE = ${JSON.stringify(defaultKeyFile)};
const ROUTES = {
  image: '/v1/images/tasks',
  video: '/v1/videos',
  audio: '/v1/audio/tasks',
  transcribe: '/v1/audio/transcriptions',
};
const LEGACY_READONLY_TOOLS = new Set([
  'list_models',
  'get_capabilities',
  'route_preview',
  'get_analytics',
  'get_task',
]);
const SUBCOMMAND_TO_TOOL = {
  models: 'list_models',
  capabilities: 'get_capabilities',
  route: 'route_preview',
  analytics: 'get_analytics',
  image: 'generate_image',
  video: 'generate_video',
  music: 'generate_music',
  tts: 'text_to_speech',
  transcribe: 'transcribe_audio',
  task: 'get_task',
  cancel: 'cancel_task',
};

function parseArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i];
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    const key = (eq >= 0 ? token.slice(2, eq) : token.slice(2)).trim();
    if (!key) continue;
    let value = true;
    if (eq >= 0) {
      value = token.slice(eq + 1);
    } else if (i + 1 < rest.length && !rest[i + 1].startsWith('--')) {
      value = rest[++i];
    }
    if (key === 'image') {
      (opts.images ??= []).push(String(value));
    } else {
      opts[key] = value;
    }
  }
  return { command, opts };
}

function resolveRoot() {
  const raw =
    process.env.PRISMGATE_API_BASE ||
    process.env.PRISMGATE_BASE_URL ||
    process.env.GM_BASE_URL ||
    DEFAULT_BASE;
  const root = new URL(raw);
  if (root.protocol !== 'http:' || root.hostname !== '127.0.0.1' || root.username || root.password) {
    throw new Error('仅支持本机 127.0.0.1 PrismGate 网关');
  }
  return root;
}

async function resolveKey() {
  const keyFile = process.env.PRISMGATE_API_KEY_FILE || process.env.GM_API_KEY_FILE || DEFAULT_KEY_FILE;
  const direct = process.env.PRISMGATE_API_KEY || process.env.GM_API_KEY;
  if (direct && direct.trim()) return direct.trim();
  if (keyFile && keyFile.trim()) {
    return (await readFile(keyFile.trim(), 'utf8')).trim();
  }
  throw new Error('未配置本机子密钥，请打开 PrismGate「MCP & Skills」自动生成或设置 PRISMGATE_API_KEY_FILE');
}

async function request(root, key, pathname, data, raw = false) {
  const url = new URL(pathname, root);
  if (url.origin !== root.origin) throw new Error('禁止跨站请求');
  const res = await fetch(url, {
    method: data !== undefined ? 'POST' : 'GET',
    redirect: 'error',
    headers: {
      Authorization: 'Bearer ' + key,
      'Content-Type': 'application/json',
    },
    body: data !== undefined ? JSON.stringify(data) : undefined,
    signal: AbortSignal.timeout(120000),
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
}

async function assertPolicy(root, key, toolName) {
  const url = new URL('/api/v1-gateway/mcp-policy', root);
  if (url.origin !== root.origin) throw new Error('禁止跨站请求');
  const res = await fetch(url, {
    method: 'GET',
    redirect: 'error',
    headers: { Authorization: 'Bearer ' + key },
    signal: AbortSignal.timeout(15000),
  });
  if (res.status === 404 || res.status === 405) {
    if (!LEGACY_READONLY_TOOLS.has(toolName)) {
      throw new Error('旧版网关未提供策略接口，已按只读安全模式禁止该操作');
    }
    return;
  }
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const policy = await res.json();
  if (!policy || typeof policy !== 'object' || typeof policy.enabled !== 'boolean') {
    throw new Error('本机策略响应无效');
  }
  if (!policy.enabled) throw new Error('本机 MCP & Skills 服务已停用');
  if (Array.isArray(policy.disabledTools) && policy.disabledTools.includes(toolName)) {
    throw new Error('该工具已被本机策略禁用');
  }
  if (toolName === 'generate_image' && policy.exposeImage === false) {
    throw new Error('生图工具已被本机策略禁用');
  }
  if (toolName === 'generate_video' && policy.exposeVideo === false) {
    throw new Error('生视频工具已被本机策略禁用');
  }
  if (['generate_music', 'text_to_speech', 'transcribe_audio'].includes(toolName) && policy.exposeAudio === false) {
    throw new Error('语音与音乐工具已被本机策略禁用');
  }
}

async function saveMedia(root, key, result, outputPath) {
  let index = 0;
  for (const field of ['images', 'audios', 'videos', 'data']) {
    if (!Array.isArray(result[field])) continue;
    for (const item of result[field]) {
      const value = typeof item === 'string' ? item : item?.url;
      if (!value) continue;
      let parsedUrl;
      try {
        parsedUrl = new URL(value);
      } catch {
        continue;
      }
      if (parsedUrl.origin !== root.origin || !/^\\/v1\\/assets\\/[a-z0-9-]+$/.test(parsedUrl.pathname)) {
        continue;
      }
      let target = outputPath ? resolve(String(outputPath)) : '';
      if (!target) {
        target = join(await mkdtemp(join(tmpdir(), 'prismgate-')), 'asset.bin');
      } else {
        await mkdir(dirname(target), { recursive: true });
      }
      const { dir, name, ext } = parse(target);
      const file = join(dir, index ? name + '-' + index + ext : name + ext);
      const buf = await request(root, key, parsedUrl.pathname, undefined, true);
      await writeFile(file, buf, { flag: 'wx', mode: 0o600 });
      (result.local_files ??= []).push(file);
      index++;
    }
  }
  return result;
}

async function pollTask(root, key, kind, initial, timeoutMs) {
  let result = initial;
  const until = Date.now() + timeoutMs;
  while (
    result?.id &&
    ['queued', 'running', 'processing', 'submitting'].includes(result.status) &&
    Date.now() < until
  ) {
    await wait(1500);
    result = await request(root, key, ROUTES[kind] + '/' + encodeURIComponent(result.id));
  }
  return result;
}

function printHelp() {
  console.log(\`PrismGate Agent Skill CLI v${PRISM_SKILL_VERSION}

用法: node scripts/prismgate.mjs <command> [options]

命令:
  models       [--category all|text|image|video|music|audio|transcribe] [--all]
  capabilities
  route        --model <alias> [--strategy balanced|free|fast|quality|stable|cost]
  analytics    [--days 30]
  image        --prompt <text> [--model auto/image-best] [--aspect-ratio 16:9] [--n 1] [--negative-prompt <text>] [--image <url>] [--save <path>]
  video        --prompt <text> [--model auto/video-best] [--aspect-ratio 16:9] [--duration <sec>] [--image <url>] [--video-media-id <id>] [--save <path>]
  music        --prompt <text> [--model auto/music-best] [--save <path>]
  tts          --prompt <text> [--model auto/tts-best] [--voice <voice>] [--save <path>]
  transcribe   (--file <path> | --audio-base64 <b64>) [--model auto/transcribe-best] [--prompt <text>]
  task         --id <task_id> [--kind image|video|audio|transcribe]
  cancel       --id <task_id>
\`);
}

async function main() {
  const { command, opts } = parseArgs(process.argv.slice(2));
  if (command === 'help' || command === '--help' || command === '-h') {
    printHelp();
    return;
  }
  const toolName = SUBCOMMAND_TO_TOOL[command];
  if (!toolName) {
    throw new Error('未知命令: ' + command + '（运行 help 查看用法）');
  }
  const root = resolveRoot();
  const key = await resolveKey();
  await assertPolicy(root, key, toolName);

  let data;
  if (command === 'models') {
    const res = await request(root, key, '/v1/models');
    const list = Array.isArray(res?.data) ? res.data : [];
    const category = typeof opts.category === 'string' ? opts.category : 'all';
    const includeAll = Boolean(opts.all);
    data = list.filter(
      (m) =>
        (category === 'all' || m.category === category) &&
        (includeAll || m.recommended !== false),
    );
  } else if (command === 'capabilities') {
    data = await request(root, key, '/api/v1-gateway/capabilities');
  } else if (command === 'route') {
    if (!opts.model) throw new Error('缺少 --model 参数');
    const qs = new URLSearchParams({ model: String(opts.model) });
    if (opts.strategy) qs.set('strategy', String(opts.strategy));
    data = await request(root, key, '/api/v1-gateway/route-preview?' + qs.toString());
  } else if (command === 'analytics') {
    const days = Number(opts.days ?? 30);
    data = await request(root, key, '/api/v1-gateway/analytics?days=' + (Number.isFinite(days) ? days : 30));
  } else if (command === 'task') {
    const id = String(opts.id || '');
    const kind = String(opts.kind || 'image');
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('无效任务编号');
    if (!Object.hasOwn(ROUTES, kind)) throw new Error('未知任务类型');
    data = await request(root, key, ROUTES[kind] + '/' + id);
  } else if (command === 'cancel') {
    const id = String(opts.id || '');
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('无效任务编号');
    data = await request(root, key, '/v1/tasks/' + id + '/cancel', {});
  } else if (command === 'transcribe') {
    let file = typeof opts['audio-base64'] === 'string' ? opts['audio-base64'].replace(/^data:[^,]+,/, '') : '';
    const types = {
      '.wav': 'audio/wav',
      '.mp3': 'audio/mpeg',
      '.m4a': 'audio/mp4',
      '.ogg': 'audio/ogg',
      '.webm': 'audio/webm',
    };
    const filePath = typeof opts.file === 'string' ? opts.file : '';
    const type = types[extname(filePath).toLowerCase()];
    if (filePath) {
      const info = await stat(filePath);
      if (!type || !info.isFile() || info.size > 23000000) throw new Error('音频文件无效或超过 23MB');
      file = (await readFile(filePath)).toString('base64');
    }
    if (!file) throw new Error('缺少 --file 或 --audio-base64');
    const initial = await request(root, key, ROUTES.transcribe, {
      model: String(opts.model || 'auto/transcribe-best'),
      file,
      content_type: type,
      ...(opts.prompt ? { prompt: String(opts.prompt) } : {}),
    });
    data = await pollTask(root, key, 'transcribe', initial, 240000);
  } else if (command === 'tts') {
    if (!opts.prompt) throw new Error('缺少 --prompt 参数');
    const payload = {
      model: String(opts.model || 'auto/tts-best'),
      input: String(opts.prompt),
      prompt: String(opts.prompt),
      ...(opts.voice ? { voice: String(opts.voice) } : {}),
    };
    const audio = await request(root, key, '/v1/audio/speech', payload, true);
    const ext = audio.subarray(0, 4).toString('ascii') === 'RIFF' ? '.wav' : '.mp3';
    const target = opts.save
      ? resolve(String(opts.save))
      : join(await mkdtemp(join(tmpdir(), 'prismgate-')), 'speech' + ext);
    if (opts.save) await mkdir(dirname(target), { recursive: true });
    await writeFile(target, audio, { flag: 'wx', mode: 0o600 });
    data = { status: 'succeeded', local_files: [target], bytes: audio.length };
  } else {
    if (!opts.prompt) throw new Error('缺少 --prompt 参数');
    const kind = command === 'image' ? 'image' : command === 'video' ? 'video' : 'audio';
    const defaultModel =
      command === 'image' ? 'auto/image-best' : command === 'video' ? 'auto/video-best' : 'auto/music-best';
    const payload = {
      model: String(opts.model || defaultModel),
      prompt: String(opts.prompt),
      ...(opts['aspect-ratio'] ? { aspect_ratio: String(opts['aspect-ratio']) } : {}),
      ...(opts['negative-prompt'] ? { negative_prompt: String(opts['negative-prompt']) } : {}),
      ...(opts.duration ? { duration: String(opts.duration) } : {}),
      ...(opts['video-media-id'] ? { video_media_id: String(opts['video-media-id']) } : {}),
      ...(opts.n ? { n: Number(opts.n) } : {}),
      ...(Array.isArray(opts.images) && opts.images.length ? { images: opts.images } : {}),
    };
    const initial = await request(root, key, ROUTES[kind], payload);
    const polled = await pollTask(root, key, kind, initial, kind === 'video' ? 480000 : 240000);
    data = await saveMedia(root, key, polled, opts.save);
  }

  process.stdout.write(JSON.stringify(data, null, 2) + '\\n');
}

main().catch((err) => {
  process.stderr.write(JSON.stringify({ error: err?.message || String(err) }) + '\\n');
  process.exit(1);
});
`;
}

export function buildMcpServerDefinition(options: {
  baseUrl?: string;
  nodePath?: string;
  entryPath?: string;
  apiKeyFile?: string;
}): {
  command: string;
  args: string[];
  env: {
    PRISMGATE_API_BASE: string;
    PRISMGATE_API_KEY_FILE: string;
  };
} {
  const baseUrl = normalizeLocalBaseUrl(options.baseUrl);
  const command = typeof options.nodePath === 'string' && options.nodePath.trim() ? options.nodePath.trim() : 'node';
  const entryPath =
    typeof options.entryPath === 'string' && options.entryPath.trim()
      ? options.entryPath.trim()
      : '<prismgate-mcp-entry.mjs>';
  const keyFile =
    typeof options.apiKeyFile === 'string' && options.apiKeyFile.trim()
      ? options.apiKeyFile.trim()
      : DEFAULT_KEY_FILE_PLACEHOLDER;
  return {
    command,
    args: [entryPath],
    env: {
      PRISMGATE_API_BASE: baseUrl,
      PRISMGATE_API_KEY_FILE: keyFile,
    },
  };
}

export function renderMcpLibraryManifest(options: {
  baseUrl?: string;
  nodePath?: string;
  entryPath?: string;
  apiKeyFile?: string;
}): string {
  const server = buildMcpServerDefinition(options);
  return (
    JSON.stringify(
      {
        managedBy: 'prismgate-library',
        version: PRISM_SKILL_VERSION,
        mcpServers: {
          prismgate: server,
        },
      },
      null,
      2,
    ) + '\n'
  );
}

function writeFileIfChanged(filePath: string, content: string): boolean {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (fs.existsSync(filePath)) {
    try {
      const existing = fs.readFileSync(filePath, 'utf8');
      if (existing === content) return false;
    } catch {}
  }
  fs.writeFileSync(filePath, content, 'utf8');
  return true;
}

export function ensureAgentLibrary(options: LibraryOptions = {}): {
  paths: AgentLibraryPaths;
  skillMarkdown: string;
  scriptSource: string;
  mcpManifest: string;
  updated: boolean;
} {
  const baseUrl = normalizeLocalBaseUrl(options.baseUrl);
  const paths = resolveLibraryPaths(options.libraryRoot || resolveDefaultLibraryRoot());
  const skillMarkdown = renderSkillMarkdown({ ...options, baseUrl });
  const scriptSource = renderSkillScript({ baseUrl, apiKeyFile: options.apiKeyFile });
  const mcpManifest = renderMcpLibraryManifest({
    baseUrl,
    nodePath: options.nodePath,
    entryPath: options.entryPath,
    apiKeyFile: options.apiKeyFile,
  });

  const c1 = writeFileIfChanged(paths.skillFilePath, skillMarkdown);
  const c2 = writeFileIfChanged(paths.scriptFilePath, scriptSource);
  const c3 = writeFileIfChanged(paths.mcpManifestPath, mcpManifest);

  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(paths.scriptFilePath, 0o755);
    } catch {}
  }

  return {
    paths,
    skillMarkdown,
    scriptSource,
    mcpManifest,
    updated: c1 || c2 || c3,
  };
}

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function extractInstalledVersion(markdown: string): string | null {
  const match = markdown.match(/^\s*version:\s*"?([0-9A-Za-z._-]+)"?\s*$/m);
  return match ? match[1] : null;
}

function normalizePathForCompare(p: string): string {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {}
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveSafeCustomSkillsDir(customDir: string): { skillsDir: string; installDir: string } {
  const raw = typeof customDir === 'string' ? customDir.trim() : '';
  if (!raw || !path.isAbsolute(raw)) {
    throw new Error('自定义安装目录必须是绝对路径');
  }
  const segments = raw.split(/[\\/]+/);
  if (segments.includes('..')) {
    throw new Error('自定义安装目录不允许包含路径穿越段');
  }
  const normalized = path.resolve(raw);
  const parsed = path.parse(normalized);
  if (normalized === parsed.root) {
    throw new Error('不能直接将磁盘根目录作为 Skill 安装目录');
  }
  const baseName = path.basename(normalized).toLowerCase();
  if (baseName === PRISM_SKILL_NAME) {
    return { skillsDir: path.dirname(normalized), installDir: normalized };
  }
  return { skillsDir: normalized, installDir: path.join(normalized, PRISM_SKILL_NAME) };
}

function getAgentDef(targetId: string): AgentTargetDef {
  const def = AGENT_TARGETS.find((item) => item.id === targetId);
  if (!def) throw new Error(`不支持的 Agent 目标: ${targetId}`);
  return def;
}

function resolveSkillTargetPath(
  targetId: string,
  customDir?: string,
  homeDir = os.homedir(),
  env = process.env,
  platform = process.platform,
): { skillsDir: string; installDir: string; label: string } {
  if (targetId === 'custom') {
    const resolved = resolveSafeCustomSkillsDir(customDir || '');
    return { ...resolved, label: '自定义目录' };
  }
  const def = getAgentDef(targetId);
  if (!def.skillDir) {
    throw new Error(`${def.label} 不支持本地 Skill 目录`);
  }
  const skillsDir = path.resolve(def.skillDir(path.resolve(homeDir), env, platform));
  return {
    skillsDir,
    installDir: path.join(skillsDir, PRISM_SKILL_NAME),
    label: def.label,
  };
}

function inspectSingleSkillPath(installDir: string, librarySkillDir: string): {
  status: SkillLinkStatus;
  linkTarget: string | null;
  installedVersion: string | null;
} {
  let stat: fs.Stats | null = null;
  try {
    stat = fs.lstatSync(installDir);
  } catch {
    return { status: 'unlinked', linkTarget: null, installedVersion: null };
  }

  let installedVersion: string | null = null;
  const skillMd = path.join(installDir, 'SKILL.md');
  if (fs.existsSync(skillMd)) {
    try {
      installedVersion = extractInstalledVersion(fs.readFileSync(skillMd, 'utf8'));
    } catch {}
  }

  if (stat.isSymbolicLink()) {
    let rawLink = '';
    try {
      rawLink = fs.readlinkSync(installDir);
    } catch {}
    const resolvedTarget = rawLink ? path.resolve(path.dirname(installDir), rawLink) : '';
    const same =
      Boolean(resolvedTarget) &&
      normalizePathForCompare(resolvedTarget) === normalizePathForCompare(librarySkillDir);
    return {
      status: same ? 'linked' : 'drifted',
      linkTarget: resolvedTarget || null,
      installedVersion,
    };
  }

  if (stat.isDirectory()) {
    return {
      status: 'copied',
      linkTarget: null,
      installedVersion,
    };
  }

  return { status: 'drifted', linkTarget: null, installedVersion: null };
}

function isPureManagedSkillCopy(dirPath: string): boolean {
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'SKILL.md' && entry.isFile()) continue;
      if (entry.name === 'scripts' && entry.isDirectory()) {
        const scriptEntries = fs.readdirSync(path.join(dirPath, 'scripts'), { withFileTypes: true });
        if (scriptEntries.every((e) => e.isFile() && e.name === 'prismgate.mjs')) continue;
      }
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function removeLinkOnly(linkPath: string): void {
  const stat = fs.lstatSync(linkPath);
  if (!stat.isSymbolicLink()) {
    throw new Error('目标路径不是符号链接');
  }
  fs.unlinkSync(linkPath);
}

export function normalizeCustomSkillTarget(customDir: string, customLabel?: string): CustomSkillTarget {
  const { skillsDir } = resolveSafeCustomSkillsDir(customDir);
  const key = process.platform === 'win32' ? skillsDir.toLowerCase() : skillsDir;
  const id = `custom:${sha256(key).slice(0, 10)}`;
  let label = typeof customLabel === 'string' && customLabel.trim() ? customLabel.trim() : '';
  if (!label) {
    const base = path.basename(skillsDir);
    const parent = path.basename(path.dirname(skillsDir));
    if (base.toLowerCase() === 'skills' && parent) {
      label = `${parent}/${base}`;
    } else {
      label = base || skillsDir;
    }
  }
  return { id, label, skillsDir };
}

export function linkAgentSkill(
  params: LibraryOptions & {
    targetId: AgentTargetId | 'custom';
    customDir?: string;
  },
): {
  targetId: AgentTargetId | 'custom';
  label: string;
  skillsDir: string;
  installDir: string;
  linkTarget: string;
  backupDir: string | null;
  version: string;
} {
  const homeDir = path.resolve(params.homeDir || os.homedir());
  const env = params.env || process.env;
  const platform = params.platform || process.platform;
  const lib = ensureAgentLibrary(params);
  const { skillsDir, installDir, label } = resolveSkillTargetPath(
    params.targetId,
    params.customDir,
    homeDir,
    env,
    platform,
  );

  try {
    fs.mkdirSync(skillsDir, { recursive: true });
  } catch (err) {
    throw new Error(`无法创建目标目录（${skillsDir}）：${(err as Error)?.message || String(err)}`);
  }
  let backupDir: string | null = null;

  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(installDir);
  } catch {}

  if (existing) {
    if (existing.isSymbolicLink()) {
      const inspected = inspectSingleSkillPath(installDir, lib.paths.skillDir);
      if (inspected.status === 'linked') {
        return {
          targetId: params.targetId,
          label,
          skillsDir,
          installDir,
          linkTarget: lib.paths.skillDir,
          backupDir: null,
          version: PRISM_SKILL_VERSION,
        };
      }
      removeLinkOnly(installDir);
    } else if (existing.isDirectory()) {
      if (isPureManagedSkillCopy(installDir)) {
        fs.rmSync(installDir, { recursive: true, force: true });
      } else {
        backupDir = `${installDir}.bak.${Date.now()}`;
        fs.renameSync(installDir, backupDir);
      }
    } else {
      throw new Error(`目标位置已存在同名文件，无法创建符号链接: ${installDir}`);
    }
  }

  const symlinkType: fs.symlink.Type = platform === 'win32' ? 'junction' : 'dir';
  try {
    fs.symlinkSync(lib.paths.skillDir, installDir, symlinkType);
  } catch (err) {
    throw new Error(`创建符号链接失败（${installDir}）：${(err as Error)?.message || String(err)}`);
  }

  let verified = false;
  try {
    verified = fs.lstatSync(installDir).isSymbolicLink();
  } catch {}
  if (!verified) {
    throw new Error(`符号链接创建后校验失败，请检查目标目录权限或文件系统类型：${installDir}`);
  }

  return {
    targetId: params.targetId,
    label,
    skillsDir,
    installDir,
    linkTarget: lib.paths.skillDir,
    backupDir,
    version: PRISM_SKILL_VERSION,
  };
}

function removeDirIfEmpty(dirPath: string): void {
  try {
    if (fs.existsSync(dirPath) && fs.readdirSync(dirPath).length === 0) {
      fs.rmdirSync(dirPath);
    }
  } catch {}
}

export function unlinkAgentSkill(params: {
  targetId: AgentTargetId | 'custom';
  customDir?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): {
  targetId: AgentTargetId | 'custom';
  label: string;
  installDir: string;
  removed: boolean;
} {
  const homeDir = path.resolve(params.homeDir || os.homedir());
  const env = params.env || process.env;
  const platform = params.platform || process.platform;
  const { installDir, label } = resolveSkillTargetPath(
    params.targetId,
    params.customDir,
    homeDir,
    env,
    platform,
  );

  let existing: fs.Stats | null = null;
  try {
    existing = fs.lstatSync(installDir);
  } catch {
    return { targetId: params.targetId, label, installDir, removed: false };
  }

  if (existing.isSymbolicLink()) {
    removeLinkOnly(installDir);
    return { targetId: params.targetId, label, installDir, removed: true };
  }

  // 兼容移除旧版复制安装的受控文件，绝不删除用户自有文件
  const skillFilePath = path.join(installDir, 'SKILL.md');
  const scriptsDir = path.join(installDir, 'scripts');
  const scriptFilePath = path.join(scriptsDir, 'prismgate.mjs');
  let removed = false;
  for (const file of [skillFilePath, scriptFilePath]) {
    if (fs.existsSync(file)) {
      fs.unlinkSync(file);
      removed = true;
    }
  }
  removeDirIfEmpty(scriptsDir);
  removeDirIfEmpty(installDir);
  return { targetId: params.targetId, label, installDir, removed };
}

function escapeTomlString(value: string): string {
  return JSON.stringify(value);
}

function renderCodexTomlBlock(server: ReturnType<typeof buildMcpServerDefinition>): string {
  return [
    TOML_BEGIN_MARKER,
    '[mcp_servers.prismgate]',
    `command = ${escapeTomlString(server.command)}`,
    `args = [${server.args.map(escapeTomlString).join(', ')}]`,
    '',
    '[mcp_servers.prismgate.env]',
    `PRISMGATE_API_BASE = ${escapeTomlString(server.env.PRISMGATE_API_BASE)}`,
    `PRISMGATE_API_KEY_FILE = ${escapeTomlString(server.env.PRISMGATE_API_KEY_FILE)}`,
    TOML_END_MARKER,
  ].join('\n');
}

function buildExpectedJsonEntry(
  format: 'mcpServers' | 'opencode' | 'zcode',
  server: ReturnType<typeof buildMcpServerDefinition>,
): Record<string, any> {
  if (format === 'opencode') {
    return {
      type: 'local',
      command: [server.command, ...server.args],
      environment: {
        PRISMGATE_API_BASE: server.env.PRISMGATE_API_BASE,
        PRISMGATE_API_KEY_FILE: server.env.PRISMGATE_API_KEY_FILE,
      },
      enabled: true,
    };
  }
  return server;
}

function readJsonFileSafe(filePath: string): { exists: boolean; data: Record<string, any> | null; invalid: boolean } {
  if (!fs.existsSync(filePath)) return { exists: false, data: null, invalid: false };
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    if (!raw) return { exists: true, data: {}, invalid: false };
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, data: null, invalid: true };
    }
    return { exists: true, data: parsed, invalid: false };
  } catch {
    return { exists: true, data: null, invalid: true };
  }
}

function writeFileAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.prismgate-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function inspectMcpConfigStatus(
  def: AgentTargetDef,
  homeDir: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  server: ReturnType<typeof buildMcpServerDefinition>,
): AgentIntegrationStatus['mcp'] {
  if (!def.mcpConfig) {
    return {
      supported: false,
      status: 'unsupported',
      configPath: null,
      format: null,
      note: '请参考下方手动配置片段接入',
    };
  }
  const configPath = path.resolve(def.mcpConfig.configPath(homeDir, env, platform));
  const { format, note } = def.mcpConfig;

  if (format === 'codex-toml') {
    if (!fs.existsSync(configPath)) {
      return { supported: true, status: 'unconfigured', configPath, format, note };
    }
    const raw = fs.readFileSync(configPath, 'utf8');
    const blockRegex = new RegExp(
      `${TOML_BEGIN_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${TOML_END_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
    );
    const match = raw.match(blockRegex);
    if (match) {
      const expected = renderCodexTomlBlock(server);
      return {
        supported: true,
        status: match[0].trim() === expected.trim() ? 'synced' : 'outdated',
        configPath,
        format,
        note,
      };
    }
    if (/^\s*\[mcp_servers\.prismgate\]/m.test(raw)) {
      return { supported: true, status: 'conflict', configPath, format, note };
    }
    return { supported: true, status: 'unconfigured', configPath, format, note };
  }

  const parsed = readJsonFileSafe(configPath);
  if (!parsed.exists) {
    return { supported: true, status: 'unconfigured', configPath, format, note };
  }
  if (parsed.invalid || !parsed.data) {
    return { supported: true, status: 'conflict', configPath, format, note };
  }

  let current: any;
  if (format === 'zcode') {
    const mcpObj = parsed.data.mcp;
    const serversObj = mcpObj && typeof mcpObj === 'object' ? mcpObj.servers : undefined;
    current = serversObj && typeof serversObj === 'object' ? serversObj.prismgate : undefined;
  } else {
    const rootKey = format === 'opencode' ? 'mcp' : 'mcpServers';
    const bucket = parsed.data[rootKey];
    current = bucket && typeof bucket === 'object' ? bucket.prismgate : undefined;
  }
  if (!current) {
    return { supported: true, status: 'unconfigured', configPath, format, note };
  }

  const expected = buildExpectedJsonEntry(format, server);
  const synced = sha256(JSON.stringify(current)) === sha256(JSON.stringify(expected));
  return {
    supported: true,
    status: synced ? 'synced' : 'outdated',
    configPath,
    format,
    note,
  };
}

export function syncAgentMcp(
  params: LibraryOptions & {
    targetId: AgentTargetId;
  },
): {
  targetId: AgentTargetId;
  label: string;
  configPath: string;
  format: McpConfigFormat;
} {
  const homeDir = path.resolve(params.homeDir || os.homedir());
  const env = params.env || process.env;
  const platform = params.platform || process.platform;
  const def = getAgentDef(params.targetId);
  if (!def.mcpConfig) {
    throw new Error(`${def.label} 暂不支持自动写入 MCP 配置，请使用手动配置片段`);
  }

  ensureAgentLibrary(params);
  const server = buildMcpServerDefinition(params);
  const configPath = path.resolve(def.mcpConfig.configPath(homeDir, env, platform));
  const { format } = def.mcpConfig;

  if (format === 'codex-toml') {
    const existing = fs.existsSync(configPath) ? fs.readFileSync(configPath, 'utf8') : '';
    const blockRegex = new RegExp(
      `${TOML_BEGIN_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${TOML_END_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
    );
    const block = renderCodexTomlBlock(server);
    let next: string;
    if (blockRegex.test(existing)) {
      next = existing.replace(blockRegex, block);
    } else if (/^\s*\[mcp_servers\.prismgate\]/m.test(existing)) {
      throw new Error('config.toml 已存在手动编写的 [mcp_servers.prismgate]，已停止写入以避免覆盖');
    } else {
      const trimmed = existing.trimEnd();
      next = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
    }
    writeFileAtomic(configPath, next);
    return { targetId: def.id, label: def.label, configPath, format };
  }

  const parsed = readJsonFileSafe(configPath);
  if (parsed.invalid) {
    throw new Error(`配置文件 JSON 格式无效，已停止写入: ${configPath}`);
  }
  const doc: Record<string, any> = parsed.data ? { ...parsed.data } : {};
  if (format === 'zcode') {
    const prevMcp = doc.mcp && typeof doc.mcp === 'object' && !Array.isArray(doc.mcp) ? { ...doc.mcp } : {};
    const prevServers =
      prevMcp.servers && typeof prevMcp.servers === 'object' && !Array.isArray(prevMcp.servers)
        ? { ...prevMcp.servers }
        : {};
    prevServers.prismgate = buildExpectedJsonEntry(format, server);
    prevMcp.servers = prevServers;
    doc.mcp = prevMcp;
  } else {
    const rootKey = format === 'opencode' ? 'mcp' : 'mcpServers';
    const prevBucket =
      doc[rootKey] && typeof doc[rootKey] === 'object' && !Array.isArray(doc[rootKey]) ? { ...doc[rootKey] } : {};
    prevBucket.prismgate = buildExpectedJsonEntry(format, server);
    doc[rootKey] = prevBucket;
  }

  writeFileAtomic(configPath, JSON.stringify(doc, null, 2) + '\n');
  return { targetId: def.id, label: def.label, configPath, format };
}

export function removeAgentMcp(params: {
  targetId: AgentTargetId;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}): {
  targetId: AgentTargetId;
  label: string;
  configPath: string;
  removed: boolean;
} {
  const homeDir = path.resolve(params.homeDir || os.homedir());
  const env = params.env || process.env;
  const platform = params.platform || process.platform;
  const def = getAgentDef(params.targetId);
  if (!def.mcpConfig) {
    throw new Error(`${def.label} 未启用自动 MCP 配置`);
  }

  const configPath = path.resolve(def.mcpConfig.configPath(homeDir, env, platform));
  if (!fs.existsSync(configPath)) {
    return { targetId: def.id, label: def.label, configPath, removed: false };
  }

  const { format } = def.mcpConfig;
  if (format === 'codex-toml') {
    const existing = fs.readFileSync(configPath, 'utf8');
    const blockRegex = new RegExp(
      `\\n*${TOML_BEGIN_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${TOML_END_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n*`,
    );
    if (!blockRegex.test(existing)) {
      return { targetId: def.id, label: def.label, configPath, removed: false };
    }
    const next = existing.replace(blockRegex, '\n').trim();
    writeFileAtomic(configPath, next ? `${next}\n` : '');
    return { targetId: def.id, label: def.label, configPath, removed: true };
  }

  const parsed = readJsonFileSafe(configPath);
  if (parsed.invalid || !parsed.data) {
    throw new Error(`配置文件 JSON 格式无效，无法自动移除: ${configPath}`);
  }
  if (format === 'zcode') {
    const mcpObj = parsed.data.mcp;
    const serversObj = mcpObj && typeof mcpObj === 'object' ? mcpObj.servers : undefined;
    if (!serversObj || typeof serversObj !== 'object' || !Object.hasOwn(serversObj, 'prismgate')) {
      return { targetId: def.id, label: def.label, configPath, removed: false };
    }
    const nextServers = { ...serversObj };
    delete nextServers.prismgate;
    const nextDoc = { ...parsed.data, mcp: { ...mcpObj, servers: nextServers } };
    writeFileAtomic(configPath, JSON.stringify(nextDoc, null, 2) + '\n');
    return { targetId: def.id, label: def.label, configPath, removed: true };
  }
  const rootKey = format === 'opencode' ? 'mcp' : 'mcpServers';
  const bucket = parsed.data[rootKey];
  if (!bucket || typeof bucket !== 'object' || !Object.hasOwn(bucket, 'prismgate')) {
    return { targetId: def.id, label: def.label, configPath, removed: false };
  }
  const nextBucket = { ...bucket };
  delete nextBucket.prismgate;
  const nextDoc = { ...parsed.data, [rootKey]: nextBucket };
  writeFileAtomic(configPath, JSON.stringify(nextDoc, null, 2) + '\n');
  return { targetId: def.id, label: def.label, configPath, removed: true };
}

export function linkAllDetectedSkills(
  options: LibraryOptions = {},
): {
  linked: Array<{ targetId: string; label: string; installDir: string }>;
  skipped: string[];
} {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  ensureAgentLibrary(options);

  const linked: Array<{ targetId: string; label: string; installDir: string }> = [];
  const skipped: string[] = [];
  for (const def of AGENT_TARGETS) {
    const detected = def.detectPaths(homeDir, env, platform).some((p) => fs.existsSync(p));
    if (!detected || !def.skillDir) {
      skipped.push(def.id);
      continue;
    }
    const res = linkAgentSkill({ ...options, targetId: def.id, homeDir, env, platform });
    linked.push({ targetId: def.id, label: def.label, installDir: res.installDir });
  }
  for (const custom of options.customTargets || []) {
    try {
      const res = linkAgentSkill({ ...options, targetId: 'custom', customDir: custom.skillsDir, homeDir, env, platform });
      linked.push({ targetId: custom.id, label: custom.label, installDir: res.installDir });
    } catch {
      skipped.push(custom.id);
    }
  }
  return { linked, skipped };
}

export function syncAllDetectedMcp(
  options: LibraryOptions = {},
): {
  synced: Array<{ targetId: AgentTargetId; label: string; configPath: string }>;
  skipped: AgentTargetId[];
  conflicts: Array<{ targetId: AgentTargetId; label: string; reason: string }>;
} {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  ensureAgentLibrary(options);
  const server = buildMcpServerDefinition(options);

  const synced: Array<{ targetId: AgentTargetId; label: string; configPath: string }> = [];
  const skipped: AgentTargetId[] = [];
  const conflicts: Array<{ targetId: AgentTargetId; label: string; reason: string }> = [];

  for (const def of AGENT_TARGETS) {
    const detected = def.detectPaths(homeDir, env, platform).some((p) => fs.existsSync(p));
    if (!detected || !def.mcpConfig) {
      skipped.push(def.id);
      continue;
    }
    const current = inspectMcpConfigStatus(def, homeDir, env, platform, server);
    if (current.status === 'synced') {
      skipped.push(def.id);
      continue;
    }
    if (current.status === 'conflict') {
      conflicts.push({
        targetId: def.id,
        label: def.label,
        reason: '配置文件存在手动 prismgate 节点或 JSON 格式异常，已跳过以避免覆盖',
      });
      continue;
    }
    const res = syncAgentMcp({ ...options, targetId: def.id, homeDir, env, platform });
    synced.push({ targetId: def.id, label: def.label, configPath: res.configPath });
  }

  return { synced, skipped, conflicts };
}

export function inspectAgentIntegrations(options: LibraryOptions = {}): AgentIntegrationStatus[] {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const libPaths = resolveLibraryPaths(options.libraryRoot || resolveDefaultLibraryRoot());
  const server = buildMcpServerDefinition(options);

  const builtin: AgentIntegrationStatus[] = AGENT_TARGETS.map((def) => {
    const detected = def.detectPaths(homeDir, env, platform).some((p) => fs.existsSync(p));
    let skillInfo: AgentIntegrationStatus['skill'];
    if (!def.skillDir) {
      skillInfo = {
        supported: false,
        status: 'unsupported',
        skillsDir: null,
        installDir: null,
        linkTarget: null,
        installedVersion: null,
      };
    } else {
      const skillsDir = path.resolve(def.skillDir(homeDir, env, platform));
      const installDir = path.join(skillsDir, PRISM_SKILL_NAME);
      const inspected = inspectSingleSkillPath(installDir, libPaths.skillDir);
      skillInfo = {
        supported: true,
        status: inspected.status,
        skillsDir,
        installDir,
        linkTarget: inspected.linkTarget,
        installedVersion: inspected.installedVersion,
      };
    }

    const mcpInfo = inspectMcpConfigStatus(def, homeDir, env, platform, server);
    return {
      id: def.id,
      label: def.label,
      description: def.description,
      detected,
      skill: skillInfo,
      mcp: mcpInfo,
    };
  });

  const customList: AgentIntegrationStatus[] = [];
  const seen = new Set<string>();
  for (const item of options.customTargets || []) {
    if (!item || typeof item.skillsDir !== 'string' || !item.skillsDir.trim()) continue;
    let normalized: CustomSkillTarget;
    try {
      normalized = normalizeCustomSkillTarget(item.skillsDir, item.label);
    } catch {
      continue;
    }
    if (seen.has(normalized.id)) continue;
    seen.add(normalized.id);
    const installDir = path.join(normalized.skillsDir, PRISM_SKILL_NAME);
    const inspected = inspectSingleSkillPath(installDir, libPaths.skillDir);
    customList.push({
      id: normalized.id,
      label: normalized.label,
      description: `自定义目录 · ${normalized.skillsDir}`,
      detected: true,
      isCustom: true,
      skill: {
        supported: true,
        status: inspected.status,
        skillsDir: normalized.skillsDir,
        installDir,
        linkTarget: inspected.linkTarget,
        installedVersion: inspected.installedVersion,
      },
      mcp: {
        supported: false,
        status: 'unsupported',
        configPath: null,
        format: null,
        note: '自定义目录仅管理 Skill 符号链接',
      },
    });
  }

  return [...builtin, ...customList];
}

// 兼容导出：installAgentSkill / uninstallAgentSkill 默认走托管库符号链接方式
export const installAgentSkill = linkAgentSkill;
export const uninstallAgentSkill = unlinkAgentSkill;

export function buildSkillBundleInfo(options: LibraryOptions = {}) {
  const baseUrl = normalizeLocalBaseUrl(options.baseUrl);
  const lib = ensureAgentLibrary({ ...options, baseUrl });
  const agents = inspectAgentIntegrations({ ...options, baseUrl, libraryRoot: lib.paths.libraryRoot });

  // 按「已检测优先」排序，保持内部顺序稳定
  const sortedAgents = [...agents].sort((a, b) => Number(b.detected) - Number(a.detected));

  return {
    skillName: PRISM_SKILL_NAME,
    version: PRISM_SKILL_VERSION,
    baseUrl,
    managedKeyReady: Boolean(typeof options.apiKeyFile === 'string' && options.apiKeyFile.trim()),
    managedKeyFile: typeof options.apiKeyFile === 'string' && options.apiKeyFile.trim() ? options.apiKeyFile.trim() : null,
    library: {
      root: lib.paths.libraryRoot,
      skillDir: lib.paths.skillDir,
      skillFilePath: lib.paths.skillFilePath,
      scriptFilePath: lib.paths.scriptFilePath,
      mcpManifestPath: lib.paths.mcpManifestPath,
    },
    skillMarkdown: lib.skillMarkdown,
    scriptSource: lib.scriptSource,
    mcpManifest: lib.mcpManifest,
    skillFiles: [
      { path: 'SKILL.md', content: lib.skillMarkdown },
      { path: 'scripts/prismgate.mjs', content: lib.scriptSource },
    ],
    agents: sortedAgents,
    quickCommands: {
      checkModels: 'node scripts/prismgate.mjs models',
      generateImage:
        'node scripts/prismgate.mjs image --prompt "极简玻璃棱镜折射彩虹光束" --aspect-ratio 16:9 --save ./prism.png',
      routePreview: 'node scripts/prismgate.mjs route --model auto/image-best --strategy balanced',
    },
  };
}
