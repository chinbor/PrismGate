// 所有产品/插件图标统一由各插件包自身的 icon.svg 提供，宿主不硬编码具体产品图标。
export const iconById: Record<string, string> = {};

export const icons: string[] = [];

export const paths = [
  'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  'm12 3 10 5-10 5L2 8z M2 12l10 5 10-5 M2 16l10 5 10-5',
  'M21 12a9 9 0 1 1-9-9 M12 7v5l3 2 M16 3h5v5',
  'M4 6h16M4 12h16M4 18h16 M8 4v4 M16 10v4 M10 16v4',
  'M4 20 12 4l8 16-8-4z',
  'M3 12h18 M12 3v18',
  'M10 17a7 7 0 1 1 .1 0 M15 15l6 6',
  'm9 6 6 6-6 6',
  'M3 6h18 M6 12h12 M9 18h6',
  'M5 12h14 M11 6l-6 6 6 6',
  'M4 4h16v16H4z M10 4v16',
  'm5 12 4 4L19 6',
];
paths.push(
  'M15 20v-2a5 5 0 0 0-5-5H7a5 5 0 0 0-5 5v2M12 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M16 4a4 4 0 0 1 0 7M18 14q4 1 4 6',
  'M12 3v18M3 12h18M3 3h18v18H3z',
  'M4 20V9M11 20V4M18 20v-7',
  'M14 10a5 5 0 1 1-5-5 5 5 0 0 1 5 5zM13 14l8 8M17 18l3-3',
  'M4 5h16v14H4zM4 10h16M9 10v9',
  'M2 12h5l3-8 4 16 3-8h5',
);
