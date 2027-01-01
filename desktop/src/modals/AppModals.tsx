import type { ReactNode } from 'react';
import { Modal, Notice, Spinner } from '../components.js';
import type { FetchMediaPreview } from '../pages/MediaPreview.js';
import { compareSemver } from '../pages/PluginsPage.js';
import { ACCOUNT_MODAL_NAMES, AccountModals } from './AccountModals.js';
import { resolveAccountPrompt } from '../compat/legacyPluginUi.js';
import { ConfirmInstallModal, InstallPluginModal, isSamePluginVersion } from './InstallPluginModal.js';
import { ModelTestModal } from './ModelTestModal.js';
import { ConfirmActionModal, QuickNavModal } from './QuickNavModal.js';
import { TaskDetailModal } from './TaskDetailModal.js';
import { VersionHistoryModal } from './VersionHistoryModal.js';

export type AppModalsProps = {
  modal: string;
  close: () => void;
  spec: string;
  setSpec: (v: string) => void;
  q: string;
  setQ: (v: string) => void;
  src: number;
  setSrc: (v: number) => void;
  info: any;
  target: any;
  endpoint: string;
  setEndpoint: (v: string) => void;
  secretInput: string;
  setSecretInput: (v: string) => void;
  testPrompt: string;
  setTestPrompt: (v: string) => void;
  testResult: any;
  loading: boolean;
  err: string;
  setErr: (v: string) => void;
  nav: readonly string[];
  glyph: readonly number[];
  pageKeys?: readonly string[];
  enabledPageKeys?: Set<string>;
  products: any[];
  match: (value: string) => boolean;
  tr: (value: string) => string;
  state: (p: any) => any;
  logo: (p: any) => ReactNode;
  fetchMediaPreview?: FetchMediaPreview;
  onOpenUrl?: (url: string) => void;
  mediaPreview?: (url: string, kind: 'image' | 'video' | 'audio', alt?: string) => ReactNode;
  setPage: (p: number, prod?: string, detail?: boolean) => void;
  mutate: (action: string, args?: any) => void;
  preview: (source: string, spec: string) => void;
  openVersionHistory?: (id: string) => void;
  copyText: (text: string, msg: string) => void;
  runTestModel: () => void;
};

export function AppModals(props: AppModalsProps) {
  const { modal, close, info, err, loading } = props;
  if (!modal) return null;

  const installLoading = modal === '确认安装' && Boolean(info?.loading);
  const installError = modal === '确认安装' && Boolean(info?.error && !info?.item);
  const installItem = modal === '确认安装' ? info?.item : null;
  const installIsSameVersion = modal === '确认安装' && installItem ? isSamePluginVersion(info) : false;
  const installIsDowngrade = Boolean(
    installItem &&
      info?.before &&
      !installIsSameVersion &&
      info.before?.version &&
      installItem.version &&
      compareSemver(installItem.version, info.before.version) < 0,
  );
  const modalTitle =
    modal === '确认安装'
      ? installLoading
        ? '正在获取插件信息…'
        : installError
          ? '预览加载失败'
          : installItem
            ? installIsSameVersion
              ? '已是最新版本'
              : info?.before
                ? installIsDowngrade
                  ? `回滚 ${installItem.name}`
                  : `更新 ${installItem.name}`
                : `安装 ${installItem.name}`
            : modal
      : modal === '版本回滚'
        ? info?.name
          ? `版本回滚 · ${info.name}`
          : '版本回滚'
        : modal === '添加账号'
          ? resolveAccountPrompt(props.target)?.title || '添加账号'
          : modal;
  const modalSize =
    modal === '任务与作品详情' ||
    modal === '版本回滚' ||
    (modal === '确认安装' && !installIsSameVersion)
      ? 'lg'
      : 'default';

  const renderContent = () => {
    if (modal === '快速前往') return <QuickNavModal {...props} />;
    if (modal === '安装插件') return <InstallPluginModal {...props} />;
    if (modal === '确认安装') return <ConfirmInstallModal {...props} />;
    if (modal === '版本回滚') {
      return (
        <VersionHistoryModal
          info={info}
          loading={loading}
          close={close}
          onRetry={(id) => props.openVersionHistory?.(id)}
          onRollbackLocal={(args) => props.mutate('rollbackToVersion', args)}
          onPreviewRemote={(source, spec) => props.preview(source, spec)}
          onOpenUrl={props.onOpenUrl}
        />
      );
    }
    if (ACCOUNT_MODAL_NAMES.has(modal)) return <AccountModals {...props} />;
    if (modal === '模型在线试运行') return <ModelTestModal {...props} />;
    if (modal === '任务与作品详情') return <TaskDetailModal {...props} />;
    return <ConfirmActionModal info={info} close={close} mutate={props.mutate} />;
  };

  return (
    <Modal title={modalTitle} close={close} size={modalSize}>
      {renderContent()}
      {err && <Notice>{err}</Notice>}
      {loading && !installLoading && (
        <p className="muted inline-flex items-center gap-1.5 mt-2">
          <Spinner size={13} />
          <span>正在处理…</span>
        </p>
      )}
    </Modal>
  );
}
