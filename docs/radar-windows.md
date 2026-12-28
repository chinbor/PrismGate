# Windows 日报补跑

在 PrismGate 根目录用当前登录账号运行以下 PowerShell 命令。先确认 T3 桌面版已安装 CLI，且当前用户可运行 Python、Git 与已登录的 gh。将占位符替换为每日巡检绑定的 T3 线程 ID。

```powershell
./scripts/install-radar-windows.ps1 -Thread '<T3 线程 ID>'
Get-ScheduledTaskInfo -TaskName PrismGate-Radar-Recovery
```

安装脚本只创建新任务，不覆盖同名任务。任务使用当前用户的交互登录会话和安装时解析出的 pythonw.exe，不保存密码。仓库移动、切换绑定或 Python 路径变更时，先核对任务操作，再用 Unregister-ScheduledTask -TaskName PrismGate-Radar-Recovery 移除后重新安装。

台北时间每天 12:25 至 23:55 每半小时检查一次，登录后延时一分钟也检查。12:25 前仅核对已有回执，跨日不补发昨天的日报。电脑关机或未登录时无法执行。任务在请求模型前核对共享日报状态，发送后等待至少 30 分钟才再次尝试。T3 收到请求后仍由 scripts.radar_daily 领取并确认执行权。

在 git rev-parse --git-common-dir 指向的目录查看 radar-windows.log。early、busy、done 分别表示过早、已领取、已完成。occupied 表示目标不可接收消息，sent 表示已提交给 T3，queued 表示等待上次提交。只有 done 表示日报已确认。offline 表示 CLI 不可用或投递失败，恢复后再检查，不生成离线快照。

## 仅聊天投递

每天直接发一条消息，首行为「## YYYY-MM-DD 每日迭代清单」，分为「可自动处理」和「需要你判断」。不另存正文、草稿、附件或离线快照。聊天消息遵循 T3 自身的历史记录设置。

Webhook 与 Windows 使用同一入口。根据日期、执行 ID 和聊天中的助手消息标题确认送达。去重和任务调度仅使用运行状态、任务指纹与决策信息。确认后清除临时执行关联。失败后在执行权过期且消息历史可核实时重新采集，不从本地重发原文。历史不足则暂停补发。总调度由 --dispatcher 指定，日报线程不派单。
