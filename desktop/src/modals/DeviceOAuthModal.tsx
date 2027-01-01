import React, { useEffect, useRef, useState } from 'react';
import { Button, Modal, Notice } from '../components.js';

type DeviceSession = {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  interval: number;
  expiresIn: number;
};

export function DeviceOAuthModal({
  open,
  product,
  title,
  onClose,
  onStart,
  onPoll,
  onOpenUrl,
  onCopy,
  onAuthorized,
}: {
  open: boolean;
  product: string;
  title: string;
  onClose: () => void;
  onStart: () => Promise<DeviceSession>;
  onPoll: (args: { deviceCode: string; label?: string }) => Promise<{
    status: 'pending' | 'slow_down' | 'expired' | 'denied' | 'authorized';
    interval?: number;
    error?: string;
    account?: { id?: string; label?: string };
  }>;
  onOpenUrl: (url: string) => void;
  onCopy: (text: string, label?: string) => void;
  onAuthorized: (account?: { id?: string; label?: string }) => void;
}) {
  const [phase, setPhase] = useState<'starting' | 'waiting' | 'authorized' | 'error'>('starting');
  const [session, setSession] = useState<DeviceSession | null>(null);
  const [label, setLabel] = useState('');
  const [remainingSec, setRemainingSec] = useState(0);
  const [error, setError] = useState('');
  const labelRef = useRef('');
  labelRef.current = label;

  const startFlow = async () => {
    setPhase('starting');
    setError('');
    setSession(null);
    try {
      const data = await onStart();
      if (!data?.deviceCode || !data?.userCode || !data?.verificationUri) {
        throw Error('设备授权接口返回不完整');
      }
      setSession({
        ...data,
        interval: Math.max(2, Number(data.interval) || 5),
        expiresIn: Math.max(60, Number(data.expiresIn) || 600),
      });
      setRemainingSec(Math.max(60, Number(data.expiresIn) || 600));
      setPhase('waiting');
    } catch (err: any) {
      setError(err?.message || '无法发起设备 OAuth 授权，请检查网络连接');
      setPhase('error');
    }
  };

  useEffect(() => {
    if (!open) return;
    setLabel('');
    void startFlow();
  }, [open, product]);

  useEffect(() => {
    if (!open || phase !== 'waiting' || !session) return;
    const countdown = setInterval(() => {
      setRemainingSec((sec) => (sec > 0 ? sec - 1 : 0));
    }, 1000);
    return () => clearInterval(countdown);
  }, [open, phase, session?.deviceCode]);

  useEffect(() => {
    if (!open || phase !== 'waiting' || !session) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let intervalSec = session.interval;

    const tick = async () => {
      if (cancelled) return;
      try {
        const res = await onPoll({
          deviceCode: session.deviceCode,
          ...(labelRef.current.trim() ? { label: labelRef.current.trim() } : {}),
        });
        if (cancelled) return;
        if (res?.status === 'authorized') {
          setPhase('authorized');
          onAuthorized(res.account);
          return;
        }
        if (res?.status === 'expired' || res?.status === 'denied') {
          setError(res.error || (res.status === 'denied' ? '授权已被拒绝' : '设备授权码已过期，请重新获取'));
          setPhase('error');
          return;
        }
        if (res?.status === 'slow_down') {
          intervalSec = Math.max(intervalSec + 2, Number(res.interval) || 10);
        }
      } catch (err: any) {
        if (cancelled) return;
        setError(err?.message || '轮询设备授权状态失败');
        setPhase('error');
        return;
      }
      if (!cancelled) {
        timer = setTimeout(() => void tick(), intervalSec * 1000);
      }
    };

    timer = setTimeout(() => void tick(), intervalSec * 1000);
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [open, phase, session?.deviceCode]);

  const authUrl = session?.verificationUriComplete || session?.verificationUri || '';
  const mins = Math.floor(remainingSec / 60);
  const secs = String(remainingSec % 60).padStart(2, '0');

  if (!open) return null;

  return (
    <Modal title={`设备授权登录 · ${title}`} close={onClose} size="default">
      <div className="space-y-4">
        {phase === 'starting' && (
          <div className="py-6 text-center text-xs text-soft">正在向认证服务申请一次性设备授权码…</div>
        )}

        {phase === 'error' && (
          <div className="space-y-3">
            <Notice>
              <span>{error || '设备授权失败'}</span>
            </Notice>
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                取消
              </Button>
              <Button variant="primary" onClick={() => void startFlow()}>
                重新获取授权码
              </Button>
            </div>
          </div>
        )}

        {phase === 'waiting' && session && (
          <>
            <div className="rounded-panel border border-edge bg-base/60 p-4 text-center space-y-2.5">
              <div className="text-[11.5px] text-muted">一次性设备验证码（剩余 {mins}:{secs}）</div>
              <div className="flex items-center justify-center gap-2.5">
                <code className="text-2xl font-mono font-semibold tracking-[0.18em] text-ink select-all">
                  {session.userCode}
                </code>
                <Button size="sm" variant="ghost" onClick={() => onCopy(session.userCode, '设备验证码')}>
                  复制
                </Button>
              </div>
              <div className="text-[11.5px] text-soft">
                点击下方按钮在浏览器确认授权，授权完成后本窗口会自动保存账号并关闭。
              </div>
            </div>

            <div className="space-y-1.5">
              <label className="text-xs font-medium text-ink">账号备注（可选）</label>
              <input
                type="text"
                className="field w-full"
                placeholder="例如：主账号 / Premium 账号"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-edge">
              <span className="text-[11.5px] text-muted">正在等待浏览器确认授权…</span>
              <div className="flex items-center gap-2">
                <Button variant="ghost" onClick={onClose}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  onClick={() => {
                    onCopy(session.userCode, '设备验证码');
                    if (authUrl) onOpenUrl(authUrl);
                  }}
                >
                  打开浏览器授权 ↗
                </Button>
              </div>
            </div>
          </>
        )}

        {phase === 'authorized' && (
          <div className="py-5 text-center space-y-2">
            <div className="text-sm font-semibold text-positive">设备授权成功，账号已保存</div>
            <div className="text-xs text-soft">正在自动同步可用模型目录…</div>
          </div>
        )}
      </div>
    </Modal>
  );
}
