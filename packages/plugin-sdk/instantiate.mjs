import { provider } from './provider.mjs';
import { webProvider, buildCookieHeader, cookieMap, buildSapisidAuth } from './web-provider.mjs';

export function instantiate(entry) {
  return typeof entry === 'function'
    ? entry({ provider, webProvider, buildCookieHeader, cookieMap, buildSapisidAuth })
    : entry;
}
