# -*- coding: utf-8 -*-
"""便携包首次启动冒烟的宿主静态与模拟测试。

只用临时假进程和随机回环端口。不启动成品，不碰真实服务、项目或账号。
模拟通过不等于 GitHub Windows runner 上的真实首启已经验证。
"""
from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile
from pathlib import Path
from unittest.mock import Mock, patch

from tests.integration import portable_firstboot_check as firstboot

ROOT = Path(__file__).resolve().parents[2]
WORKFLOW = ROOT / ".github" / "workflows" / "release-windows.yml"
GROK_CHECK = ROOT / "tests" / "integration" / "grok_package_check.py"
SCRIPT = ROOT / "tests" / "integration" / "portable_firstboot_check.py"


def _free_loopback_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return int(sock.getsockname()[1])


class PortableFirstbootCheckTests(unittest.TestCase):
    def test_existing_release_checks_do_not_start_packaged_manager(self):
        workflow = WORKFLOW.read_text(encoding="utf-8")
        grok = GROK_CHECK.read_text(encoding="utf-8")
        self.assertIn("tests.integration.grok_package_check", workflow)
        self.assertNotIn("PrismGate.exe", grok)
        self.assertNotIn("--no-window", grok)
        self.assertIn("verify_archive", grok)

    def test_workflow_runs_firstboot_after_zip_checks_and_before_upload(self):
        workflow = WORKFLOW.read_text(encoding="utf-8")
        source = SCRIPT.read_text(encoding="utf-8")
        self.assertIn("tests.integration.portable_firstboot_check", workflow)
        self.assertIn("--mode no-window", workflow)
        self.assertNotIn("--mode desktop", workflow)
        self.assertIn('[str(exe), "--no-window"]', source)
        self.assertNotIn("PRISMGATE_CI_FIRSTBOOT", source)
        stages = [
            "scripts/windows_portable_bundle.py pack-zip",
            "scripts/windows_portable_bundle.py check-zip",
            "tests.integration.grok_package_check",
            "tests.integration.portable_firstboot_check",
            "actions/upload-artifact",
        ]
        positions = [workflow.index(stage) for stage in stages]
        self.assertEqual(positions, sorted(positions))
        self.assertIn("if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }", workflow)

    def test_host_refuses_to_start_packaged_manager(self):
        with self.assertRaisesRegex(firstboot.FirstbootError, "拒绝在非 CI 环境"):
            firstboot.refuse_host_unless_ci({})
        with self.assertRaisesRegex(firstboot.FirstbootError, "拒绝在非 CI 环境"):
            firstboot.refuse_host_unless_ci({"PRISMGATE_CI_FIRSTBOOT": "1"})
        firstboot.refuse_host_unless_ci({"GITHUB_ACTIONS": "true"})

    def test_desktop_mode_is_rejected_as_uncovered(self):
        with patch.object(firstboot, "refuse_host_unless_ci"), patch.object(
            firstboot, "assert_ports_free"
        ):
            with self.assertRaisesRegex(firstboot.FirstbootError, "真实桌面首启不在本 CI 冒烟范围"):
                firstboot.run_firstboot(Path("missing.zip"), mode="desktop")

    def test_listen_table_sees_non_accepting_listener(self):
        port = _free_loopback_port()
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.bind(("127.0.0.1", port))
        server.listen(1)
        clients: list[socket.socket] = []
        try:
            for _ in range(12):
                client = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                client.settimeout(0.05)
                try:
                    client.connect(("127.0.0.1", port))
                    clients.append(client)
                except OSError:
                    client.close()
                    break
            pid = firstboot.listening_pid(port)
            self.assertEqual(pid, os.getpid())
            with self.assertRaisesRegex(firstboot.FirstbootError, "启动前端口已被占用"):
                firstboot.assert_ports_free((port,))
        finally:
            for client in clients:
                client.close()
            server.close()

    def test_listen_query_failure_is_explicit(self):
        with patch.object(firstboot, "query_listen_table", side_effect=firstboot.ListenQueryError("boom")):
            with self.assertRaises(firstboot.ListenQueryError):
                firstboot.listening_pid(12345)
            with self.assertRaises(firstboot.ListenQueryError):
                firstboot.assert_ports_free((12345,))

    def test_gateway_port_precheck_fails_before_start(self):
        with patch.object(firstboot, "refuse_host_unless_ci"), patch.object(
            firstboot, "query_listen_table", return_value={8009: [99]}
        ):
            with self.assertRaisesRegex(firstboot.FirstbootError, "启动前端口已被占用: 8009"):
                firstboot.run_firstboot(Path("missing.zip"), mode="no-window")

    def test_seed_blank_settings_stops_gateways_and_watchdog(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = firstboot.seed_blank_settings(Path(tmp))
            data = json.loads(path.read_text(encoding="utf-8"))
        self.assertFalse(data["watchdog_enabled"])
        self.assertEqual(sorted(data["user_stopped_services"]), sorted(firstboot.GATEWAY_IDS))
        self.assertEqual(data["v1_api_key"], "")

    def test_extract_rejects_dotdot_and_requires_manager_exe(self):
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "bad.zip"
            with zipfile.ZipFile(bad, "w") as zf:
                zf.writestr("../outside.txt", "nope")
            with self.assertRaisesRegex(firstboot.FirstbootError, "ZIP"):
                firstboot.extract_zip(bad, Path(tmp) / "extract-bad")
            empty = Path(tmp) / "empty.zip"
            with zipfile.ZipFile(empty, "w") as zf:
                zf.writestr("README.md", "x")
            with self.assertRaisesRegex(firstboot.FirstbootError, "缺少 PrismGate.exe"):
                firstboot.extract_zip(empty, Path(tmp) / "extract-empty")

    def test_failure_diagnostics_never_echo_log_or_response_text(self):
        unique = {
            "UNIQUE_SECRET_AAA",
            "UNIQUE_PASS_BBB",
            "UNIQUE_SESSION_CCC",
            "UNIQUE_TICKET_DDD",
            "UNIQUE_CRED_EEE",
            "UNIQUE_BARE_FFF_no_key",
        }
        log = "\n".join(
            [
                "error: secret=UNIQUE_SECRET_AAA",
                "passwd=UNIQUE_PASS_BBB",
                "fail: session=UNIQUE_SESSION_CCC",
                "support ticket secret=UNIQUE_TICKET_DDD",
                "report dump credential=UNIQUE_CRED_EEE",
                "UNIQUE_BARE_FFF_no_key",
            ]
        )
        summary = firstboot.diagnostic_summary(
            stage="firstboot",
            category="FirstbootError",
            stdout_bytes=len(log.encode("utf-8")),
            stderr_bytes=0,
            exit_code=1,
        )
        message = f"FIRSTBOOT_ERROR: 管理器监听等待超时\n--- diagnostics ---\n{summary}"
        for token in unique:
            self.assertNotIn(token, message)
        self.assertIn("stage=firstboot", message)
        self.assertIn("stdout_bytes=", message)
        self.assertIn("exit_code=1", message)
        self.assertFalse(hasattr(firstboot, "diagnostic_text"))

    def test_run_firstboot_failure_error_omits_unique_log_values(self):
        unique_values = [
            "UNIQUE_SECRET_AAA",
            "UNIQUE_PASS_BBB",
            "UNIQUE_SESSION_CCC",
            "UNIQUE_TICKET_DDD",
            "UNIQUE_CRED_EEE",
            "UNIQUE_BARE_FFF_no_key",
        ]
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "bundle.zip"
            with zipfile.ZipFile(archive, "w") as zf:
                zf.writestr("PrismGate.exe", b"stub")
            fake_proc = Mock()
            fake_proc.pid = 4242
            fake_proc.poll.return_value = 1
            fake_job = Mock()

            def fake_start(command, cwd, stdout_path, stderr_path):
                Path(stdout_path).write_text(
                    "error: secret=UNIQUE_SECRET_AAA\nUNIQUE_BARE_FFF_no_key\n",
                    encoding="utf-8",
                )
                Path(stderr_path).write_text(
                    "passwd=UNIQUE_PASS_BBB\nfail: session=UNIQUE_SESSION_CCC\n"
                    "support ticket secret=UNIQUE_TICKET_DDD\n"
                    "report dump credential=UNIQUE_CRED_EEE\n",
                    encoding="utf-8",
                )
                return fake_proc, fake_job

            with patch.object(firstboot, "refuse_host_unless_ci"), patch.object(
                firstboot, "assert_ports_free"
            ), patch.object(firstboot, "start_in_job", side_effect=fake_start), patch.object(
                firstboot, "wait_owned_listener", side_effect=firstboot.FirstbootError("管理器监听等待超时")
            ), patch.object(firstboot, "cleanup_job"), patch.object(firstboot, "close_proc_logs"):
                with self.assertRaises(firstboot.FirstbootError) as raised:
                    firstboot.run_firstboot(archive, mode="no-window")
        message = f"FIRSTBOOT_ERROR: {raised.exception}"
        for token in unique_values:
            self.assertNotIn(token, message)
        self.assertIn("stage=firstboot", message)
        self.assertIn("stdout_bytes=", message)
        self.assertIn("stderr_bytes=", message)
        self.assertIn("exit_code=1", message)

    def test_readonly_temp_file_reports_cleanup_failure(self):
        root = Path(tempfile.mkdtemp(prefix=firstboot.TEMP_PREFIX))
        target = root / "readonly.txt"
        target.write_text("x", encoding="utf-8")
        os.chmod(target, 0o444)
        try:
            with patch.object(firstboot, "TEMP_DELETE_ATTEMPTS", 2), patch.object(
                firstboot, "TEMP_DELETE_BASE_DELAY", 0.05
            ):
                with self.assertRaisesRegex(firstboot.FirstbootError, "临时目录删除失败"):
                    firstboot.remove_owned_tempdir(root)
            self.assertTrue(root.exists())
        finally:
            os.chmod(target, 0o666)
            if root.exists():
                firstboot.remove_owned_tempdir(root)

    def _track_popen(self):
        created: dict[str, object] = {}
        real_popen = subprocess.Popen

        def tracking_popen(*args, **kwargs):
            proc = real_popen(*args, **kwargs)
            created["pid"] = proc.pid
            created["proc"] = proc
            return proc

        return created, tracking_popen

    def test_start_in_job_assign_failure_reaps_suspended_process(self):
        created, tracking_popen = self._track_popen()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            with patch.object(firstboot.subprocess, "Popen", side_effect=tracking_popen), patch.object(
                firstboot.JobObject, "assign", side_effect=firstboot.FirstbootError("forced-assign-failure")
            ):
                with self.assertRaisesRegex(firstboot.FirstbootError, "forced-assign-failure"):
                    firstboot.start_in_job(
                        [sys.executable, "-c", "import time; time.sleep(30)"],
                        tmp_root,
                        tmp_root / "out.log",
                        tmp_root / "err.log",
                    )
        self.assertIn("pid", created)
        self.assertFalse(firstboot.process_alive(int(created["pid"])))

    def test_start_in_job_resume_failure_reaps_process_tree(self):
        created, tracking_popen = self._track_popen()
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            with patch.object(firstboot.subprocess, "Popen", side_effect=tracking_popen), patch.object(
                firstboot, "resume_process", side_effect=firstboot.FirstbootError("forced-resume-failure")
            ):
                with self.assertRaisesRegex(firstboot.FirstbootError, "forced-resume-failure"):
                    firstboot.start_in_job(
                        [sys.executable, "-c", "import time; time.sleep(30)"],
                        tmp_root,
                        tmp_root / "out.log",
                        tmp_root / "err.log",
                    )
        self.assertIn("pid", created)
        self.assertFalse(firstboot.process_alive(int(created["pid"])))

    def test_job_cleans_child_after_parent_exit(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            marker = tmp_root / "child.pid"
            proc, job = firstboot.start_in_job(
                [
                    sys.executable,
                    "-c",
                    (
                        "import subprocess, sys, time\n"
                        "from pathlib import Path\n"
                        "child = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'])\n"
                        "Path(sys.argv[1]).write_text(str(child.pid), encoding='utf-8')\n"
                        "time.sleep(60)\n"
                    ),
                    str(marker),
                ],
                tmp_root,
                tmp_root / "out.log",
                tmp_root / "err.log",
            )
            try:
                deadline = time.time() + 8
                while time.time() < deadline and not marker.is_file():
                    time.sleep(0.1)
                self.assertTrue(marker.is_file())
                child_pid = int(marker.read_text(encoding="utf-8"))
                proc.kill()
                proc.wait(timeout=5)
                self.assertTrue(firstboot.process_alive(child_pid))
                firstboot.cleanup_job(job, [proc.pid, child_pid], ports=())
                self.assertFalse(firstboot.process_alive(child_pid))
            finally:
                firstboot.close_proc_logs(proc)
                job.terminate()
                job.close()
                if proc.poll() is None:
                    proc.kill()

    def test_tempdir_delete_retries_brief_lock_and_fails_closed(self):
        brief = Path(tempfile.mkdtemp(prefix=firstboot.TEMP_PREFIX))
        held = brief / "held.bin"
        handle = open(held, "wb")
        handle.write(b"x")
        handle.flush()

        def unlock_soon():
            time.sleep(0.4)
            handle.close()

        worker = __import__("threading").Thread(target=unlock_soon)
        worker.start()
        try:
            firstboot.remove_owned_tempdir(brief)
            self.assertFalse(brief.exists())
        finally:
            worker.join(timeout=3)
            if not handle.closed:
                handle.close()
            if brief.exists():
                firstboot.remove_owned_tempdir(brief)

        permanent = Path(tempfile.mkdtemp(prefix=firstboot.TEMP_PREFIX))
        locked = permanent / "held.bin"
        keeper = open(locked, "wb")
        try:
            with patch.object(firstboot, "TEMP_DELETE_ATTEMPTS", 3), patch.object(
                firstboot, "TEMP_DELETE_BASE_DELAY", 0.05
            ):
                with self.assertRaisesRegex(firstboot.FirstbootError, "临时目录删除失败"):
                    firstboot.remove_owned_tempdir(permanent)
        finally:
            keeper.close()
            if permanent.exists():
                firstboot.remove_owned_tempdir(permanent)

    def test_run_firstboot_mocked_success_records_cleanup_and_args(self):
        with tempfile.TemporaryDirectory() as tmp:
            archive = Path(tmp) / "bundle.zip"
            with zipfile.ZipFile(archive, "w") as zf:
                zf.writestr("PrismGate.exe", b"stub")
            fake_proc = Mock()
            fake_proc.pid = 4242
            fake_proc.poll.return_value = None
            fake_job = Mock()
            with patch.object(firstboot, "refuse_host_unless_ci"), patch.object(
                firstboot, "assert_ports_free"
            ), patch.object(
                firstboot, "start_in_job", return_value=(fake_proc, fake_job)
            ) as start, patch.object(
                firstboot, "wait_owned_listener", return_value=4242
            ), patch.object(
                firstboot, "window_titles_for_pid", return_value=[]
            ), patch.object(firstboot, "assert_local_and_ps8"), patch.object(
                firstboot, "assert_gateways_not_started"
            ), patch.object(firstboot, "assert_data_stays_local"), patch.object(
                firstboot, "cleanup_job"
            ) as cleanup, patch.object(firstboot, "close_proc_logs"):
                report = firstboot.run_firstboot(archive, mode="no-window")
        self.assertEqual(report["mode"], "no-window")
        self.assertEqual(report["exe_flag"], "--no-window")
        self.assertFalse(report["desktop_covered"])
        self.assertTrue(report["cleaned"])
        self.assertNotIn("extract_root", report)
        start.assert_called_once()
        self.assertEqual(start.call_args.args[0][1], "--no-window")
        cleanup.assert_called_once()
        fake_job.close.assert_called_once()

    def test_cli_refuses_on_host(self):
        env = os.environ.copy()
        env.pop("GITHUB_ACTIONS", None)
        env["PRISMGATE_CI_FIRSTBOOT"] = "1"
        env["PYTHONIOENCODING"] = "utf-8"
        env["PYTHONUTF8"] = "1"
        proc = subprocess.run(
            [sys.executable, str(SCRIPT), "--zip", "missing.zip", "--mode", "no-window"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
            cwd=str(ROOT),
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("拒绝在非 CI 环境", proc.stderr)


if __name__ == "__main__":
    unittest.main()
