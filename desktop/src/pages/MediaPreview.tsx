import React, { useEffect, useRef, useState } from 'react';
import { Button } from '../components.js';

type Request = { url: string; kind: 'image' | 'audio' | 'video'; taskId?: string };
export type FetchMediaPreview = (args: Request) => Promise<
  { dataUrl: string; mime: string; bytes: number } | { error: string }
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

export function MediaPreview({ url, kind, alt, taskId, onOpenUrl, onCopy, fetchMediaPreview }: Props) {
  const local = url.startsWith('data:' + kind + '/');
  const host = local ? '' : remoteHost(url);
  const [attempt, retry] = useState(0);
  const [src, setSrc] = useState(local ? url : '');
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(false);
  const loader = useRef(fetchMediaPreview);
  loader.current = fetchMediaPreview;
  const enabled = !!fetchMediaPreview;
  useEffect(() => {
    let active = true;
    setSrc(local ? url : '');
    setZoom(false);
    setError('');
    if (local) return;
    if (!host || !loader.current) {
      setError('此媒体无法直接预览');
      return;
    }
    loader.current({ url, kind, taskId }).then(result => {
      if (!active) return;
      if ('error' in result) setError(result.error);
      else if (result.dataUrl.startsWith('data:' + kind + '/')) setSrc(result.dataUrl);
      else setError('媒体格式不匹配');
    }).catch(() => { if (active) setError('媒体加载失败，请重试'); });
    return () => { active = false; };
  }, [url, kind, taskId, attempt, enabled, local, host]);

  const failed = () => setError('浏览器无法解码此媒体');
  return (
    <div className="min-w-0 rounded-control border border-edge bg-base p-2 my-2">
      {error ? <p role="status" className="text-xs text-soft break-words">{error}</p>
        : !src ? <small role="status">正在加载媒体…</small>
        : kind === 'image' ? (
          <button type="button" className="block w-full" aria-pressed={zoom}
            aria-label={zoom ? '缩小图片' : '放大图片'} onClick={() => setZoom(!zoom)}>
            <img src={src} alt={alt || '生成图片'} onError={failed}
              className={'w-full object-contain rounded ' + (zoom ? 'max-h-[80dvh] cursor-zoom-out' : 'max-h-64 cursor-zoom-in')} />
          </button>
        ) : kind === 'audio' ? <audio controls src={src} onError={failed} className="w-full" />
        : <video controls playsInline src={src} onError={failed} className="w-full max-h-80 rounded bg-black" />}
      {(local || host) && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          <small className="min-w-0 flex-1 truncate" title={host}>{host || '内嵌媒体'}</small>
          {error && (local || enabled) && <Button size="sm" onClick={() => retry(n => n + 1)}>重试</Button>}
          {host && onOpenUrl && <Button size="sm" onClick={() => onOpenUrl(url)}>在浏览器打开</Button>}
          <Button size="sm" variant="ghost" onClick={() => onCopy(url, '链接已复制')}>复制链接</Button>
        </div>
      )}
    </div>
  );
}
