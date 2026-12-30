export const iconById: Record<string, string> = {
  flow: '<path fill="#4285f4" d="M5 37Q18 5 43 9L34 22Q21 20 15 39Z"/><path fill="#12bba1" d="M18 39Q26 22 43 23L33 38Z"/>',
  flowmusic: '<path fill="#ab5ccf" d="M18 11 40 6V32a8 7 0 1 1-5-7V15L22 18V36a8 7 0 1 1-5-7Z"/>',
  aistudio: '<g fill="none" stroke="#4078e9" stroke-width="4"><rect x="6" y="9" width="36" height="29" rx="7"/><path d="m15 19 6 5-6 5m10 0h8"/></g>',
  gemini: '<defs><linearGradient id="gem" x2="1" y2="1"><stop stop-color="#fa7662"/><stop offset=".48" stop-color="#5374f7"/><stop offset="1" stop-color="#14bdaf"/></linearGradient></defs><path fill="url(#gem)" d="M24 2Q27 21 46 24 27 27 24 46 21 27 2 24 21 21 24 2"/>',
  vids: '<rect x="5" y="9" width="38" height="30" rx="8" fill="#17af89"/><path fill="white" d="M20 16 33 24 20 32Z"/>',
  colab: '<path fill="none" stroke="#f9ab00" stroke-width="5" stroke-linecap="round" d="M22 17a8 8 0 1 0 0 14"/><path fill="none" stroke="#e8710a" stroke-width="5" stroke-linecap="round" d="M26 17a8 8 0 1 1 0 14"/><path fill="none" stroke="#f9ab00" stroke-width="5" stroke-linecap="round" d="M20 17l8 14"/><path fill="none" stroke="#e8710a" stroke-width="5" stroke-linecap="round" d="M28 17l-8 14"/>',
  grok: '<circle cx="23" cy="25" r="16" fill="none" stroke="currentColor" stroke-width="4" stroke-dasharray="78 23" transform="rotate(-17 23 25)"/><path d="M44 3 26 29 16 32Z"/>',
  muse: '<path d="M5 34V14L19 30 28 14V34M35 14V34" stroke="#ee6555" stroke-width="6" fill="none" stroke-linecap="round" stroke-linejoin="round"/>',
};

export const icons = Object.values(iconById);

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
