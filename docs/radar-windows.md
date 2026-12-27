# Windows 日报补跑

在 PrismGate 根目录用当前登录账号运行以下 PowerShell 命令。先确认 T3 桌面版已安装 CLI，且当前用户可运行 Python、Git 与已登录的 gh。将占位符替换为每日巡检绑定的 T3 线程 ID。

```powershell
./scripts/install-radar-windows.ps1 -Thread '<T3 线程 ID>'
Get-ScheduledTaskInfo -TaskName PrismGate-Radar-Recovery
```

安装脚本只创建新任务，不覆盖同名任务。任务使用当前用户的交互登录会话和安装时解析出的 pythonw.exe，不保存密码。仓库移动、切换绑定或 Python 路径变更时，先核对任务操作，再用 Unregister-ScheduledTask -TaskName PrismGate-Radar-Recovery 移除后重新安装。

台北时间每天 12:25 至 23:55 每半小时检查一次，登录后延时一分钟也检查。12:25 前仅核对已有回执，跨日不补发昨天的日报。电脑关机或未登录时无法执行。任务在请求模型前核对共享日报状态，发送后等待至少 30 分钟才再次尝试。T3 收到请求后仍由 scripts.radar_daily 领取并确认执行权。

在 git rev-parse --git-common-dir 指向的目录查看 radar-windows.log。early、busy、done 分别表示过早、已领取、已完成。occupied 表示目标不可接收消息，sent 表示已提交给 T3，queued 表示等待上次提交。只有 done 表示日报已确认。offline 表示 CLI 不可用或发送失败，已保留 radar-offline-日期.json 供本机核对，恢复后重新采集最新信息。error- 开头表示检查或采集失败。日志和快照仅供本机使用，不随包发布。

## 生成与发送确认

本机停用 12:15 的 T3 定时兜底，保留 Webhook 和 Windows 任务。Webhook 通过 body.run_id 去重，并按 body.repo 合并 300 秒内的投递。不同运行编号仍可能唤醒模型。两条路径都使用 python -m scripts.radar_daily --thread <绑定线程ID>，遇到 done 或 busy 静默结束。

- ready 时将最终 Markdown 正文以 UTF-8 从标准输入交给同一命令的 --prepare <owner>，只原样回复成功返回的正文和末行日报编号。
- radar-daily.sqlite3 的 outbox 表仅在待确认期间暂存正文，记录编号、生成时间 generated、最近发送尝试 attempted 和确认时间 confirmed。Windows 或下次入口回查最近 100 条 T3 消息，匹配助手消息编号或原运行的完整正文后，在同一事务中清空正文、记录确认时间并将 runs.done 置为 1。确认表示消息在 T3 中可见，不表示用户已读。旧版已完成记录保留。
- 正文已保存但缺少回执时，等待 30 分钟。确认历史范围足够后，resend 仅使用 --resend <新 owner> 取回原文，不重新采集或撰写。历史范围不足或查询失败时 Windows 记录 unconfirmed，暂停补发以防重复。此时人工核对 T3 消息和日志。不要用 --finish 提前确认正式日报。
- 切换绑定时同步更新 Webhook 提示词中的线程 ID 和 Windows 任务参数。所有状态保留在 Git 公共目录，避免对外分享正文和执行凭证。
