import base64
import hashlib
import io
import json
from pathlib import Path
import tarfile
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from core import plugin_registry as plugins


EXAMPLE = Path(__file__).resolve().parents[2] / "config/plugin-examples/flow-video"
PACKAGE = (EXAMPLE / "package.json").read_bytes()
MANIFEST = (EXAMPLE / "prism-plugin.json").read_bytes()


class PluginTests(unittest.TestCase):
    def test_bundled_catalog_and_example(self):
        path = Path(__file__).resolve().parents[2] / "config/plugin-market.json"
        plugins.community_entries(json.loads(path.read_bytes()))
        self.assertEqual(plugins.preview({"kind": "example"})["id"], "flow-video")

    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.store = plugins.Registry(tmp.name)

    def preview(self, version="1.0.0"):
        return self.store.handle(dict(action="preview", kind="folder",
                                      package=PACKAGE.decode().replace("1.0.0", version),
                                      manifest=MANIFEST.decode().replace("1.0.0", version)))

    def test_snapshot_and_rollback(self):
        first = self.preview()
        self.store.handle(dict(action="install", token=first["token"]))
        with self.assertRaises(ValueError):
            self.store.handle(dict(action="install", token=first["token"]))
        self.store.handle(dict(action="install", token=self.preview("1.1.0")["token"]))
        store = plugins.Registry(self.store.path.parent)
        self.assertEqual(store.catalog([])["installed"][0]["current"]["version"], "1.1.0")
        for action in ("rollback", "toggle"):
            store.handle(dict(id="flow-video", action=action))
        row = store.catalog([])["installed"][0]
        self.assertEqual(row["current"], first["candidate"])
        self.assertFalse(row["enabled"])
        store.handle(dict(action="uninstall", id="flow-video"))
        self.assertFalse(store.catalog([])["installed"])

    def test_reject_unknown_or_executable(self):
        for change in [{"entry": "index.js"}, {"id": "flow"}, {"adapter": "other"},
                       {"capabilities": ["other"]}, {"version": "2.0.0"}, {"protocolVersion": True}]:
            with self.subTest(change=change), self.assertRaises(ValueError):
                plugins.parse_package(PACKAGE, json.dumps(dict(json.loads(MANIFEST), **change)).encode())

    @patch.object(plugins, "fetch")
    def test_github_locked_to_sha(self, fetch):
        sha = "a" * 40
        fetch.side_effect = [json.dumps({"sha": sha}), PACKAGE, MANIFEST]
        item = plugins.github("https://github.com/example/repo.git#main")
        self.assertEqual(item["commit"], sha)
        self.assertIn("/example/repo/" + sha + "/", fetch.call_args.args[0])
        for url in ("http://localhost", "https://github.com/../repo", "https://user@github.com/org/test"):
            with self.assertRaises(ValueError):
                plugins.github(url)

    @patch.object(plugins, "fetch")
    def test_npm_checks_archive(self, fetch):
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            for name, content in [("package.json", PACKAGE), ("prism-plugin.json", MANIFEST)]:
                info = tarfile.TarInfo("package/" + name)
                info.size = len(content)
                tar.addfile(info, io.BytesIO(content))
        data = buf.getvalue()
        meta = json.loads(PACKAGE)
        meta["dist"] = {
            "tarball": "https://registry.npmjs.org/@example/prismgate-flow-video/-/prismgate-flow-video-1.0.0.tgz",
            "integrity": "sha512-" + base64.b64encode(hashlib.sha512(data).digest()).decode(),
        }
        fetch.side_effect = [json.dumps(meta), data, json.dumps(meta), data + b"x"]
        self.assertEqual(plugins.npm(meta["name"])["adapter"], "flow")
        with self.assertRaisesRegex(ValueError, "完整性"):
            plugins.npm(meta["name"])

    @patch.object(plugins, "fetch")
    def test_market_sources(self, fetch):
        fetch.side_effect = ['{"items":[{"full_name":"project/demo"}]}',
                             '{"schemaVersion":1,"plugins":[{"kind":"npm","spec":"flow-demo@1.0.0"}]}',
                             '{"schemaVersion":1,"plugins":[{"kind":"npm","spec":"flow-demo@latest"}]}']
        self.assertEqual(plugins.discover("topic")[0]["spec"], "https://github.com/project/demo")
        self.assertEqual(plugins.discover("community")[0]["kind"], "npm")
        with self.assertRaises(ValueError):
            plugins.discover("community")
