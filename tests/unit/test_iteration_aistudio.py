import json
from pathlib import Path
import re
import unittest


class AIStudioReleaseTests(unittest.TestCase):
    def test_windows_source_matches_radar_and_verifies_native_libraries(self):
        root = Path(__file__).resolve().parents[2]
        workflow = (root / ".github/workflows/release-windows.yml").read_text(encoding="utf-8-sig")
        block = workflow.split("- name: Build AIStudio2API from pinned source", 1)[1].split("- name:", 1)[0]
        cfg = json.loads((root / "config/radar-sources.json").read_text(encoding="utf-8-sig"))
        row = next(item for item in cfg["upstream_repos"] if item["id"] == "aistudio2api")
        revision = re.search(r'\$revision = "([0-9a-f]{40})"', block).group(1)
        self.assertTrue(revision.startswith(row["synced_sha"]))
        self.assertNotIn("/releases/latest", workflow)
        self.assertIn(f'https://github.com/{row["repo"]}.git $revision', block)
        self.assertEqual(len(re.findall(r'Expand-VerifiedArchive "https://[^"]+" "[0-9a-f]{64}"', block)), 3)
        for command in ("npm ci", "npm run build", "go build -mod=readonly", "go version -m", "vcs.revision=$revision"):
            self.assertIn(command, block)
        self.assertIn("if: startsWith(github.ref, 'refs/tags/v')", workflow)
