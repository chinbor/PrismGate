import { Tag } from '../components.js';

export function PermissionValueTags({
  values,
  className = 'h-6 leading-none',
}: {
  values?: Array<string | number>;
  className?: string;
}) {
  if (!values?.length) return null;
  return (
    <>
      {values.map((value) => {
        const text = String(value);
        return (
          <span key={text} title={text} className="inline-flex max-w-full min-w-0">
            <Tag className={`${className} max-w-full min-w-0 shrink overflow-hidden`}>
              <span className="block max-w-full truncate">{text}</span>
            </Tag>
          </span>
        );
      })}
    </>
  );
}
