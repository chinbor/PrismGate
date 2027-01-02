import { failoverError } from './index.mjs';
import { provider } from './provider.mjs';
import { webProvider as rawWebProvider, buildCookieHeader, cookieMap } from './web-provider.mjs';
import { buildSapisidAuth, currentGoogleIdentity } from './google-web.mjs';

export { contextCapabilities } from './context.mjs';

// 兼容已发布旧插件的 googleIdentity 布尔声明；新插件应显式导入 @prismgate/plugin-sdk/google-web 并传入 pageIdentity。
function compatWebProvider(spec) {
  if (spec && typeof spec === 'object' && !spec.pageIdentity && spec.googleIdentity) {
    return rawWebProvider({ ...spec, pageIdentity: currentGoogleIdentity });
  }
  return rawWebProvider(spec);
}

export function instantiate(entry) {
  return typeof entry === 'function'
    ? entry({ provider, webProvider: compatWebProvider, buildCookieHeader, cookieMap, buildSapisidAuth, failoverError })
    : entry;
}
