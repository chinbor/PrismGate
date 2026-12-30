import { readFile, writeFile } from 'node:fs/promises';

const config = JSON.parse(await readFile(new URL('../config/radar-sources.json', import.meta.url), 'utf8'));
const hours = Number(process.env.INPUT_HOURS || config.lookback_hours);
if (!Number.isInteger(hours) || hours < 1 || hours > 8760) throw Error('巡检时间范围无效');
const since = new Date(Date.now() - hours * 3600000).toISOString();
const token = process.env.GITHUB_TOKEN;
async function github(path, method = 'GET', data) {
  const response = await fetch('https://api.github.com/repos/' + path, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: JSON.stringify(data),
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw Error('GitHub HTTP ' + response.status);
  return response.json();
}
async function upstream(item) {
  const { name, repo, branch, synced_sha } = item;
  try {
    const commits = await github(
      repo + '/commits?' + new URLSearchParams({ since, sha: branch, per_page: '100' }),
    );
    const comparison = synced_sha
      ? await github(repo + '/compare/' + synced_sha + '...' + encodeURIComponent(branch))
      : null;
    const files =
      comparison?.files
        ?.map((f) => f.filename)
        .filter((f) => item.watch_paths?.some((p) => f.startsWith(p))) || [];
    return {
      name,
      repo,
      ahead: comparison?.ahead_by,
      files,
      commits: commits.map((c) => ({ sha: c.sha, url: c.html_url, title: c.commit.message.split('\n')[0] })),
    };
  } catch (e) {
    return { name, repo, error: e.message };
  }
}
async function feed(item) {
  if (!item.enabled || !item.url) return { name: item.name, enabled: false };
  try {
    const url = new URL(item.url);
    if (url.protocol !== 'https:') throw Error('仅允许 HTTPS 订阅');
    const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw Error('HTTP ' + r.status);
    const text = await r.text();
    const titles =
      item.type === 'json_feed'
        ? (JSON.parse(text).items || []).map((i) => i.title)
        : [...text.matchAll(/<title[^>]*>(.*?)<\/title>/gis)].slice(1).map((m) => m[1]);
    return {
      name: item.name,
      enabled: true,
      titles: titles
        .filter(
          (t) =>
            t &&
            (!item.keywords?.length || item.keywords.some((k) => t.toLowerCase().includes(k.toLowerCase()))),
        )
        .slice(0, 30),
    };
  } catch {
    return { name: item.name, error: '无法读取订阅' };
  }
}
const repo = config.self_repo;
const upstreams = await Promise.all(config.upstream_repos.map(upstream));
const social = await Promise.all(config.social_feeds.map(feed));
const issues = await github(
  repo + '/issues?' + new URLSearchParams({ since, state: 'all', per_page: '100' }),
);
const self = issues
  .filter((i) => i.title !== config.board_title)
  .map((i) => ({ number: i.number, title: i.title, state: i.state, url: i.html_url }));
const snapshot = {
  generated_at: new Date().toISOString(),
  lookback_hours: hours,
  self_repo: repo,
  upstreams,
  self,
  social,
};
const clean = (s) =>
  String(s)
    .replace(/[<>@\r\n]/g, ' ')
    .slice(0, 160);
const lines = ['# ' + config.board_title, '', snapshot.generated_at + ' · 最近 ' + hours + ' 小时', ''];
for (const r of upstreams) {
  lines.push(
    '## ' + r.name,
    r.error || '新增提交 ' + r.commits.length + '，与基线相差 ' + (r.ahead ?? '未知') + ' 个提交',
  );
  for (const c of r.commits?.slice(0, 10) || [])
    lines.push('- [' + c.sha.slice(0, 7) + '](' + c.url + ') ' + clean(c.title));
}
lines.push('## Issues 与合并请求', ...self.map((i) => '- #' + i.number + ' ' + clean(i.title)));
for (const f of social)
  if (f.enabled || f.error) lines.push('## ' + f.name, f.error || f.titles.map(clean).join('\n'));
const body = lines.join('\n').slice(0, 60000);
await writeFile('radar-report.md', body);
await writeFile('radar-snapshot.json', JSON.stringify(snapshot, null, 2));
if (process.argv.includes('--upsert-issue')) {
  if (!token || process.env.GITHUB_REPOSITORY !== repo) throw Error('仓库不匹配或缺少授权');
  const existing = await github(
    repo + '/issues?' + new URLSearchParams({ labels: config.board_label, per_page: '100' }),
  );
  const board = existing.find((i) => !i.pull_request && i.title === config.board_title);
  if (board) await github(repo + '/issues/' + board.number, 'PATCH', { body });
  else
    await github(repo + '/issues', 'POST', { title: config.board_title, labels: [config.board_label], body });
}
