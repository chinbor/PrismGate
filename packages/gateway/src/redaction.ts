// 只处理诊断与错误路径，正常的模型输出和执行凭据不经过结构化清洗。
const sensitiveField = /^(?:x?api(?:key)?|accesskey|(?:oauth|access|refresh|id|auth|session|bridge|quote|bearer)?token|(?:set)?cookies?|(?:proxy)?authorization|password|(?:client)?secret|signature|credentials?)$/i;
const quotedValue = String.raw`(?:\\"(?:\\.|[^"\\])*\\"|\\'(?:\\.|[^'\\])*\\'|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')`;
const fieldValue = new RegExp(
  String.raw`(\b(?:x[-_]?)?api[-_]?key|\baccess[-_]?key|\b(?:(?:oauth|access|refresh|id|auth|session|bridge|quote|bearer)[-_]?)?token|\b(?:proxy[-_]?)?authorization|\b(?:password|(?:client[-_]?)?secret|signature|credentials?)|[?&](?:key|sig))((?:\\?["'])?\s*[:=]\s*)(` +
    quotedValue + String.raw`|[^\s&,;}\]]+)`,
  'gi',
);
const cookieValue = new RegExp(
  String.raw`(\b(?:set[-_]?)?cookies?)((?:\\?["'])?\s*[:=]\s*)(` + quotedValue + String.raw`|[^\r\n]+)`,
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

function extractJson(text: string, start: number) {
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === open) depth++;
    else if (ch === close && --depth === 0) return text.slice(start, i + 1);
  }
  return null;
}

function unescapeJsonish(value: string) {
  return value.replace(/\\(["\\/bfnrt])/g, (_, ch: string) => (
    { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' }[ch] ?? ch
  ));
}

function extractJsonString(text: string, start: number) {
  if (text[start] !== '"') return null;
  let esc = false;
  for (let i = start + 1; i < text.length; i++) {
    const ch = text[i];
    if (esc) { esc = false; continue; }
    if (ch === '\\') { esc = true; continue; }
    if (ch === '"') return text.slice(start, i + 1);
  }
  return null;
}

function redactEmbedded(value: string, depth: number): string {
  if (depth > 12) return redactText(value);
  const trimmed = value.trim();
  if (trimmed.length > 1) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return JSON.stringify(redactEmbedded(parsed, depth + 1));
      if (parsed && typeof parsed === 'object') return JSON.stringify(redactDiagnostics(parsed, depth + 1));
    } catch { /* 非完整 JSON 继续扫描内嵌片段。 */ }
  }
  let out = '';
  for (let i = 0; i < value.length; ) {
    if (value[i] === '{' || value[i] === '[') {
      const chunk = extractJson(value, i);
      if (chunk) {
        try {
          const parsed = JSON.parse(chunk);
          if (parsed && typeof parsed === 'object') {
            out += JSON.stringify(redactDiagnostics(parsed, depth + 1));
            i += chunk.length;
            continue;
          }
        } catch { /* 片段不是完整 JSON，继续向内扫描。 */ }
      }
    }
    if (value[i] === '"') {
      const chunk = extractJsonString(value, i);
      if (chunk) {
        try {
          const parsed = JSON.parse(chunk);
          if (typeof parsed === 'string' && (/^[{\["]/.test(parsed.trim())
              || /password|token|cookie|api[-_]?key|secret|authorization|credential/i.test(parsed))) {
            out += JSON.stringify(redactEmbedded(parsed, depth + 1));
            i += chunk.length;
            continue;
          }
        } catch { /* 片段不是完整 JSON 字符串。 */ }
      }
    }
    out += value[i++];
  }
  // 先按原文清洗，避免先反转义把带转义引号的值截断。
  let redacted = redactText(out);
  if (/\\["\\]/.test(redacted)) {
    const next = unescapeJsonish(redacted);
    if (next !== redacted) redacted = redactEmbedded(next, depth + 1);
  } else if (redacted !== value && /[{}\[\]\\]/.test(redacted)) {
    const again = redactEmbedded(redacted, depth + 1);
    if (again !== redacted) redacted = again;
  }
  return redacted;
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
