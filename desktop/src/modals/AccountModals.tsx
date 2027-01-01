import { Button, Field } from '../components.js';
import { formatAccountPromptText, resolveAccountPrompt } from '../compat/legacyPluginUi.js';

export type AccountModalsProps = {
  modal: string;
  spec: string;
  setSpec: (v: string) => void;
  endpoint: string;
  setEndpoint: (v: string) => void;
  secretInput: string;
  setSecretInput: (v: string) => void;
  info: any;
  target: any;
  loading: boolean;
  tr: (value: string) => string;
  state: (p: any) => any;
  copyText: (text: string, msg: string) => void;
  close: () => void;
  mutate: (action: string, args?: any) => void;
};

export const ACCOUNT_MODAL_NAMES = new Set([
  '创建子密钥',
  '账号备注',
  '新建网页会话',
  '配置 API Key 账号',
  '添加账号',
  '登录进度',
]);

export function AccountModals({
  modal,
  spec,
  setSpec,
  endpoint,
  setEndpoint,
  secretInput,
  setSecretInput,
  info,
  target,
  loading,
  tr,
  state,
  copyText,
  close,
  mutate,
}: AccountModalsProps) {
  if (modal === '创建子密钥') {
    return (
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
            loading={loading}
            disabled={!spec.trim() || loading}
            onClick={() => mutate('issueKey', { name: spec })}
          >
            下一步
          </Button>
        </div>
      </>
    );
  }

  if (modal === '账号备注') {
    return (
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
            loading={loading}
            disabled={loading}
            onClick={() => mutate('alias', { product: target.id, id: info.id, label: spec })}
          >
            保存备注
          </Button>
        </div>
      </>
    );
  }

  if (modal === '新建网页会话') {
    return (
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
            loading={loading}
            disabled={!spec.trim() || loading}
            onClick={() => mutate('addProfile', { product: target.id, label: spec })}
          >
            创建会话
          </Button>
        </div>
      </>
    );
  }

  if (modal === '配置 API Key 账号') {
    return (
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
            loading={loading}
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
    );
  }

  if (modal === '添加账号') {
    const prompt = resolveAccountPrompt(target);
    return (
      <>
        <Field
          label={prompt?.identifierLabel || '账号标识'}
          value={spec}
          onChange={(e) => setSpec(e.target.value)}
          placeholder={prompt?.identifierPlaceholder || ''}
        />
        <div className="dialog-footer">
          <Button variant="ghost" onClick={close}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={loading}
            disabled={loading}
            onClick={() => mutate('login', { product: target.id, id: spec.trim(), add: true })}
          >
            关联并打开登录窗口
          </Button>
        </div>
      </>
    );
  }

  // 登录进度
  return (
    <>
      <p className="text-ink">{info.message || tr(info.status)}</p>
      {info.url && (
        <div className="code-bar min-w-0">
          <code className="fill">{info.url}</code>
          <Button size="sm" variant="ghost" className="shrink-0" onClick={() => copyText(info.url, '授权链接已复制')}>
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
      <div className="dialog-footer flex-wrap">
        {info.sid && (
          <Button
            loading={loading}
            disabled={loading}
            onClick={() => mutate('poll', { product: target.id, sid: info.sid })}
          >
            检查登录结果
          </Button>
        )}
        {info.status === 'pending_code' && (
          <Button
            variant="primary"
            loading={loading}
            disabled={!secretInput.trim() || loading}
            onClick={() =>
              mutate('submitCode', { product: target.id, id: info.id, code: secretInput.trim() })
            }
          >
            提交授权码
          </Button>
        )}
        {resolveAccountPrompt(target) && !state(target)?.guides?.length && (
          <Button
            variant="primary"
            loading={loading}
            disabled={loading}
            onClick={() => mutate('sync', { product: target.id, id: info.id })}
          >
            {formatAccountPromptText(resolveAccountPrompt(target)!.syncLabel, target.name)}
          </Button>
        )}
      </div>
    </>
  );
}
