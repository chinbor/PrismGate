import { MediaPreview, type FetchMediaPreview } from '../pages/MediaPreview.js';
import { MarkdownView } from '../pages/MarkdownView.js';
import React from 'react';
import { Badge, Button, Field, Icon, Modal, Notice, Row, Spinner, Tabs, Tag } from '../components.js';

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
  products: any[];
  match: (value: string) => boolean;
  tr: (value: string) => string;
  state: (p: any) => any;
  logo: (p: any) => React.ReactNode;
  fetchMediaPreview?: FetchMediaPreview;
  onOpenUrl?: (url: string) => void;
  mediaPreview?: (url: string, kind: 'image' | 'video' | 'audio', alt?: string) => React.ReactNode;
  setPage: (p: number, prod?: string, detail?: boolean) => void;
  mutate: (action: string, args?: any) => void;
  preview: (source: string, spec: string) => void;
  copyText: (text: string, msg: string) => void;
  runTestModel: () => void;
};

export function AppModals({
  modal,
  close,
  spec,
  setSpec,
  q,
  setQ,
  src,
  setSrc,
  info,
  target,
  endpoint,
  setEndpoint,
  secretInput,
  setSecretInput,
  testPrompt,
  setTestPrompt,
  testResult,
  loading,
  err,
  setErr,
  nav,
  glyph,
  products,
  match,
  tr,
  state,
  logo,
  mediaPreview,
  fetchMediaPreview,
  onOpenUrl,
  setPage,
  mutate,
  preview,
  copyText,
  runTestModel,
}: AppModalsProps) {
  const [showFullDocs, setShowFullDocs] = React.useState(false);
  React.useEffect(() => {
    setShowFullDocs(false);
  }, [modal, info?.ticket]);
  if (!modal) return null;
  function results(data: any) {
    return (
      <>
        {data.text && (
          <section className="my-2">
            <div className="flex items-center justify-between gap-2">
              <strong className="text-sm">生成内容</strong>
              <Button size="sm" variant="ghost" onClick={() => copyText(data.text, '文本已复制')}>复制文本</Button>
            </div>
            <pre className="log-box my-2">{data.text}</pre>
          </section>
        )}
        {(['image', 'video', 'audio'] as const).map(kind =>
          data[kind + 's']?.map((url: string, i: number) => (
            <div key={kind + i} className="min-w-0">
              {!fetchMediaPreview && mediaPreview && !url.startsWith('data:') ? (
                <div className="flex flex-wrap gap-1 [&>button]:max-w-full [&>button]:truncate">
                  {mediaPreview(url, kind, '生成结果')}
                  <Button size="sm" variant="ghost" onClick={() => copyText(url, '链接已复制')}>复制链接</Button>
                </div>
              ) : (
                <MediaPreview url={url} kind={kind} alt={modal === '任务与作品详情' ? '任务图片' : '生成结果'} taskId={data.id}
                  onOpenUrl={onOpenUrl} onCopy={copyText} fetchMediaPreview={fetchMediaPreview} />
              )}
            </div>
          ))
        )}
      </>
    );
  }
  const installItem = modal === '确认安装' ? info?.item : null;
  const installIsSameVersion = Boolean(
    installItem &&
      (typeof info?.sameVersion === 'boolean'
        ? info.sameVersion
        : info?.before &&
          info.before.version === installItem.version &&
          (!installItem.commit || !info.before.commit || info.before.commit === installItem.commit) &&
          (!installItem.bundleSha256 ||
            !info.before.bundleSha256 ||
            info.before.bundleSha256 === installItem.bundleSha256)),
  );
  const modalTitle =
    modal === '确认安装' && installItem
      ? installIsSameVersion
        ? '已是最新版本'
        : info?.before
          ? '确认升级'
          : '确认安装'
      : modal;
  const modalSize =
    modal === '任务与作品详情' || (modal === '确认安装' && !installIsSameVersion) ? 'lg' : 'default';

  return (
    <Modal title={modalTitle} close={close} size={modalSize}>
      {modal === '创建子密钥' ? (
        <>
          <Field
            label="客户端名称"
            placeholder="如 PrismCanvas、本机 Agent"
            value={spec}
            onChange={(e) => setSpec(e.target.value)}
          />
          <div className="dialog-footer">
            <Button variant="ghost" onClick={close}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!spec.trim() || loading}
              onClick={() => mutate('issueKey', { name: spec })}
            >
              下一步
            </Button>
          </div>
        </>
      ) : modal === '快速前往' ? (
        <>
          <Field autoFocus value={q} placeholder="搜索页面和产品" onChange={(e) => setQ(e.target.value)} />
          <div className="max-h-80 overflow-auto space-y-0.5">
            {nav.map(
              (x, i) =>
                match(x) && (
                  <Row key={'nav-' + i} onClick={() => setPage(i)}>
                    <span className="text-soft">
                      <Icon i={glyph[i]} />
                    </span>
                    <span className="fill text-ink">{x}</span>
                    <span className="text-[11px] text-muted">页面</span>
                  </Row>
                ),
            )}
            {products
              .filter((x) => match(x.name + x.id + (x.family || '') + (x.capabilities || []).map(tr).join('')))
              .map((x) => {
                const s = state(x);
                const ok = Boolean(s?.running && !['warn', 'err'].includes(s.state));
                const acc = s?.account;
                const statusLabel = !s
                  ? '未连接'
                  : ok
                    ? acc?.summary || '运行中'
                    : acc?.state === 'missing'
                      ? '未登录'
                      : '未运行';
                return (
                  <Row key={'prod-' + x.id} onClick={() => setPage(1, x.id, true)}>
                    {logo(x)}
                    <div className="fill min-w-0">
                      <div className="text-[13px] font-medium text-ink truncate">{x.name}</div>
                    </div>
                    <Tag>{x.family}</Tag>
                    <Badge good={ok} value={statusLabel} />
                  </Row>
                );
              })}
          </div>
        </>
      ) : modal === '选择产品' ? (
        <div className="max-h-80 overflow-auto">
          {products.map((x) => (
            <Row key={x.id} onClick={() => setPage(1, x.id, true)}>
              {logo(x)}
              <span className="fill font-medium text-ink">{x.name}</span>
              <Tag>{x.family}</Tag>
            </Row>
          ))}
        </div>
      ) : modal === '安装插件' ? (
        <>
          <Tabs
            items={['在线安装', '本地导入']}
            index={src > 1 ? 1 : src}
            on={(i) => {
              setSrc(i);
              setSpec('');
              setErr('');
            }}
          />
          {src === 0 ? (
            <>
              <Field
                label="npm 包名或 GitHub 仓库地址"
                placeholder="@scope/plugin@1.0.0 或 https://github.com/owner/repo#main"
                value={spec}
                onChange={(e) => setSpec(e.target.value)}
              />
              <Notice>
                自动识别 npm 包名与 GitHub 仓库链接。预览时读取清单和声明的文件，不执行包内安装脚本。
              </Notice>
              <div className="dialog-footer">
                <Button variant="ghost" onClick={close}>
                  取消
                </Button>
                <Button
                  disabled={loading || !spec.trim()}
                  variant="primary"
                  onClick={() => {
                    const trimmed = spec.trim();
                    const kind = /^https:\/\/github\.com\//i.test(trimmed) ? 'git' : 'npm';
                    preview(kind, trimmed);
                  }}
                >
                  预览安装
                </Button>
              </div>
            </>
          ) : (
            <>
              <div className="space-y-2.5 my-2">
                <div className="panel mb-0 r split gap-3">
                  <div className="min-w-0">
                    <b className="text-xs text-ink block">本地插件目录</b>
                    <small className="block">选择包含 package.json 与 prism-plugin.json 的文件夹进行调试</small>
                  </div>
                  <Button size="sm" variant="primary" disabled={loading} onClick={() => preview('folder', '')}>
                    选择目录
                  </Button>
                </div>
                <div className="panel mb-0 r split gap-3">
                  <div className="min-w-0">
                    <b className="text-xs text-ink block">本地 .tgz 压缩包（node-stdio）</b>
                    <small className="block">导入本机代码插件包，导入后需手动核对并信任后运行</small>
                  </div>
                  <Button size="sm" disabled={loading} onClick={() => mutate('importProvider')}>
                    选择压缩包
                  </Button>
                </div>
                {products.some((x) => (x.capabilities || []).includes('video')) && (
                  <div className="panel mb-0 r split gap-3">
                    <div className="min-w-0">
                      <b className="text-xs text-ink block">Flow 视频 · 离线示例</b>
                      <small className="block">随包开发者示例，演示声明式能力裁剪插件结构</small>
                    </div>
                    <Button size="sm" variant="ghost" disabled={loading} onClick={() => preview('example', '')}>
                      预览示例
                    </Button>
                  </div>
                )}
              </div>
              <div className="dialog-footer">
                <Button variant="ghost" onClick={close}>
                  关闭
                </Button>
              </div>
            </>
          )}
        </>
      ) : modal === '确认安装' ? (
        (() => {
          const item = info.item;
          const isSameVersion = installIsSameVersion;
          const isUpgrade = Boolean(info.before && !isSameVersion);
          const repoBase =
            item.kind === 'git' && typeof item.source === 'string' && item.source.startsWith('https://github.com/')
              ? item.source.split('#')[0].replace(/\.git$/i, '')
              : typeof item.repository === 'string' && item.repository.startsWith('https://')
                ? item.repository.replace(/\.git$/i, '').replace(/\/+$/, '')
                : '';
          const compareSourceUrl =
            isUpgrade &&
            repoBase &&
            repoBase.startsWith('https://github.com/') &&
            info.before?.commit &&
            item.commit &&
            info.before.commit !== item.commit
              ? `${repoBase}/compare/${info.before.commit}...${item.commit}`
              : '';
          const inspectSourceUrl =
            compareSourceUrl ||
            (repoBase && item.commit && repoBase.startsWith('https://github.com/')
              ? `${repoBase}/tree/${item.commit}`
              : repoBase ||
                (item.kind === 'npm' && item.packageName
                  ? `https://www.npmjs.com/package/${item.packageName}`
                  : ''));
          const perms = item.permissions;
          const permDiff = item.permissionDiff;
          const prereqs: any[] = Array.isArray(item.prerequisites) ? item.prerequisites : [];
          const formatFsScope = (scope?: string) =>
            scope === 'none'
              ? '无需本地文件'
              : scope === 'plugin-data'
                ? '仅插件数据目录'
                : scope === 'host'
                  ? '宿主文件读写'
                  : scope || '';
          const fsLabel = formatFsScope(perms?.filesystem);
          const changelogContent =
            (typeof item.changelogRange === 'string' && item.changelogRange.trim()) ||
            (typeof item.changelog === 'string' && item.changelog.trim()) ||
            '';
          const compareCommits: Array<{ sha: string; message: string; author?: string; date?: string }> =
            Array.isArray(item.compareCommits) ? item.compareCommits : [];

          const pluginHeader = (compact = false) => (
            <div className="flex items-start gap-3 mb-3">
              {logo(item)}
              <div className="flex-1 min-w-0">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="min-w-0">
                    <div className="text-[15px] font-semibold text-ink truncate">{item.name}</div>
                    <small className="font-mono text-muted">
                      {item.packageName}@{item.version}
                    </small>
                  </div>
                  <div className="r wrap gap-1 shrink-0">
                    {(item.capabilities || []).map((c: string) => (
                      <Tag key={c}>{tr(c)}</Tag>
                    ))}
                  </div>
                </div>
                {!compact && item.summary && (
                  <p className="text-xs text-ink/90 mt-1.5 leading-relaxed">{item.summary}</p>
                )}
              </div>
            </div>
          );

          // 状态 A：同版本
          if (isSameVersion) {
            return (
              <>
                {pluginHeader(true)}
                <Notice>
                  <strong className="text-ink">当前已是最新版本 v{item.version}，无需升级。</strong>
                  {item.commit && (
                    <span className="block mt-1 font-mono text-[11px] text-soft">
                      当前提交：{item.commit.slice(0, 7)}
                    </span>
                  )}
                </Notice>
                <div className="dialog-footer">
                  {inspectSourceUrl && onOpenUrl && (
                    <Button variant="ghost" onClick={() => onOpenUrl(inspectSourceUrl)}>
                      查看源码 ↗
                    </Button>
                  )}
                  <span className="fill" />
                  <Button
                    variant="ghost"
                    disabled={loading}
                    onClick={() => mutate('install', { ticket: info.ticket })}
                  >
                    强制覆盖重装
                  </Button>
                  <Button variant="primary" onClick={close}>
                    关闭
                  </Button>
                </div>
              </>
            );
          }

          // 状态 B：版本升级（聚焦本次变更）
          if (isUpgrade) {
            return (
              <>
                {pluginHeader(true)}
                <div className="my-2.5 rounded-panel border border-accent/35 bg-accent/10 px-3.5 py-2.5 flex items-center justify-between gap-2 flex-wrap text-xs">
                  <span className="font-mono text-ink font-medium">
                    v{info.before.version}
                    {info.before.commit ? ` (${info.before.commit.slice(0, 7)})` : ''} → v{item.version}
                    {item.commit ? ` (${item.commit.slice(0, 7)})` : ''}
                  </span>
                  <span className="text-soft">保留旧版本快照，支持一键回滚</span>
                </div>

                {permDiff?.expanded && (
                  <div className="my-2.5 rounded-panel border border-critical/40 bg-critical/10 p-3 space-y-1.5 text-xs">
                    <div className="font-semibold text-critical">注意：新版本申请了更多权限</div>
                    <ul className="pl-4 list-disc space-y-1 text-ink/90">
                      {Array.isArray(permDiff.addedNetwork) && permDiff.addedNetwork.length > 0 && (
                        <li>
                          新增外网域名：
                          <span className="font-mono">{permDiff.addedNetwork.join(', ')}</span>
                        </li>
                      )}
                      {Array.isArray(permDiff.addedCli) && permDiff.addedCli.length > 0 && (
                        <li>
                          新增外部 CLI：
                          <span className="font-mono">{permDiff.addedCli.join(', ')}</span>
                        </li>
                      )}
                      {permDiff.browserExpanded && <li>浏览器权限扩大：新增浏览器控制权限</li>}
                      {permDiff.filesystemExpanded && (
                        <li>
                          文件范围扩大：{formatFsScope(permDiff.filesystemExpanded.from)} →{' '}
                          {formatFsScope(permDiff.filesystemExpanded.to)}
                        </li>
                      )}
                    </ul>
                  </div>
                )}

                <div className="my-2.5 rounded-panel border border-edge bg-base/55 p-3.5">
                  <div className="text-xs font-semibold text-ink mb-2">本次更新内容（Changelog）</div>
                  {changelogContent ? (
                    <div className="max-h-[42vh] overflow-y-auto pr-1">
                      <MarkdownView
                        content={changelogContent}
                        onOpenUrl={onOpenUrl}
                        onCopy={(text, label) => copyText(text, label || '代码已复制')}
                      />
                    </div>
                  ) : compareCommits.length > 0 ? (
                    <div className="max-h-[38vh] overflow-y-auto rounded-control border border-edge bg-raised/50 divide-y divide-edge/70">
                      {compareCommits.map((c) => (
                        <div key={c.sha} className="px-3 py-2 text-xs flex items-start gap-2.5">
                          <span className="font-mono text-[11px] text-accent-bright shrink-0 mt-0.5">
                            {c.sha.slice(0, 7)}
                          </span>
                          <span className="fill text-ink leading-relaxed break-words">
                            {c.message || '(无提交说明)'}
                          </span>
                          {c.author && (
                            <span className="text-[11px] text-muted shrink-0 whitespace-nowrap">
                              {c.author}
                            </span>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-xs text-muted m-0">
                      该版本未提供更新日志，可点击左下角查看源码对比。
                    </p>
                  )}
                </div>

                {(item.readme || (Array.isArray(item.notices) && item.notices.length > 0)) && (
                  <div className="my-2.5">
                    <button
                      type="button"
                      className="inline-flex items-center gap-1.5 text-xs text-soft hover:text-ink transition-colors"
                      onClick={() => setShowFullDocs((v) => !v)}
                    >
                      <span>{showFullDocs ? '收起完整插件说明 ▲' : '查看完整插件说明 ▼'}</span>
                    </button>
                    {showFullDocs && (
                      <div className="mt-2 space-y-2.5">
                        {Array.isArray(item.notices) && item.notices.length > 0 && (
                          <Notice>{item.notices.join('；')}</Notice>
                        )}
                        {item.readme && (
                          <div className="max-h-[36vh] overflow-y-auto rounded-panel border border-edge bg-base/55 p-4">
                            <MarkdownView
                              content={item.readme}
                              onOpenUrl={onOpenUrl}
                              onCopy={(text, label) => copyText(text, label || '代码已复制')}
                            />
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="dialog-footer">
                  {inspectSourceUrl && onOpenUrl && (
                    <Button variant="ghost" onClick={() => onOpenUrl(inspectSourceUrl)}>
                      查看源码 ↗
                    </Button>
                  )}
                  <span className="fill" />
                  <Button variant="ghost" onClick={close}>
                    取消
                  </Button>
                  <Button
                    variant="primary"
                    disabled={loading}
                    onClick={() => mutate('install', { ticket: info.ticket })}
                  >
                    确认升级
                  </Button>
                </div>
              </>
            );
          }

          // 状态 C：首次安装
          return (
            <>
              {pluginHeader(false)}
              {item.codePlugin && (
                <Notice>
                  <strong className="text-warning">此社区插件含可执行代码，仅在信任来源时确认安装。</strong>
                  <p className="mt-0.5">
                    插件在独立进程中运行，仍可访问本机文件和网络 · 安装文件（{item.fileList.length} 个）：
                    <span className="font-mono text-[11px]">{item.fileList.join(', ')}</span>
                  </p>
                </Notice>
              )}
              {perms && (
                <div className="my-2.5 rounded-panel border border-edge bg-base/45 p-3 space-y-1.5">
                  <div className="text-xs font-medium text-ink">声明权限清单</div>
                  <div className="flex flex-wrap gap-1.5 text-[11px]">
                    {perms.network?.length > 0 && (
                      <Tag>外网域名：{perms.network.join(', ')}</Tag>
                    )}
                    {perms.cli?.length > 0 && (
                      <Tag>外部 CLI：{perms.cli.join(', ')}</Tag>
                    )}
                    {typeof perms.browser === 'boolean' && (
                      <Tag>浏览器控制：{perms.browser ? '需要' : '不需要'}</Tag>
                    )}
                    {fsLabel && <Tag>文件范围：{fsLabel}</Tag>}
                  </div>
                </div>
              )}
              {prereqs.length > 0 && (
                <div className="my-2 rounded-panel border border-edge bg-base/45 px-3 py-2 text-xs text-soft">
                  <span className="text-ink font-medium mr-2">运行前置依赖：</span>
                  {prereqs
                    .map((p) => `${p.label || p.name} (${p.kind === 'cli' ? 'CLI' : '环境变量'}${p.optional ? '，可选' : ''})`)
                    .join(' · ')}
                </div>
              )}
              {Array.isArray(item.notices) && item.notices.length > 0 && (
                <Notice>{item.notices.join('；')}</Notice>
              )}
              <div className="kv-grid my-2.5">
                <div className="kv-item">
                  <small>安装来源</small>
                  <span className="text-xs text-ink truncate block" title={item.source}>
                    {item.source}
                  </span>
                </div>
                <div className="kv-item">
                  <small>运行时</small>
                  <span className="text-xs text-ink">
                    {item.runtime?.type === 'openai-http'
                      ? 'OpenAI HTTP 独立运行时'
                      : item.codePlugin
                        ? `独立进程代码插件 (${item.adapter})`
                        : item.adapter}
                  </span>
                </div>
                <div className="kv-item">
                  <small>版本快照</small>
                  <span className="text-xs font-mono text-ink truncate block" title={item.commit || item.integrity || '本地快照'}>
                    {item.commit || item.integrity || '本地快照'}
                  </span>
                </div>
                <div className="kv-item">
                  <small>{item.bundleSha256 ? '整包 SHA-256' : '清单 SHA-256'}</small>
                  <span className="text-xs font-mono text-ink truncate block" title={item.bundleSha256 || item.sha256}>
                    {item.bundleSha256 || item.sha256}
                  </span>
                </div>
              </div>
              {item.runtime?.baseUrl && (
                <small className="block mb-2 font-mono">上游地址：{item.runtime.baseUrl}</small>
              )}
              {item.readme && (
                <div className="my-2.5 max-h-[46vh] min-h-[180px] overflow-y-auto rounded-panel border border-edge bg-base/55 p-4">
                  <MarkdownView
                    content={item.readme}
                    onOpenUrl={onOpenUrl}
                    onCopy={(text, label) => copyText(text, label || '代码已复制')}
                  />
                </div>
              )}
              <div className="dialog-footer">
                {inspectSourceUrl && onOpenUrl && (
                  <Button variant="ghost" onClick={() => onOpenUrl(inspectSourceUrl)}>
                    查看源码 ↗
                  </Button>
                )}
                <span className="fill" />
                <Button variant="ghost" onClick={close}>
                  取消
                </Button>
                <Button
                  variant="primary"
                  disabled={loading}
                  onClick={() => mutate('install', { ticket: info.ticket })}
                >
                  确认安装
                </Button>
              </div>
            </>
          );
        })()
      ) : modal === '账号备注' ? (
        <>
          <Field
            label="账号备注"
            aria-label="账号备注"
            maxLength={48}
            value={spec}
            onChange={(e) => setSpec(e.target.value)}
            placeholder="仅当前插件可见，留空清除"
          />
          <div className="dialog-footer">
            <Button variant="ghost" onClick={close}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={() => mutate('alias', { product: target.id, id: info.id, label: spec })}
            >
              保存备注
            </Button>
          </div>
        </>
      ) : modal === '新建网页会话' ? (
        <>
          <Field
            label="会话名称"
            value={spec}
            onChange={(e) => setSpec(e.target.value)}
            placeholder="例如工作账号"
          />
          <div className="dialog-footer">
            <Button variant="ghost" onClick={close}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={!spec.trim() || loading}
              onClick={() => mutate('addProfile', { product: target.id, label: spec })}
            >
              创建会话
            </Button>
          </div>
        </>
      ) : modal === '配置 API Key 账号' ? (
        <>
          <Field
            label="账号名称"
            value={spec}
            onChange={(e) => setSpec(e.target.value)}
            placeholder="如主账号、团队 Key"
          />
          {!target.runtime && (
            <Field
              label="服务地址（OpenAI 兼容）"
              value={endpoint}
              onChange={(e) => setEndpoint(e.target.value)}
              placeholder="https://example.com/v1"
            />
          )}
          <Field
            label="API Key"
            type="password"
            value={secretInput}
            onChange={(e) => setSecretInput(e.target.value)}
            placeholder="sk-..."
          />
          <div className="dialog-footer">
            <Button variant="ghost" onClick={close}>
              取消
            </Button>
            <Button
              variant="primary"
              disabled={
                !spec.trim() || !secretInput.trim() || (!target.runtime && !endpoint.trim()) || loading
              }
              onClick={() =>
                mutate('login', {
                  product: target.id,
                  id: info?.id || '',
                  label: spec.trim(),
                  apiKey: secretInput.trim(),
                  baseUrl: endpoint.trim(),
                })
              }
            >
              保存账号
            </Button>
          </div>
        </>
      ) : modal === '添加 Google 账号' ? (
        <>
          <Field
            label="Google 邮箱"
            value={spec}
            onChange={(e) => setSpec(e.target.value)}
            placeholder="example@gmail.com"
          />
          <div className="dialog-footer">
            <Button variant="ghost" onClick={close}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={() => mutate('login', { product: target.id, id: spec.trim(), add: true })}
            >
              关联并打开登录窗口
            </Button>
          </div>
        </>
      ) : modal === '登录进度' ? (
        <>
          <p className="text-ink">{info.message || tr(info.status)}</p>
          {info.url && (
            <div className="code-bar">
              <code className="fill">{info.url}</code>
              <Button size="sm" variant="ghost" onClick={() => copyText(info.url, '授权链接已复制')}>
                复制
              </Button>
            </div>
          )}
          {info.status === 'pending_code' && (
            <Field
              label="OAuth 授权码"
              value={secretInput}
              onChange={(e) => setSecretInput(e.target.value)}
              placeholder="完成浏览器授权后粘贴授权码"
            />
          )}
          <div className="dialog-footer">
            {info.sid && (
              <Button onClick={() => mutate('poll', { product: target.id, sid: info.sid })}>
                检查登录结果
              </Button>
            )}
            {info.status === 'pending_code' && (
              <Button
                variant="primary"
                disabled={!secretInput.trim() || loading}
                onClick={() =>
                  mutate('submitCode', { product: target.id, id: info.id, code: secretInput.trim() })
                }
              >
                提交授权码
              </Button>
            )}
            {target.family === 'Google' && !state(target)?.guides?.length && (
              <Button variant="primary" onClick={() => mutate('sync', { product: target.id, id: info.id })}>
                已登录，同步到 {target.name}
              </Button>
            )}
          </div>
        </>
      ) : modal === '模型在线试运行' ? (
        <div className="min-w-0 [dialog:has(>&)]:w-[min(680px,94vw)]">
          <div className="code-bar">
            <code className="fill">
              {target.id}/{info.model}
            </code>
          </div>
          <Field
            label="测试提示词"
            value={testPrompt}
            onChange={(e) => setTestPrompt(e.target.value)}
            placeholder="输入提示词进行一次在线测试"
          />
          {testResult && (
            <div className="mt-2">
              <div className="r split mb-2">
                <Badge
                  good={Boolean(testResult.ok)}
                  value={testResult.pending ? '已提交' : testResult.ok ? '测试成功' : '测试失败'}
                />
                {typeof testResult.elapsed_ms === 'number' && <small>{testResult.elapsed_ms} ms</small>}
              </div>
              {testResult.error && <Notice>{testResult.error}</Notice>}
              {results(testResult)}
            </div>
          )}
          <div className="dialog-footer">
            <Button variant="ghost" onClick={close}>
              关闭
            </Button>
            <Button variant="primary" disabled={!testPrompt.trim() || loading} onClick={runTestModel}>
              {loading ? '运行中…' : '开始试运行'}
            </Button>
          </div>
        </div>
      ) : modal === '任务与作品详情' ? (
        <div className="min-w-0 [dialog:has(>&)]:w-[min(680px,94vw)]">
          <div className="kv-grid">
            <div className="kv-item">
              <small>模型</small>
              <span className="text-xs font-mono text-ink">{info.model || tr(info.kind)}</span>
            </div>
            <div className="kv-item">
              <small>状态</small>
              <div className="mt-0.5">
                <Badge good={info.status === 'succeeded'} value={tr(info.status)} />
              </div>
            </div>
          </div>
          <small>任务 ID</small>
          <div className="code-bar">
            <code className="fill">{info.id}</code>
            <Button size="sm" variant="ghost" onClick={() => copyText(info.id, '任务 ID 已复制')}>
              复制
            </Button>
          </div>
          {info.prompt && (
            <>
              <small>提示词</small>
              <pre className="log-box my-2">{info.prompt}</pre>
            </>
          )}
          {info.error && <Notice>{info.error}</Notice>}
          {results(info)}
          {info.missing > 0 && (
            <Notice>有 {info.missing} 项媒体未预览，可能为外部链接、文件缺失或超过本地预览限制。</Notice>
          )}
          {!info.text && !info.images?.length && !info.videos?.length && !info.audios?.length && !info.error && (
            <p className="muted text-xs mt-2">暂无可预览的媒体作品。</p>
          )}
          <div className="dialog-footer">
            <Button variant="primary" onClick={close}>
              完成
            </Button>
          </div>
        </div>
      ) : (
        <>
          <p className="text-soft">请确认此操作。</p>
          <div className="dialog-footer">
            <Button variant="ghost" onClick={close}>
              取消
            </Button>
            <Button variant="primary" onClick={() => mutate(info.action, info.args)}>
              确认
            </Button>
          </div>
        </>
      )}
      {err && <Notice>{err}</Notice>}
      {loading && (
        <p className="muted inline-flex items-center gap-1.5 mt-2">
          <Spinner size={13} />
          <span>正在处理…</span>
        </p>
      )}
    </Modal>
  );
}
