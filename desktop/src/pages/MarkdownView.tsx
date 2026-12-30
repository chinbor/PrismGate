import React from 'react';
import { Button } from '../components.js';

type MarkdownViewProps = {
  content: string;
  onOpenUrl?: (url: string) => void;
  onCopy?: (text: string, label?: string) => void;
};

function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function renderInline(text: string, onOpenUrl?: (url: string) => void, keyPrefix = 'i'): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  const tokenRe = /`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|~~([^~]+)~~/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > last) {
      nodes.push(text.slice(last, match.index));
    }
    const k = `${keyPrefix}-${idx++}`;
    if (match[1] !== undefined) {
      nodes.push(
        <code
          key={k}
          className="rounded px-1.5 py-0.5 text-[11.5px] font-mono bg-raised border border-edge text-cyan"
        >
          {match[1]}
        </code>,
      );
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const label = match[2];
      const href = match[3];
      if (isSafeHttpUrl(href) && onOpenUrl) {
        nodes.push(
          <button
            key={k}
            type="button"
            className="inline text-accent-bright underline underline-offset-2 hover:text-ink transition-colors"
            onClick={() => onOpenUrl(href)}
          >
            {label}
          </button>,
        );
      } else {
        nodes.push(
          <span key={k} className="text-accent-bright">
            {label}
          </span>,
        );
      }
    } else if (match[4] !== undefined || match[5] !== undefined) {
      nodes.push(
        <strong key={k} className="font-semibold text-ink">
          {renderInline(match[4] ?? match[5], onOpenUrl, k)}
        </strong>,
      );
    } else if (match[6] !== undefined) {
      nodes.push(
        <em key={k} className="italic text-ink/90">
          {renderInline(match[6], onOpenUrl, k)}
        </em>,
      );
    } else if (match[7] !== undefined) {
      nodes.push(
        <del key={k} className="line-through text-muted">
          {renderInline(match[7], onOpenUrl, k)}
        </del>,
      );
    }
    last = match.index + match[0].length;
  }

  if (last < text.length) {
    nodes.push(text.slice(last));
  }
  return nodes;
}

function splitTableRow(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  return /^\|?(\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed);
}

export function MarkdownView({ content, onOpenUrl, onCopy }: MarkdownViewProps) {
  const lines = String(content || '').replaceAll('\r\n', '\n').split('\n');
  const blocks: React.ReactNode[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i++;
      continue;
    }

    // Fenced code block
    const fenceMatch = trimmed.match(/^```([a-zA-Z0-9_-]*)/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      const codeText = codeLines.join('\n');
      blocks.push(
        <div key={`code-${i}`} className="my-3 rounded-panel border border-edge bg-base/80 overflow-hidden">
          <div className="flex items-center justify-between px-3 py-1.5 border-b border-edge bg-raised/60">
            <span className="text-[11px] font-mono text-muted">{lang || 'code'}</span>
            {onCopy && (
              <Button size="sm" variant="ghost" onClick={() => onCopy(codeText, '代码已复制')}>
                复制
              </Button>
            )}
          </div>
          <pre className="p-3 overflow-x-auto text-xs leading-relaxed font-mono text-ink/95 m-0">
            <code>{codeText}</code>
          </pre>
        </div>,
      );
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${i}`} className="my-4 border-edge" />);
      i++;
      continue;
    }

    // Heading
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      const cls =
        level === 1
          ? 'text-[17px] font-semibold text-ink mt-1 mb-2.5 tracking-tight'
          : level === 2
            ? 'text-[14px] font-semibold text-ink mt-5 mb-2 pb-1.5 border-b border-edge'
            : 'text-[13px] font-semibold text-ink mt-3.5 mb-1.5';
      blocks.push(
        <div key={`h-${i}`} className={cls}>
          {renderInline(text, onOpenUrl, `h-${i}`)}
        </div>,
      );
      i++;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      blocks.push(
        <blockquote
          key={`bq-${i}`}
          className="my-3 pl-3 py-1.5 border-l-2 border-accent/60 bg-raised/40 rounded-r-control text-xs text-soft leading-relaxed"
        >
          {quoteLines.map((ql, qi) => (
            <p key={qi} className="my-0.5">
              {renderInline(ql, onOpenUrl, `bq-${i}-${qi}`)}
            </p>
          ))}
        </blockquote>,
      );
      continue;
    }

    // Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      const headers = splitTableRow(lines[i]);
      i += 2;
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && !lines[i].trim().startsWith('#')) {
        bodyRows.push(splitTableRow(lines[i]));
        i++;
      }
      blocks.push(
        <div key={`tbl-${i}`} className="my-3 overflow-x-auto rounded-control border border-edge">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-raised/80 border-b border-edge">
                {headers.map((h, hi) => (
                  <th key={hi} className="px-3 py-2 text-left font-medium text-ink whitespace-nowrap">
                    {renderInline(h, onOpenUrl, `th-${i}-${hi}`)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, ri) => (
                <tr key={ri} className="border-b border-edge/60 last:border-b-0">
                  {headers.map((_, ci) => (
                    <td key={ci} className="px-3 py-2 text-soft align-top leading-relaxed">
                      {renderInline(row[ci] || '', onOpenUrl, `td-${i}-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    // Unordered list
    if (/^[-*+]\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^[-*+]\s+/, ''));
        i++;
      }
      blocks.push(
        <ul key={`ul-${i}`} className="my-2.5 pl-5 list-disc space-y-1.5 text-xs text-soft leading-relaxed">
          {items.map((item, li) => (
            <li key={li}>{renderInline(item, onOpenUrl, `ul-${i}-${li}`)}</li>
          ))}
        </ul>,
      );
      continue;
    }

    // Ordered list
    if (/^\d+\.\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
        i++;
      }
      blocks.push(
        <ol key={`ol-${i}`} className="my-2.5 pl-5 list-decimal space-y-1.5 text-xs text-soft leading-relaxed">
          {items.map((item, li) => (
            <li key={li}>{renderInline(item, onOpenUrl, `ol-${i}-${li}`)}</li>
          ))}
        </ol>,
      );
      continue;
    }

    // Paragraph
    const paraLines: string[] = [trimmed];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^(#{1,4}\s+|```|>|[-*+]\s+|\d+\.\s+|(-{3,}|\*{3,}|_{3,})$)/.test(lines[i].trim()) &&
      !(lines[i].trim().includes('|') && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    blocks.push(
      <p key={`p-${i}`} className="my-2 text-xs text-soft leading-relaxed">
        {renderInline(paraLines.join(' '), onOpenUrl, `p-${i}`)}
      </p>,
    );
  }

  return <div className="min-w-0 break-words">{blocks}</div>;
}
