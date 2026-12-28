"""以临时目录和本机端口验证真实控制台，不请求任何外部来源。"""
from http.server import ThreadingHTTPServer
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch

from playwright.sync_api import sync_playwright, expect
import app
from core.plugin_registry import Registry


class PluginMarketTests(unittest.TestCase):
    def test_install_and_filter(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(app, "PLUGIN_REGISTRY", Registry(tmp)), \
                ThreadingHTTPServer(("127.0.0.1", 0), app.ManagerRequestHandler) as server, \
                sync_playwright() as pw:
            worker = threading.Thread(target=server.serve_forever, daemon=True)
            worker.start()
            try:
                browser = pw.chromium.launch(channel="msedge", headless=True)
                page = browser.new_page()
                page.set_default_timeout(5000)
                errors = []
                page.on("pageerror", lambda e: errors.append(str(e)))
                origin = f"http://127.0.0.1:{server.server_port}"

                def isolate(route):
                    url = route.request.url
                    if not url.startswith(origin + "/"):
                        route.abort()
                    elif "/api/models" in url:
                        route.fulfill(json={"models": [{"id": "test-image", "category": "image"},
                                                       {"id": "test-video", "category": "video"}]})
                    elif "/api/" in url and "/api/plugins" not in url:
                        route.fulfill(json={"services": [], "ok": True})
                    else:
                        route.continue_()

                page.route("**/*", isolate)
                page.goto(origin + "/#plugins")

                def click(text):
                    page.get_by_role("button", name=text, exact=True).click()

                click("插件市场")
                page.get_by_text("Flow 视频", exact=True).click()
                expect(page.get_by_role("button", name="确认安装")).to_be_visible()
                click("取消")
                click("GitHub 发现")
                with patch("core.plugin_registry.fetch", return_value='{"items":[{"full_name":"demo/project"}]}'):
                    click("同步")
                    expect(page.get_by_text("https://github.com/demo/project")).to_be_visible()
                with patch("core.plugin_registry.fetch", side_effect=ValueError("测试断网")):
                    click("同步")
                    expect(page.get_by_text("测试断网")).to_be_visible()
                    click("关闭")
                    expect(page.get_by_text("https://github.com/demo/project")).to_be_visible()
                click("＋ 安装插件")
                click("本地文件夹")
                page.locator("#folder").set_input_files(Path(app.MANAGER_DIR) / "config/plugin-examples/flow-video")
                click("预览安装")
                click("确认安装")
                page.get_by_text("Flow 视频 · 1.0.0").click()
                click("停用")
                click("启用")
                click("查看模型")
                expect(page.locator("#testModelSelect option")).to_have_count(1)
                expect(page.locator("#testModelSelect")).to_have_value("test-video")
                page.reload()
                page.get_by_text("Flow 视频 · 1.0.0").click()
                click("卸载")
                click("确认卸载")
                expect(page.get_by_text("Flow 视频 · 1.0.0")).to_have_count(0)
                browser.close()
                self.assertEqual(errors, [])
            finally:
                server.shutdown()
                worker.join()
