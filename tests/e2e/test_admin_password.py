"""在临时工作区通过真实 HTTP 入口验证跨版本密码同步。"""
import json
import sqlite3
import tempfile
import threading
import unittest
from contextlib import closing
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

import app
from core import admin_auth
from core.settings_store import SettingsStore, manager_settings_defaults


class AdminPasswordE2E(unittest.TestCase):
    @unittest.skipIf(admin_auth.bcrypt is None, "需要 bcrypt")
    def test_upgrade_and_boundary(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        path = root / "settings.json"
        store = SettingsStore(str(path), manager_settings_defaults("http://127.0.0.1:9"))
        # bcrypt 4.2.1 对合成的 72 字节测试输入生成的固定样本。
        old = "$2b$04$7scihaT/6SThjMrf53N6M.nS3CDEhoxqyn1VmWxMswlpncPIeRGEu"
        cfg = {"username": "admin", "password": "a" * 72}
        path.write_text(json.dumps({"admin_auth": cfg}), encoding="utf-8")
        for key, value in dict(WORKSPACE_DIR=str(root), _SETTINGS_STORE=store, _SETTINGS=store.load(),
                               SETTINGS_PATH=str(path), _RUNTIME_CACHE={}).items():
            self.enterContext(patch.object(app, key, value))
        self.enterContext(patch.object(app, "get_fast_status", return_value={}))
        for key in ("_ADMIN_PROXY", "_GROK_SESSIONS", "_MUSE_SESSIONS"):
            self.enterContext(patch.object(app, key))
        for folder in ("FlowMusic2API", "Grok2API"):
            (root / "Gateway" / folder / "data").mkdir(parents=True)
        fm = self.enterContext(closing(sqlite3.connect(root / "Gateway/FlowMusic2API/data/flowmusic2api.db")))
        fm.executescript("CREATE TABLE admin_config(username, password_hash, updated_at);"
                         "INSERT INTO admin_config VALUES ('admin', '', '');")
        server = self.enterContext(ThreadingHTTPServer(("127.0.0.1", 0), app.ManagerRequestHandler))
        worker = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        worker.start()
        self.addCleanup(worker.join, 2)
        self.addCleanup(server.shutdown)

        def update(password):
            port = server.server_port
            with closing(HTTPConnection("127.0.0.1", port, timeout=8)) as conn:
                conn.request("GET", "/app.js")
                asset = conn.getresponse()
                asset.read()
                cookie = asset.getheader("Set-Cookie").split(";", 1)[0]
                conn.request("POST", "/api/admin-auth", json.dumps({"password": password}),
                             {"Cookie": cookie, "Sec-Fetch-Site": "same-origin",
                              "Content-Type": "application/json", "Origin": f"http://127.0.0.1:{port}"})
                response = conn.getresponse()
                self.assertEqual(response.status, 200)
                return json.load(response)

        before = path.read_bytes()
        target = "字" * 24
        rejected = update(target + "a")
        self.assertFalse(rejected["ok"])
        self.assertIn("72", rejected["message"])
        self.assertEqual(path.read_bytes(), before)
        app._GROK_SESSIONS.invalidate_all.assert_not_called()
        db = self.enterContext(closing(sqlite3.connect(root / "Gateway/Grok2API/data/backend.db")))
        db.executescript("CREATE TABLE admins(id INTEGER PRIMARY KEY, username, password_hash, updated_at);"
                         "CREATE TABLE admin_sessions(admin_id);")
        db.execute("INSERT INTO admins VALUES (1, 'admin', ?, '')", (old,))
        db.commit()
        self.assertTrue(admin_auth.grok_admin_state(str(root), cfg)["synced"])
        self.assertTrue(update(target)["ok"])
        for conn, table in ((fm, "admin_config"), (db, "admins")):
            hashed = conn.execute(f"SELECT password_hash FROM {table}").fetchone()[0].encode()
            self.assertTrue(admin_auth.bcrypt.checkpw(target.encode(), hashed))
            self.assertFalse(admin_auth.bcrypt.checkpw(cfg["password"].encode(), hashed))
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["admin_auth"]["password"], target)
