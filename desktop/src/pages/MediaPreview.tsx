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
  const [zoom, setZoom] = useState(false);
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
      const offset = url.indexOf(',');
      if (offset > 0 && url.slice(0, offset).endsWith(';base64')) {
        const bytes = Math.floor((url.length - offset - 1) * 3 / 4) - (url.endsWith('==') ? 2 : url.endsWith('=') ? 1 : 0);
        setInfo(url.slice(5, url.indexOf(';')) + ' · ' + sizeLabel(bytes));
      }
      return;
    }
    if ((!host && !local) || !loader.current) {
      setError('此媒体无法直接预览');
      return;
    }
    loader.current({ url, kind, taskId }).then(result => {
      if (!active) return;
      if ('error' in result) return setError(result.error);
      if (!result.mime.startsWith(kind + '/')) return setError('媒体格式不匹配');
      if ('streamUrl' in result && result.local && stream.test(result.streamUrl)) setSrc(result.streamUrl);
      else if ('dataUrl' in result && result.dataUrl.startsWith('data:' + kind + '/')) setSrc(result.dataUrl);
      else return setError('媒体地址无效');
      setInfo(result.mime + ' · ' + sizeLabel(result.bytes));
    }).catch(() => { if (active) setError('媒体加载失败，请重试'); });
    return () => { active = false; };
  }, [url, kind, taskId, attempt, enabled, inline, local, host]);

  const streaming = stream.test(src);
  const failed = () => setError(streaming ? '播放链接已过期或浏览器不支持该格式，请重试' : '浏览器无法解码此媒体');
  const open = host && (error || !streaming) ? url : streaming ? src : '';
  const source = streaming || local ? '本地资产' : host || '内嵌媒体';
  return (
    <div className="min-w-0 rounded-control border border-edge bg-base p-2 my-2">
      {error ? <p role="status" className="text-xs text-soft break-words">{error}</p>
        : !src ? <small role="status">正在加载媒体…</small>
        : kind === 'image' ? (
          <button type="button" className="block w-full" aria-pressed={zoom}
            aria-label={zoom ? '缩小图片' : '放大图片'} onClick={() => setZoom(!zoom)}>
            <img key={attempt} src={src} alt={alt || '生成图片'} onError={failed}
              className={'w-full object-contain rounded ' + (zoom ? 'max-h-[80dvh] cursor-zoom-out' : 'max-h-64 cursor-zoom-in')} />
          </button>
        ) : kind === 'audio' ? <audio key={attempt} controls preload="metadata" src={src} onError={failed} className="w-full" />
        : <video key={attempt} controls playsInline preload="metadata" src={src} onError={failed} className="w-full max-h-80 rounded bg-black" />}
      {(inline || local || host) && (
        <div className="mt-2 flex flex-wrap items-center gap-1">
          <small className="min-w-0 flex-1 truncate" title={host}>{info ? source + ' · ' + info : source}</small>
          {error && (inline || enabled) && <Button size="sm" onClick={() => retry(n => n + 1)}>重试</Button>}
          {open && onOpenUrl && <Button size="sm" onClick={() => onOpenUrl(open)}>在浏览器打开</Button>}
          {streaming && onOpenUrl && <Button size="sm" onClick={() => onOpenUrl(src + '?download=1')}>保存</Button>}
          {src.startsWith('data:') && <a className="text-xs px-2" download={'media.' + src.slice(5, src.indexOf(';')).split('/')[1]} href={src}>保存</a>}
          <Button size="sm" variant="ghost" onClick={() => onCopy(url, '链接已复制')}>复制链接</Button>
        </div>
      )}
    </div>
  );
}
