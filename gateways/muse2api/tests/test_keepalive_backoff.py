"""Offline checks for capped keepalive backoff on the existing scheduler."""
import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
os.environ.setdefault("MUSE2API_KEY", "test-only")
sys.path.insert(0, str(ROOT))

import app


NOW = 1_900_000_000


class FakeStore:
    def __init__(self, accounts):
        self._accounts = accounts

    def list_accounts(self):
        return list(self._accounts)


def _reset_backoff():
    app._KEEPALIVE_BACKOFF.clear()
    app._KEEPALIVE_BACKOFF_LOADED_FROM = None


def test_backoff_delay_is_capped():
    assert app.keepalive_backoff_delay(0) == 0
    assert app.keepalive_backoff_delay(1) == 900
    assert app.keepalive_backoff_delay(2) == 1800
    assert app.keepalive_backoff_delay(3) == 3600
    assert app.keepalive_backoff_delay(8) == 6 * 3600


def test_consecutive_failure_backoff_success_reset_manual_force_and_disabled_skip():
    tmp = tempfile.TemporaryDirectory(prefix="muse_ka_backoff_")
    original_store, original_cfg = app.store, app.CFG
    data_dir = tmp.name
    accounts = [
        {"id": "acc_fail", "label": "fail", "enabled": True,
         "expires_at": NOW + 2 * 3600, "last_keepalive": NOW - 7 * 3600, "ok": False},
        {"id": "acc_ok", "label": "ok", "enabled": True,
         "expires_at": NOW + 2 * 3600, "last_keepalive": NOW - 7 * 3600, "ok": True},
        {"id": "acc_off", "label": "off", "enabled": False,
         "expires_at": NOW + 2 * 3600, "last_keepalive": 0, "ok": True},
    ]
    app.store = FakeStore(accounts)
    app.CFG = SimpleNamespace(keepalive_disabled_accounts=False, data_dir=data_dir)
    _reset_backoff()
    called = []

    def fake_probe(aid, check_quota=False):
        called.append(aid)
        if aid == "acc_fail":
            return {"id": aid, "ok": False, "error": "network timeout"}
        for row in accounts:
            if row["id"] == aid:
                row["last_keepalive"] = NOW
                row["ok"] = True
        return {"id": aid, "ok": True}

    try:
        with patch.object(app, "_probe_account_sync", side_effect=fake_probe), \
             patch.object(app.asyncio, "sleep", return_value=None), \
             patch.object(app.time, "time", return_value=NOW):
            first = asyncio.run(app.run_keepalive_all(force=False))
        assert "acc_off" not in called
        assert called == ["acc_fail", "acc_ok"]
        assert first["refreshed_count"] == 2

        persist = json.loads(Path(data_dir, "keepalive_backoff.json").read_text(encoding="utf-8"))
        assert set(persist["accounts"]) == {"acc_fail"}
        assert persist["accounts"]["acc_fail"]["fail_count"] == 1
        assert "cookie" not in json.dumps(persist).lower()

        called.clear()
        with patch.object(app, "_probe_account_sync", side_effect=fake_probe), \
             patch.object(app.asyncio, "sleep", return_value=None), \
             patch.object(app.time, "time", return_value=NOW + 60):
            second = asyncio.run(app.run_keepalive_all(force=False))
        assert called == []
        reasons = {item["id"]: item["reason"] for item in second["skipped"]}
        assert reasons["acc_fail"] == "连续失败退避中"
        assert reasons["acc_ok"] == "会话充足且近期已保活"
        assert "acc_off" not in reasons

        called.clear()
        with patch.object(app, "_probe_account_sync", side_effect=fake_probe), \
             patch.object(app.asyncio, "sleep", return_value=None), \
             patch.object(app.time, "time", return_value=NOW + 60):
            forced = asyncio.run(app.run_keepalive_all(force=True))
        assert "acc_fail" in called
        assert "acc_ok" in called
        assert "acc_off" not in called
        assert forced["refreshed_count"] == 2

        persist = json.loads(Path(data_dir, "keepalive_backoff.json").read_text(encoding="utf-8"))
        assert persist["accounts"]["acc_fail"]["fail_count"] == 2

        def recover(aid, check_quota=False):
            called.append(aid)
            return {"id": aid, "ok": True}

        called.clear()
        with patch.object(app, "_probe_account_sync", side_effect=recover), \
             patch.object(app.asyncio, "sleep", return_value=None), \
             patch.object(app.time, "time", return_value=NOW + 120):
            recovered = asyncio.run(app.run_keepalive_all(force=True))
        assert recovered["refreshed_count"] == 2
        persist = json.loads(Path(data_dir, "keepalive_backoff.json").read_text(encoding="utf-8"))
        assert persist["accounts"] == {}
    finally:
        app.store, app.CFG = original_store, original_cfg
        _reset_backoff()
        tmp.cleanup()


