// @ts-expect-error ESM single-source validation module without a sibling .d.mts declaration
import * as sdkValidation from '../../packages/plugin-sdk/validation.mjs';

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
