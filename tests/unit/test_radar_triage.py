import concurrent.futures
import datetime as dt
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from scripts import daily_radar as radar
from scripts import radar_triage as triage


class RadarTriageTests(unittest.TestCase):
    def test_pulls_independent_and_comments_joined(self):
        def fetch(path, token):
            endpoint = path.split("?")[0].split("o/r/")[1]
            return {
                "issues": [{"number": 1, "labels": [{"name": "radar/daily"}]},
                           {"number": 2, "pull_request": {}, "comments": 1}],
                "pulls": [{"number": 2}, {"number": 3}],
                "issues/comments": [{"issue_url": "r/1"}, {"issue_url": "r/3", "body": "反馈"}],
                "pulls/comments": [{"pull_request_url": "r/3", "body": "审查"}],
            }[endpoint]

        with patch.object(radar, "_gh_api_get", fetch):
            result = radar.collect_self_issues("o/r", "radar/daily", radar._utc_now())
        self.assertFalse(result["issues"] or result["errors"])
        self.assertEqual([p["number"] for p in result["prs"]], [2, 3])
        self.assertEqual([c["body_preview"] for c in result["prs"][1]["latest_comments"]], ["反馈", "审查"])

    def test_permissions_and_limits(self):
        with patch.object(radar, "_gh_api_get", side_effect=[
                [{"number": 9}] * 100, PermissionError(), [], TimeoutError()]):
            result = radar.collect_self_issues("o/r", "radar/daily", radar._utc_now(), max_pages=1)
        self.assertEqual(set(result["errors"]), {"issues", "pulls", "pulls/comments"})
        self.assertTrue(result["issues"])
        self.assertTrue(radar.collect_social_feed({"enabled": True}, radar._utc_now())["error"])

    def test_invalid_baseline_release_error(self):
        with patch.object(radar, "_gh_api_get", side_effect=[
                {"status": "diverged", "commits": []}, [], TimeoutError()]):
            up = radar.collect_upstream_repo({"repo": "a/b", "synced_sha": "123"}, radar._utc_now())
        self.assertEqual(up["mode"], "since_fallback")
        self.assertIn("releases", up["error"])
        self.assertIn("compare", up["error"])

    def test_version_evidence_avoids_repeat_release(self):
        up = {"id": "demo", "mode": "compare", "synced_sha": "abcdef0", "ahead_by": 0,
              "commits": [], "changed_files": [], "releases": [{"tag": "v0.2.4"}]}
        snapshot = {"upstreams": [up], "self": {"issues": [], "prs": []}, "social": []}
        services = [{"id": "demo", "folder": "test"}]
        with patch.object(triage, "evidence", return_value={"folder": True, "binary_version": "v0.2.4"}):
            self.assertFalse(triage.triage(snapshot, services, {})["items"])
            up["releases"].append({"tag": "v0.2.5"})
            self.assertEqual(triage.triage(snapshot, services, {})["items"][0]["details"]["releases"], ["v0.2.5"])

    def test_safe_filter(self):
        item = {"changed_files": ["README_EN.md", "frontend/public/sponner/a.png"]}
        self.assertTrue(triage.docs_only(item))
        for changes in ({"changed_files": []}, {"changed_files": ["README.md", "x.py"]},
                        {"commits": [{"high_signal": True}]}, {"truncated_commits": 2}):
            self.assertFalse(triage.docs_only({**item, **changes}))

    def test_stale_and_mismatch(self):
        now = radar._utc_now()
        board = {"generated_at": (now - dt.timedelta(hours=37)).isoformat(), "self_repo": "a/b"}
        live = {"self_repo": "a/b", "self": {"prs": [{"number": 3}]}, "upstreams": [{"id": "x", "repo": "o/x"}]}
        self.assertEqual(len(triage.board_checks(board, live, now)), 3)

    def test_large_report_remains_parseable(self):
        snap = {"generated_at": "now", "lookback_hours": 48, "social": [
            {"enabled": True, "name": "x", "items": [{"title": "字" * 80000, "url": ""}]}]}
        body = radar.render_markdown_report(snap)
        self.assertLessEqual(len(body), radar.MAX_ISSUE_BODY_CHARS)
        self.assertTrue(json.loads(body.rsplit("```json", 1)[1].split("```")[0])["json_truncated"])

    def test_verification_old_history_compat_and_records_preserved(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "radar-history.json"
            original_records = {
                "prs/5": {
                    "fingerprint": "abc1234567890def12345678",
                    "comment_at": "2026-12-20T00:00:00+00:00",
                    "state": "deferred",
                    "decisions": [["2026-12-21T00:00:00+00:00", "deferred", "abc1234567890def12345678"]],
                }
            }
            state.write_text(json.dumps({"records": original_records}), encoding="utf-8")

            res = subprocess.run(
                [
                    sys.executable, "-m", "scripts.radar_triage",
                    "--state", str(state),
                    "--verify", "aistudio2api", "af8df1b", "tts", "verify",
                    "--evidence", "TTS 源码已固定编译",
                    "--pending", "实听待验",
                ],
                cwd=triage.ROOT, capture_output=True, text=True, check=True,
            )
            self.assertEqual(res.returncode, 0)
            saved = json.loads(state.read_text(encoding="utf-8"))
            self.assertEqual(saved["records"], original_records)
            self.assertIn("verify/aistudio2api/tts", saved["verifications"])

            # --set 仍只操作 records 且不破坏 verifications
            subprocess.run(
                [sys.executable, "-m", "scripts.radar_triage", "--state", str(state), "--set", "prs/5", "urgent"],
                cwd=triage.ROOT, capture_output=True, text=True, check=True,
            )
            listed = json.loads(subprocess.check_output(
                [sys.executable, "-m", "scripts.radar_triage", "--state", str(state), "--list"],
                cwd=triage.ROOT, encoding="utf-8",
            ))
            self.assertEqual(listed["records"]["prs/5"]["state"], "urgent")
            self.assertEqual(len(listed["records"]["prs/5"]["decisions"]), 2)
            self.assertIn("verify/aistudio2api/tts", listed["verifications"])

    def test_verification_idempotent(self):
        history = {"records": {}}
        vid1, changed1 = triage.set_verification(
            history, "muse2api", "0ac3e59", "plugin-and-ffmpeg", "verify",
            evidence_text="离线通过", pending_checks=["实机验收"],
        )
        first_snapshot = json.loads(json.dumps(history))
        vid2, changed2 = triage.set_verification(
            history, "muse2api", "0ac3e59", "plugin-and-ffmpeg", "verify",
            evidence_text="离线通过", pending_checks=["实机验收", "实机验收"],
        )
        self.assertEqual(vid1, vid2)
        self.assertTrue(changed1)
        self.assertFalse(changed2)
        self.assertEqual(history, first_snapshot)

    def test_verification_no_candidates_still_shows_and_verified_silences_and_console_excluded(self):
        history = {"records": {}}
        triage.set_verification(
            history, "grok2api", "83e5579c6b637245744b6f9ba9ed7639925c7111", "web-build", "verify",  # gitleaks:allow
            evidence_text="空账号便携包启动和会话通过", pending_checks=["Web/Build 真实权限待验"],
        )
        triage.set_verification(
            history, "grok2api", "83e5579", "console", "excluded",
            evidence_text="Console 用户明确排除",
        )
        up = {
            "id": "grok2api", "mode": "compare",
            "synced_sha": "83e5579c6b637245744b6f9ba9ed7639925c7111",
            "ahead_by": 0, "commits": [], "changed_files": [], "releases": [],
        }
        snapshot = {"upstreams": [up], "self": {"issues": [], "prs": []}, "social": []}
        services = [{"id": "grok2api", "folder": "gateways/Grok2API"}]
        with patch.object(triage, "evidence", return_value={"folder": True}):
            report = triage.triage(snapshot, services, history, show_all=False)
            self.assertEqual([i["id"] for i in report["items"]], ["verify/grok2api/web-build"])
            self.assertEqual(report["items"][0]["state"], "verify")
            self.assertEqual(report["items"][0]["details"]["pending_checks"], ["Web/Build 真实权限待验"])
            self.assertEqual(report["gateways"]["grok2api"]["excluded_capabilities"], ["console"])

            # show_all 也不让 Console 出现在待办
            report_all = triage.triage(snapshot, services, history, show_all=True)
            self.assertEqual([i["id"] for i in report_all["items"]], ["verify/grok2api/web-build"])

            # 标为 verified 后不再提醒
            triage.set_verification(
                history, "grok2api", "83e5579c6b637245744b6f9ba9ed7639925c7111", "web-build", "verified",  # gitleaks:allow
                evidence_text="Web/Build 实机通过",
            )
            report_done = triage.triage(snapshot, services, history, show_all=False)
            self.assertEqual(report_done["items"], [])
            self.assertEqual(report_done["gateways"]["grok2api"]["verified_capabilities"], ["web-build"])

    def test_verification_dedups_with_upstream_candidate(self):
        history = {"records": {}}
        triage.set_verification(
            history, "muse2api", "0ac3e59", "plugin-and-ffmpeg", "verify",
            evidence_text="离线通过", pending_checks=["实机验收"],
        )
        up = {
            "id": "muse2api", "mode": "compare", "synced_sha": "0ac3e59", "ahead_by": 1,
            "commits": [{"sha": "1111111", "high_signal": False}],
            "changed_files": ["app.py"], "releases": [],
        }
        snapshot = {"upstreams": [up], "self": {"issues": [], "prs": []}, "social": []}
        services = [{"id": "muse2api", "folder": "gateways/muse2api"}]
        with patch.object(triage, "evidence", return_value={"folder": True}):
            report = triage.triage(snapshot, services, history)
        self.assertEqual([i["id"] for i in report["items"]], ["upstream/muse2api"])
        self.assertEqual(len(report["items"][0]["details"]["verifications"]), 1)
        self.assertEqual(report["items"][0]["details"]["verifications"][0]["capability"], "plugin-and-ffmpeg")
        self.assertNotIn("verify/muse2api/plugin-and-ffmpeg", history["records"])

    def test_verification_invalidated_on_baseline_change(self):
        history = {"records": {}}
        triage.set_verification(
            history, "flowmusic2api", "5cbfe19", "session-renewal", "verify",
            evidence_text="离线通过", pending_checks=["真实续期待验"],
        )
        triage.set_verification(
            history, "aistudio2api", "af8df1b", "tts", "verified",
            evidence_text="旧基线已验",
        )
        snapshot = {
            "upstreams": [
                {"id": "flowmusic2api", "mode": "compare", "synced_sha": "9999999",
                 "ahead_by": 0, "commits": [], "changed_files": [], "releases": []},
                {"id": "aistudio2api", "mode": "compare", "synced_sha": "8888888",
                 "ahead_by": 0, "commits": [], "changed_files": [], "releases": []},
            ],
            "self": {"issues": [], "prs": []},
            "social": [],
        }
        services = [
            {"id": "flowmusic2api", "folder": "gateways/FlowMusic2API"},
            {"id": "aistudio2api", "folder": "gateways/AIStudio2API"},
        ]
        with patch.object(triage, "evidence", return_value={"folder": True}):
            report = triage.triage(snapshot, services, history)
        self.assertEqual(report["items"], [])
        self.assertNotIn("verified_capabilities", report["gateways"]["aistudio2api"])
        self.assertEqual(len(report["warnings"]), 2)
        self.assertTrue(all("旧结论已失效" in w for w in report["warnings"]))

    def test_verification_concurrent_atomic_save(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "radar-history.json"
            state.write_text(json.dumps({"records": {}}), encoding="utf-8")

            def worker(idx):
                subprocess.run(
                    [
                        sys.executable, "-m", "scripts.radar_triage",
                        "--state", str(state),
                        "--verify", f"gw{idx}", f"abc000{idx}", f"cap{idx}", "verify",
                        "--evidence", f"ev-{idx}",
                        "--pending", f"pend-{idx}",
                    ],
                    cwd=triage.ROOT, capture_output=True, text=True, check=True,
                )

            with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                list(pool.map(worker, range(4)))

            saved = json.loads(state.read_text(encoding="utf-8"))
            self.assertEqual(len(saved["verifications"]), 4)
            for idx in range(4):
                self.assertIn(f"verify/gw{idx}/cap{idx}", saved["verifications"])
            self.assertFalse(state.with_name(state.name + ".lock").exists())

    def test_cli_record_preserves_verifications_and_outputs_pending(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp) / "radar-history.json"
            snap_path = Path(tmp) / "snap.json"
            now = radar._utc_now().isoformat()
            snap = {
                "generated_at": now,
                "self_repo": "chinbor/PrismGate",
                "upstreams": [
                    {"id": "aistudio2api", "repo": "Mag1cFall/AIStudio2API", "branch": "main",
                     "mode": "compare", "synced_sha": "af8df1b", "ahead_by": 0,
                     "commits": [], "changed_files": [], "releases": []},
                ],
                "self": {"issues": [], "prs": []},
                "social": [],
            }
            snap_path.write_text(json.dumps(snap), encoding="utf-8")
            subprocess.run(
                [
                    sys.executable, "-m", "scripts.radar_triage",
                    "--state", str(state),
                    "--verify", "aistudio2api", "af8df1b", "tts", "verify",
                    "--evidence", "TTS 编译通过",
                    "--pending", "实听待验",
                ],
                cwd=triage.ROOT, capture_output=True, text=True, check=True,
            )
            out = subprocess.check_output(
                [
                    sys.executable, "-m", "scripts.radar_triage",
                    "--state", str(state),
                    "--snapshot", str(snap_path),
                    "--record",
                ],
                cwd=triage.ROOT, encoding="utf-8",
            )
            report = json.loads(out)
            self.assertEqual([i["id"] for i in report["items"]], ["verify/aistudio2api/tts"])
            saved = json.loads(state.read_text(encoding="utf-8"))
            self.assertIn("verify/aistudio2api/tts", saved["verifications"])
