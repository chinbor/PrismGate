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
    <>
      <Toolbar>
        <SearchBox
          value={q}
          placeholder={archive ? '搜索旧版模型、任务 ID 或原始状态' : '搜索模型、状态或任务 ID'}
          onChange={onQuery}
        />
        <span className="fill" />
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
      </Toolbar>
      {(archive || offset > 0 || rowsLength > 50) && (
        <Toolbar>
          <span className="fill text-xs text-muted">
            {archive ? '旧版作品库 · 只读' : '当前任务'} · 第 {offset / 50 + 1} 页
          </span>
          <Button size="sm" disabled={!offset} onClick={() => onOffset(offset - 50)}>
            上一页
          </Button>
          <Button size="sm" disabled={rowsLength <= 50} onClick={() => onOffset(offset + 50)}>
            下一页
          </Button>
        </Toolbar>
      )}
      {jobs.length ? jobs : <Empty>暂无匹配的任务</Empty>}
    </>
  );
}
