import { createHash, verify } from 'node:crypto';

/**
 * 官方插件聚合注册表 Ed25519 公钥（PEM 格式，Key ID: prismgate-official-2026）。
 * 可通过环境变量 PRISMGATE_REGISTRY_PUBLIC_KEY 覆盖。
 */
export const OFFICIAL_REGISTRY_PUBLIC_KEY =
  '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEAMiJSbW4xIyN5SabMZ8L+ezDYU2RBI50VQyBMQwpzdcY=\n-----END PUBLIC KEY-----';

export const DEFAULT_REGISTRY_URLS: readonly string[] = [
  'https://prismgate-dev.github.io/plugin-registry/registry.json',
  'https://cdn.jsdelivr.net/gh/prismgate-dev/plugin-registry@gh-pages/registry.json',
];

const MAX_REGISTRY_BYTES = 4 * 1024 * 1024;
const MAX_SIG_BYTES = 32 * 1024;
const REGISTRY_TIMEOUT_MS = 5000;

export type RegistrySignatureEnvelope = {
  algorithm?: string;
  keyId?: string;
  sha256?: string;
  signature: string;
  generatedAt?: string;
};

export type SignedRegistryResult = {
  schemaVersion: number;
  generatedAt: string;
  keyId?: string;
  verified: boolean;
  sourceUrl: string;
  official: any[];
  community: any[];
};

export type FetchSignedRegistryOptions = {
  fetchImpl?: typeof fetch;
  urls?: string[];
  publicKeyPem?: string;
  requireSignature?: boolean;
};

/**
 * 使用 Node 内置 Ed25519（crypto.verify）+ SHA-256 对注册表原始字节执行离线验签。
 */
export function verifyRegistrySignature(
  rawPayload: Buffer | string,
  sigObj: any,
  publicKeyPem: string,
): boolean {
  try {
    if (!publicKeyPem || typeof publicKeyPem !== 'string' || !publicKeyPem.trim()) return false;
    if (!sigObj || typeof sigObj !== 'object' || Array.isArray(sigObj)) return false;
    if (typeof sigObj.signature !== 'string' || !sigObj.signature.trim()) return false;
    if (sigObj.algorithm !== undefined && sigObj.algorithm !== 'ed25519' && sigObj.algorithm !== 'Ed25519') {
      return false;
    }

    const payloadBuf = Buffer.isBuffer(rawPayload) ? rawPayload : Buffer.from(rawPayload, 'utf8');

    if (sigObj.sha256 !== undefined) {
      if (typeof sigObj.sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sigObj.sha256.trim())) {
        return false;
      }
      const actualSha256 = createHash('sha256').update(payloadBuf).digest('hex');
      if (actualSha256 !== sigObj.sha256.trim().toLowerCase()) {
        return false;
      }
    }

    const sigBuf = Buffer.from(sigObj.signature.trim(), 'base64');
    if (sigBuf.byteLength === 0) return false;

    return verify(null, payloadBuf, publicKeyPem.trim(), sigBuf);
  } catch {
    return false;
  }
}

function resolveSigUrl(registryUrl: string): string {
  try {
    const u = new URL(registryUrl);
    if (u.pathname.endsWith('.json')) {
      u.pathname = u.pathname.slice(0, -5) + '.sig';
    } else {
      u.pathname = u.pathname + '.sig';
    }
    return u.toString();
  } catch {
    return registryUrl.endsWith('.json') ? registryUrl.slice(0, -5) + '.sig' : registryUrl + '.sig';
  }
}

function resolveCandidateUrls(customUrls?: string[]): string[] {
  if (Array.isArray(customUrls) && customUrls.length > 0) {
    return customUrls.filter((u) => typeof u === 'string' && u.trim().length > 0).map((u) => u.trim());
  }
  const envUrl = process.env.PRISMGATE_REGISTRY_URL?.trim();
  if (envUrl) {
    return envUrl
      .split(',')
      .map((s) => s.trim())
      .filter((s) => {
        try {
          const parsed = new URL(s);
          return (
            (parsed.protocol === 'https:' ||
              (parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname))) &&
            !parsed.username &&
            !parsed.password
          );
        } catch {
          return false;
        }
      });
  }
  return [...DEFAULT_REGISTRY_URLS];
}

async function fetchBufferWithLimit(
  url: string,
  maxBytes: number,
  fetchImpl: typeof fetch,
): Promise<Buffer | null> {
  const res = await fetchImpl(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
    cache: 'no-store',
    headers: {
      'cache-control': 'no-cache',
      pragma: 'no-cache',
      accept: 'application/json',
    },
  });
  if (!res.ok) return null;
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength === 0 || buf.byteLength > maxBytes) return null;
  return buf;
}

/**
 * 从主备 CDN 拉取聚合插件注册表，并按需执行 Ed25519 + SHA-256 离线验签。
 * 单个镜像失败或验签不通过时自动切换下一个镜像；全部失败时静默返回 null，绝不抛出未捕获异常。
 */
export async function fetchSignedRegistry(
  options: FetchSignedRegistryOptions = {},
): Promise<SignedRegistryResult | null> {
  try {
    if (!options.urls?.length && process.env.PRISMGATE_REGISTRY_DISABLED === '1') {
      return null;
    }
    const fetchImpl = options.fetchImpl ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') return null;

    const urls = resolveCandidateUrls(options.urls);
    if (urls.length === 0) return null;

    const publicKeyPem = (
      options.publicKeyPem ??
      process.env.PRISMGATE_REGISTRY_PUBLIC_KEY ??
      OFFICIAL_REGISTRY_PUBLIC_KEY
    ).trim();
    const requireSignature = options.requireSignature ?? Boolean(publicKeyPem);

    for (const url of urls) {
      try {
        const rawBuf = await fetchBufferWithLimit(url, MAX_REGISTRY_BYTES, fetchImpl);
        if (!rawBuf) continue;

        let parsed: any;
        try {
          parsed = JSON.parse(rawBuf.toString('utf8'));
        } catch {
          continue;
        }
        if (
          !parsed ||
          typeof parsed !== 'object' ||
          !Array.isArray(parsed.official) ||
          !Array.isArray(parsed.community)
        ) {
          continue;
        }

        let verified = false;
        let keyId: string | undefined = typeof parsed.keyId === 'string' ? parsed.keyId : undefined;

        if (requireSignature || publicKeyPem) {
          if (!publicKeyPem) {
            continue;
          }
          const sigUrl = resolveSigUrl(url);
          const sigBuf = await fetchBufferWithLimit(sigUrl, MAX_SIG_BYTES, fetchImpl);
          if (!sigBuf) continue;

          let sigObj: any;
          try {
            sigObj = JSON.parse(sigBuf.toString('utf8'));
          } catch {
            continue;
          }
          if (!verifyRegistrySignature(rawBuf, sigObj, publicKeyPem)) {
            continue;
          }
          verified = true;
          if (typeof sigObj.keyId === 'string' && sigObj.keyId.trim()) {
            keyId = sigObj.keyId.trim();
          }
        }

        return {
          schemaVersion: typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 2,
          generatedAt: typeof parsed.generatedAt === 'string' ? parsed.generatedAt : '',
          ...(keyId ? { keyId } : {}),
          verified,
          sourceUrl: url,
          official: parsed.official,
          community: parsed.community,
        };
      } catch {
        // 单个镜像失败时静默切换下一个镜像
      }
    }
    return null;
  } catch {
    return null;
  }
}
