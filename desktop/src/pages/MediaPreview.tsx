import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../components.js';

type Request = { url: string; kind: 'image' | 'audio' | 'video'; taskId?: string };
export type FetchMediaPreview = (args: Request) => Promise<
  { dataUrl: string; mime: string; bytes: number } |
  { streamUrl: string; mime: string; bytes: number; local: true } | { error: string }
>;
type Props = Request & {
  alt?: string;
  onOpenUrl?: (url: string) => void;
  onCopy: (url: string, message: string) => void;
  fetchMediaPreview?: FetchMediaPreview;
};

function remoteHost(url: string) {
  try {
    const target = new URL(url);
    if (target.protocol === 'https:' && !target.username && !target.password) return target.hostname;
  } catch {}
  return '';
}

function sizeLabel(bytes: number) {
  if (bytes >= 1048576) return (bytes / 1048576).toFixed(1) + ' MiB';
  return bytes >= 1024 ? (bytes / 1024).toFixed(1) + ' KiB' : bytes + ' B';
}

const asset = /^http:\/\/127\.0\.0\.1:\d+\/v1\/assets\/[a-f0-9-]{36}$/;
const stream = /^http:\/\/127\.0\.0\.1:\d+\/media\/[a-f0-9]{64}$/;

export function MediaPreview({ url, kind, alt, taskId, onOpenUrl, onCopy, fetchMediaPreview }: Props) {
  const inline = url.startsWith('data:' + kind + '/');
  const local = asset.test(url);
  const host = inline || local ? '' : remoteHost(url);
  const [attempt, retry] = useState(0);
  const [src, setSrc] = useState(inline ? url : '');
  const [info, setInfo] = useState('');
  const [error, setError] = useState('');
  const [isLoading, setIsLoading] = useState(!inline);
  const [zoom, setZoom] = useState(false);
  const lastRetryAt = useRef(0);
  const loader = useRef(fetchMediaPreview);
  loader.current = fetchMediaPreview;
  const enabled = !!fetchMediaPreview;
  useEffect(() => {
    let active = true;
    setSrc(inline ? url : '');
    setZoom(false);
    setError('');
    setInfo('');
    if (inline) {
      setIsLoading(false);
      const offset = url.indexOf(',');
      if (offset > 0 && url.slice(0, offset).endsWith(';base64')) {
        const bytes = Math.floor((url.length - offset - 1) * 3 / 4) - (url.endsWith('==') ? 2 : url.endsWith('=') ? 1 : 0);
        setInfo(url.slice(5, url.indexOf(';')) + ' · ' + sizeLabel(bytes));
      }
      return;
    }
    if ((!host && !local) || !loader.current) {
      setIsLoading(false);
      setError('此媒体无法直接预览');
      return;
    }
    setIsLoading(true);
    loader.current({ url, kind, taskId }).then(result => {
      if (!active) return;
      if ('error' in result) {
        setError(result.error);
        setIsLoading(false);
        return;
      }
      if (!result.mime.startsWith(kind + '/')) {
        setError('媒体格式不匹配');
        setIsLoading(false);
        return;
      }
      if ('streamUrl' in result && result.local && stream.test(result.streamUrl)) setSrc(result.streamUrl);
      else if ('dataUrl' in result && result.dataUrl.startsWith('data:' + kind + '/')) setSrc(result.dataUrl);
      else {
        setError('媒体地址无效');
        setIsLoading(false);
        return;
      }
      setInfo(result.mime + ' · ' + sizeLabel(result.bytes));
      setIsLoading(false);
    }).catch(() => {
      if (active) {
        setError('媒体加载失败，请重试');
        setIsLoading(false);
      }
    });
    return () => { active = false; };
  }, [url, kind, taskId, attempt, enabled, inline, local, host]);

  const streaming = stream.test(src);
  const failed = () => {
    setIsLoading(false);
    setError(streaming ? '播放链接已过期或浏览器不支持该格式，请重试' : '浏览器无法解码此媒体');
  };
  const handleRetry = () => {
    if (isLoading) return;
    const now = Date.now();
    if (now - lastRetryAt.current < 300) return;
    lastRetryAt.current = now;
    setError('');
    setIsLoading(true);
    retry((n) => n + 1);
  };
  const open = host && (error || !streaming) ? url : streaming ? src : '';
  const source = streaming || local ? '本地资产' : host || '内嵌媒体';
  const sourceLabel = info ? `${source} · ${info}` : source;
  const dataExtRaw = src.startsWith('data:') ? src.slice(5, src.indexOf(';')).split('/')[1] || '' : '';
  const dataExt = dataExtRaw.replace(/\+.*$/, '').replace(/[^a-z0-9]/gi, '') || kind;

  return (
    <div className="min-w-0 overflow-hidden rounded-control border border-edge bg-base p-2 my-2">
      {error ? (
        <div
          role="status"
          className="rounded-control border border-critical/25 bg-critical/[0.08] px-3 py-2 text-xs text-critical break-words"
        >
          {error}
        </div>
      ) : !src ? (
        <div
          role="status"
          className={
            'flex items-center justify-center rounded border border-edge bg-raised/70 animate-pulse text-xs text-soft ' +
            (kind === 'audio' ? 'h-12' : 'h-36')
          }
        >
          正在加载媒体…
        </div>
      ) : kind === 'image' ? (
        <button
          type="button"
          className="block w-full overflow-hidden rounded"
          aria-pressed={zoom}
          aria-label={zoom ? '缩小图片' : '放大图片'}
          onClick={() => setZoom(!zoom)}
        >
          <img
            key={attempt}
            src={src}
            alt={alt || '生成图片'}
            onError={failed}
            className={'w-full object-contain rounded ' + (zoom ? 'max-h-[80dvh] cursor-zoom-out' : 'max-h-64 cursor-zoom-in')}
          />
        </button>
      ) : kind === 'audio' ? (
        <audio key={attempt} controls preload="metadata" src={src} onError={failed} className="w-full" />
      ) : (
        <video key={attempt} controls playsInline preload="metadata" src={src} onError={failed} className="w-full max-h-80 rounded bg-black" />
      )}
      {(inline || local || host) && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5 min-w-0">
          <small className="min-w-0 flex-1 truncate text-soft" title={host ? `${sourceLabel} (${url})` : sourceLabel}>
            {sourceLabel}
          </small>
          <div className="flex flex-wrap items-center gap-1 shrink-0">
            {error && (inline || enabled) && (
              <Button size="sm" loading={isLoading} disabled={isLoading} onClick={handleRetry}>
                重试
              </Button>
            )}
            {open && onOpenUrl && (
              <Button size="sm" onClick={() => onOpenUrl(open)}>
                在浏览器打开
              </Button>
            )}
            {streaming && onOpenUrl && (
              <Button size="sm" onClick={() => onOpenUrl(src + '?download=1')}>
                保存
              </Button>
            )}
            {src.startsWith('data:') && (
              <a className="btn sm" download={`media.${dataExt}`} href={src}>
                保存
              </a>
            )}
            <Button size="sm" variant="ghost" onClick={() => onCopy(url, '链接已复制')}>
              复制链接
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
