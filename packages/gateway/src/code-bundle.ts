// @ts-expect-error ESM single-source validation module without a sibling .d.mts declaration
import * as sdkValidation from '../../plugin-sdk/validation.mjs';

export type PluginPermissions = {
  network?: string[];
  cli?: string[];
  browser?: boolean;
  filesystem?: 'none' | 'plugin-data' | 'host';
};

export type PluginPrerequisite = {
  kind: 'cli' | 'env';
  name: string;
  label?: string;
  hint?: string;
  command?: string;
  optional?: boolean;
};

export const capabilities: string[] = sdkValidation.capabilities;

export function isCodeManifest(m: any): boolean {
  return sdkValidation.isCodeManifest(m);
}

export function safeFile(name: unknown): name is string {
  return sdkValidation.safeFile(name);
}

export function safeSvgDataUrl(raw: unknown): string | undefined {
  return sdkValidation.safeSvgDataUrl(raw);
}

export function safeIconDataUrl(raw: unknown): string | undefined {
  return sdkValidation.safeIconDataUrl(raw);
}

export function validatePermissions(raw: unknown): PluginPermissions | undefined {
  return sdkValidation.validatePermissions(raw);
}

export function validatePrerequisites(raw: unknown): PluginPrerequisite[] | undefined {
  return sdkValidation.validatePrerequisites(raw);
}

export function codeFiles(pkg: any, m: any): string[] {
  return sdkValidation.codeFiles(pkg, m);
}

export function bundleDigest(names: string[], files: Record<string, string>): string {
  return sdkValidation.bundleDigest(names, files);
}

// 声明式包仅携带安全的文本和静态资源，不读取脚本或递归遍历目录。
export function staticFiles(pkg: any): string[] {
  const files = pkg.files ?? [];
  if (!Array.isArray(files) || files.length > 40) throw Error('声明式插件文件列表无效');
  const names = new Set(['package.json', 'prism-plugin.json']);
  for (const file of files) {
    const name = typeof file === 'string' ? file.replace(/^\.\//, '') : file;
    if (!safeFile(name)) throw Error('声明式插件文件路径无效');
    if (/\.(json|md|svg)$/i.test(name)) names.add(name);
  }
  return [...names];
}

export async function readBundle(pkg: any, m: any, input: any, load: (name: string) => Promise<string | undefined>) {
  const fileList = codeFiles(pkg, m);
  const bundleFiles: Record<string, string> = {};
  await Promise.all(fileList.map(async name => {
    const data = name === 'package.json' ? input.package : name === 'prism-plugin.json' ? input.manifest :
      name === 'README.md' && input.readme !== undefined ? input.readme :
      name === 'icon.svg' && input.icon !== undefined ? input.icon : await load(name);
    if (typeof data !== 'string') throw Error('缺少代码插件文件 ' + name);
    bundleFiles[name] = data;
  }));
  const icon = safeSvgDataUrl(bundleFiles['icon.svg'] ?? input.icon);
  return {
    bundleFiles,
    bundleSha256: bundleDigest(fileList, bundleFiles),
    readme: bundleFiles['README.md'],
    ...(icon ? { icon } : {}),
  };
}
