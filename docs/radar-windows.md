# Windows 日报补跑

在 PrismGate 根目录用当前登录账号运行以下 PowerShell 命令。先确认 T3 桌面版已安装 CLI，且当前用户可运行 Python、Git 与已登录的 gh。将占位符替换为每日巡检绑定的 T3 线程 ID。

```powershell
./scripts/install-radar-windows.ps1 -Thread '<T3 线程 ID>'
Get-ScheduledTaskInfo -TaskName PrismGate-Radar-Recovery
```

安装脚本只创建新任务，不覆盖同名任务。任务使用当前用户的交互登录会话和安装时解析出的 pythonw.exe，不保存密码。仓库移动、切换绑定或 Python 路径变更时，先核对任务操作，再用 Unregister-ScheduledTask -TaskName PrismGate-Radar-Recovery 移除后重新安装。

台北时间每天 12:25 至 23:55 每半小时检查一次，登录后延时一分钟也检查。12:25 前跳过，跨日不补发昨天的日报。电脑关机或未登录时无法执行。任务只读取共享日报状态，发送后等待至少 30 分钟才再次尝试。T3 收到请求后仍由 scripts.radar_daily 领取并确认执行权。

在 git rev-parse --git-common-dir 指向的目录查看 radar-windows.log。early、busy、done 分别表示过早、已领取、已完成。occupied 表示目标不可接收消息，sent 表示已提交给 T3，queued 表示等待上次提交。只有 done 表示日报已确认。offline 表示 CLI 不可用或发送失败，已保留 radar-offline-日期.json 供本机核对，恢复后重新采集最新信息。error- 开头表示检查或采集失败。日志和快照仅供本机使用，不随包发布。
