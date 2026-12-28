"""离线桌面验收。使用真实管道、任务库及子密钥，禁止访问产品和历史数据。"""
import os

if os.environ.get("NODE_ENV") != "test":
    raise SystemExit(1)

import worker

worker.ARCHIVE = worker.HOME / "absent.db"
worker.running = lambda s: s["id"] == "flow2api" or (
    s["id"] == "vids2api" and not (worker.HOME / "offline").exists()
)
worker.model_catalog.list_service_models = lambda sid, *_: {
    "models": [{"id": "fixture" * 30 if sid == "flow2api" else "vid", "category": "video"}]
}
worker.accounts = lambda sid,*args: [] if sid=="flow2api" else [{"id":"fixture","label":"test"}]
worker.engine.proxy_chat_completions = lambda body, *_: (
    {"stream_iter": lambda: iter([b"data: [DONE]\n\n"])}
    if body.get("stream") else {"status": 200, "body": {"model": body["model"]}}
)
worker.engine.images_generations = worker.engine.create_task = lambda *_args, **_kwargs: {"status": 403, "body": {}}
worker.subprocess.Popen = lambda *_args, **_kwargs: None
worker.engine.list_tasks = lambda **kw: [dict(id='interrupted', status='failed', kind='video',
    model='muse', created_at=123, error='网关管理器已重启，任务中断：执行中断，上游结果未知')]
worker.serve()
