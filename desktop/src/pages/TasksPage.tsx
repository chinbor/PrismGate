import React from 'react';
import { Button, Empty, SearchBox, Toolbar } from '../components.js';

export type TasksPageProps = {
  q: string;
  archive: boolean;
  hasArchive: boolean;
  offset: number;
  rowsLength: number;
  loading: boolean;
  jobs: React.ReactNode[];
  onQuery: (value: string) => void;
  onToggleArchive: () => void;
  onAttachArchive: () => void;
  onDetachArchive: () => void;
  onOffset: (next: number) => void;
};

export function TasksPage({
  q,
  archive,
  hasArchive,
  offset,
  rowsLength,
  loading,
  jobs,
  onQuery,
  onToggleArchive,
  onAttachArchive,
  onDetachArchive,
  onOffset,
}: TasksPageProps) {
  return (
    <div className="min-w-0">
      <Toolbar>
        <SearchBox
          className="w-full sm:w-64 md:w-72 min-w-0 max-w-full"
          value={q}
          placeholder={archive ? '搜索旧版模型、任务 ID 或原始状态' : '搜索模型、状态或任务 ID'}
          onChange={onQuery}
        />
        <span className="hidden sm:block fill" />
        <div className="r flex-wrap gap-2 shrink-0">
          {hasArchive && (
            <Button size="sm" onClick={onToggleArchive}>
              {archive ? '返回当前任务' : '旧版作品库'}
            </Button>
          )}
          {archive ? (
            <Button size="sm" variant="ghost" onClick={onDetachArchive}>
              断开旧库
            </Button>
          ) : (
            <Button size="sm" disabled={loading} onClick={onAttachArchive}>
              {hasArchive ? '更换旧库' : '只读打开旧库'}
            </Button>
          )}
        </div>
      </Toolbar>
      <div className="min-w-0 border-t border-edge [&_.line]:flex-wrap sm:[&_.line]:flex-nowrap [&_.line>.fill]:min-w-0 [&_.line>.fill>b]:block [&_.line>.fill>b]:truncate [&_.line>.fill>br]:hidden [&_.line>.fill>small]:block [&_.line>.fill>small]:mt-0.5 [&_.line>.fill>small]:truncate [&_.status]:min-w-[74px] [&_.status]:justify-center [&_.status]:shrink-0 [&_.btn]:shrink-0 [&_.tag]:shrink-0">
        {jobs.length ? jobs : <Empty>暂无匹配的任务</Empty>}
      </div>
      {(archive || offset > 0 || rowsLength > 50) && (
        <div className="flex items-center justify-between gap-3 px-gutter py-2.5 border-t border-edge bg-base/40">
          <span className="text-xs text-muted tabular-nums">
            {archive ? '旧版作品库 · 只读' : '当前任务'} · 第 {Math.floor(offset / 50) + 1} 页
          </span>
          <div className="r shrink-0 gap-2">
            <Button size="sm" disabled={offset <= 0} onClick={() => onOffset(Math.max(0, offset - 50))}>
              上一页
            </Button>
            <Button size="sm" disabled={rowsLength <= 50} onClick={() => onOffset(offset + 50)}>
              下一页
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
