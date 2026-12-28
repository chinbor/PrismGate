"""校验仓库内主流 AI Agent 入口与核心架构文档的对齐情况。"""
from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]


class AgentGuideTests(unittest.TestCase):
    def test_direct_imports(self):
        self.assertTrue((ROOT / "AGENTS.md").is_file())
        self.assertTrue((ROOT / "README.md").is_file())
        self.assertTrue((ROOT / "docs/architecture.md").is_file())
        for name in ("CLAUDE.md", "GEMINI.md"):
            with self.subTest(name=name):
                self.assertIn("@AGENTS.md", (ROOT / name).read_text(encoding="utf8").splitlines())

    def test_project_rules_resolve_to_root_guide(self):
        for name in (".github/copilot-instructions.md",):
            with self.subTest(name=name):
                path = ROOT / name
                links = re.findall(r"\[AGENTS\.md\]\(([^)]+)\)", path.read_text(encoding="utf8"))
                self.assertEqual([(path.parent / link).resolve() for link in links], [ROOT / "AGENTS.md"])