def test_backoff_survives_reload_and_isolates_accounts():
    tmp = tempfile.TemporaryDirectory(prefix="muse_ka_iso_")
    original_cfg = app.CFG
    app.CFG = SimpleNamespace(data_dir=tmp.name)
    _reset_backoff()
    try:
        app.record_keepalive_backoff("acc_a", {"ok": False, "error": "timeout"}, NOW)
        app.record_keepalive_backoff("acc_b", {"ok": False, "error": "timeout"}, NOW)
        app.record_keepalive_backoff("acc_b", {"ok": True}, NOW + 1)
        app._KEEPALIVE_BACKOFF_LOADED_FROM = None
        app._KEEPALIVE_BACKOFF.clear()
        app._load_keepalive_backoff()
        assert "acc_a" in app._KEEPALIVE_BACKOFF
        assert "acc_b" not in app._KEEPALIVE_BACKOFF
        app._prune_keepalive_backoff({"acc_b"})
        assert "acc_a" not in app._KEEPALIVE_BACKOFF
    finally:
        app.CFG = original_cfg
        _reset_backoff()
        tmp.cleanup()


def test_network_timeout_is_warn_auth_failure_is_err_and_retry_not_blocked_by_status():
    tmp = tempfile.TemporaryDirectory(prefix="muse_ka_status_")
    original_cfg = app.CFG
    app.CFG = SimpleNamespace(data_dir=tmp.name)
    _reset_backoff()
    try:
        app.record_keepalive_backoff("acc_net", {"ok": False, "error": "network timeout"}, NOW)
        app.record_keepalive_backoff("acc_auth", {"ok": False, "error": "认证失败"}, NOW)
        assert app._KEEPALIVE_BACKOFF["acc_net"]["last_status"] == "warn"
        assert app._KEEPALIVE_BACKOFF["acc_auth"]["last_status"] == "err"
        # Status label must not decide retry; force still bypasses backoff for both.
        assert app._keepalive_in_backoff("acc_net", NOW + 10, force=False) is True
        assert app._keepalive_in_backoff("acc_auth", NOW + 10, force=False) is True
        assert app._keepalive_in_backoff("acc_net", NOW + 10, force=True) is False
        persist = json.loads(Path(tmp.name, "keepalive_backoff.json").read_text(encoding="utf-8"))
        assert persist["accounts"]["acc_net"]["last_status"] == "warn"
        assert persist["accounts"]["acc_auth"]["last_status"] == "err"
        assert persist["accounts"]["acc_net"]["fail_count"] == 1
    finally:
        app.CFG = original_cfg
        _reset_backoff()
        tmp.cleanup()


def test_manual_single_retry_records_and_can_reset():
    tmp = tempfile.TemporaryDirectory(prefix="muse_ka_manual_")
    original_cfg = app.CFG
    app.CFG = SimpleNamespace(data_dir=tmp.name)
    _reset_backoff()
    try:
        app.record_keepalive_backoff("acc_a", {"ok": False, "error": "timeout"}, NOW)
        assert app._KEEPALIVE_BACKOFF["acc_a"]["last_status"] == "warn"
        assert app._keepalive_in_backoff("acc_a", NOW + 10, force=False) is True
        assert app._keepalive_in_backoff("acc_a", NOW + 10, force=True) is False
        app.record_keepalive_backoff("acc_a", {"ok": True}, NOW + 11)
        assert app._keepalive_in_backoff("acc_a", NOW + 12, force=False) is False
    finally:
        app.CFG = original_cfg
        _reset_backoff()
        tmp.cleanup()


if __name__ == "__main__":
    test_backoff_delay_is_capped()
    test_consecutive_failure_backoff_success_reset_manual_force_and_disabled_skip()
    test_backoff_survives_reload_and_isolates_accounts()
    test_manual_single_retry_records_and_can_reset()
    test_network_timeout_is_warn_auth_failure_is_err_and_retry_not_blocked_by_status()
    print("PASS: keepalive backoff, reset, manual retry, disabled skip, isolation")
