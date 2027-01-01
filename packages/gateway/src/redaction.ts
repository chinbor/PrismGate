// 只处理诊断与错误路径，正常的模型输出和执行凭据不经过结构化清洗。
const sensitiveField = /^(?:x?api(?:key)?|accesskey|(?:oauth|access|refresh|id|auth|session|bridge|quote|bearer)?token|(?:set)?cookies?|(?:proxy)?authorization|password|(?:client)?secret|signature|credentials?)$/i;
const quoted = String.raw`(?:\\?["'])`;
const fieldValue = new RegExp(
  String.raw`(\b(?:x[-_]?)?api[-_]?key|\baccess[-_]?key|\b(?:(?:oauth|access|refresh|id|auth|session|bridge|quote|bearer)[-_]?)?token|\b(?:proxy[-_]?)?authorization|\b(?:password|(?:client[-_]?)?secret|signature|credentials?)|[?&](?:key|sig))(` +
    quoted + String.raw`?\s*[:=]\s*)(` + quoted + String.raw`(?:\\.|[^"'\\])*` + quoted +
    String.raw`|'(?:\\.|[^'\\])*'|[^\s&,;}\]]+)`,
  'gi',
);
const cookieValue = new RegExp(
  String.raw`(\b(?:set[-_]?)?cookies?)(` + quoted + String.raw`?\s*[:=]\s*)(` + quoted +
    String.raw`(?:\\.|[^"'\\])*` + quoted + String.raw`|'(?:\\.|[^'\\])*'|[^\r\n]+)`,
  'gi',
);

export function redactText(raw: string): string {
  return String(raw ?? '')
    .replace(/(:\/\/)[^/\s@]+@/g, '$1***@')
    .replace(/(\b(?:authorization|(?:set-)?cookie)\s*:\s*)[^\r\n]*/gi, '$1***')
    .replace(/\bBearer\s+[^\s,;"'}]+/gi, 'Bearer ***')
    .replace(cookieValue, '$1$2***')
    .replace(fieldValue, '$1$2***')
    .replace(/\b(?:pgk-[\w-]+|pgp1\.[\w.-]+|sk-[\w-]{4,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/gi, '***')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '***@***');
}

function redactEmbedded(value: string, depth: number): string {
  const trimmed = value.trim();
  if (trimmed.length > 1 && /^[{\["]/.test(trimmed)) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return JSON.stringify(redactEmbedded(parsed, depth + 1));
      if (parsed && typeof parsed === 'object') return JSON.stringify(redactDiagnostics(parsed, depth + 1));
    } catch { /* 非完整 JSON 继续按文本清洗。 */ }
  }
  return redactText(value);
}

export function redactDiagnostics(value: unknown, depth = 0): any {
  if (depth > 20) return null;
  if (typeof value === 'string') return redactEmbedded(value, depth);
  if (Array.isArray(value)) return value.map(item => redactDiagnostics(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    redactText(key), sensitiveField.test(key.replace(/[^a-z0-9]/gi, '')) ? '***' : redactDiagnostics(item, depth + 1),
  ]));
}
