import { Button } from '../components.js';

export type ConfirmActionModalProps = {
  info: any;
  close: () => void;
  mutate: (action: string, args?: any) => void;
};

export function ConfirmActionModal({ info, close, mutate }: ConfirmActionModalProps) {
  return (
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
  );
}
