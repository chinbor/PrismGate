"""Synthetic offline checks for local cookie-update target binding."""
from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

HOME = tempfile.TemporaryDirectory()
os.environ.update(
    MUSE2API_HOME=HOME.name,
    MUSE2API_PROFILE_ROOT=HOME.name,
    MUSE2API_KEY="test-only",
)

import app  # noqa: E402


SYN_A = {"hatch_sess": "synthetic-sess-a"}
SYN_B = {"hatch_sess": "synthetic-sess-b"}
SYN_NEW = {"hatch_sess": "synthetic-sess-new"}


def _add(label: str, cookies: dict) -> dict:
    result = app.add_account(app.AccountRequest(label=label, cookies=cookies))
    return result["added"][0]


def _cookie(aid: str) -> str:
    acc = app.store.get_account(aid)
    return (acc or {}).get("cookies", {}).get("hatch_sess", "")


def _count() -> int:
    return len(app.store.list_accounts())


def _expect_http(status: int, fn) -> HTTPException:
    try:
        fn()
    except HTTPException as exc:
        assert exc.status_code == status, (exc.status_code, exc.detail)
        return exc
    raise AssertionError(f"expected HTTP {status}")


def main() -> None:
    first = _add("muse-a", SYN_A)
    second = _add("muse-b", SYN_B)
    aid_a, aid_b = first["id"], second["id"]
    created_a = app.store.get_account(aid_a)["created_at"]
    created_b = app.store.get_account(aid_b)["created_at"]
    assert _count() == 2

    # Legacy clients without confirm fields still update the path target.
    legacy = app.update_cookies(aid_a, {"cookies": SYN_NEW})
    assert legacy["ok"] is True and legacy["id"] == aid_a
    assert legacy["identity_check"] == "local_target_only"
    assert "未验证" in legacy["identity_note"]
    assert _cookie(aid_a) == "synthetic-sess-new"
    assert _cookie(aid_b) == "synthetic-sess-b"
    assert _count() == 2

    # Matching local confirmation updates only the confirmed account.
    ok = app.update_cookies(aid_a, {
        "cookies": SYN_A,
        "expected_id": aid_a,
        "expected_label": "muse-a",
        "expected_created_at": created_a,
    })
    assert ok["id"] == aid_a and ok["label"] == "muse-a"
    assert ok["identity_check"] == "local_target_only"
    assert _cookie(aid_a) == "synthetic-sess-a"
    assert _cookie(aid_b) == "synthetic-sess-b"

    # Confirmed id must match the submit path; the other account stays untouched.
    mismatch = _expect_http(409, lambda: app.update_cookies(aid_b, {
        "cookies": SYN_NEW,
        "expected_id": aid_a,
        "expected_label": "muse-a",
        "expected_created_at": created_a,
    }))
    assert "未新增账号" in str(mismatch.detail)
    assert _cookie(aid_a) == "synthetic-sess-a"
    assert _cookie(aid_b) == "synthetic-sess-b"
    assert _count() == 2

    # Stale label after rename is rejected.
    app.patch_account(aid_a, app.AccountPatch(label="muse-a-renamed"))
    stale = _expect_http(409, lambda: app.update_cookies(aid_a, {
        "cookies": SYN_NEW,
        "expected_id": aid_a,
        "expected_label": "muse-a",
        "expected_created_at": created_a,
    }))
    assert "过时" in str(stale.detail)
    assert _cookie(aid_a) == "synthetic-sess-a"
    assert app.store.get_account(aid_a)["label"] == "muse-a-renamed"
    assert _count() == 2

    # Stale created_at is rejected.
    created_mismatch = _expect_http(409, lambda: app.update_cookies(aid_a, {
        "cookies": SYN_NEW,
        "expected_id": aid_a,
        "expected_label": "muse-a-renamed",
        "expected_created_at": created_a + 99,
    }))
    assert "过时" in str(created_mismatch.detail)
    assert _cookie(aid_a) == "synthetic-sess-a"

    # Missing confirm id is rejected when any confirm field is present.
    missing = _expect_http(400, lambda: app.update_cookies(aid_a, {
        "cookies": SYN_NEW,
        "expected_label": "muse-a-renamed",
    }))
    assert "expected_id" in str(missing.detail)
    assert _cookie(aid_a) == "synthetic-sess-a"
    assert _count() == 2

    # Deleted / invalid target returns 404 and never falls back to add.
    gone = _expect_http(404, lambda: app.update_cookies("missing-account", {
        "cookies": SYN_NEW,
        "expected_id": "missing-account",
        "expected_label": "ghost",
    }))
    assert "不存在" in str(gone.detail)
    assert _count() == 2
    assert app.store.get_account(aid_a) is not None
    assert app.store.get_account(aid_b) is not None

    # Failed update of an existing account still does not create a new one.
    app.store.delete_account(aid_b)
    deleted = _expect_http(404, lambda: app.update_cookies(aid_b, {
        "cookies": SYN_NEW,
        "expected_id": aid_b,
        "expected_label": "muse-b",
        "expected_created_at": created_b,
    }))
    assert "不存在" in str(deleted.detail)
    assert _count() == 1
    assert _cookie(aid_a) == "synthetic-sess-a"

    print("PASS: local cookie-update confirm binding, stale/mismatch/404 reject, no add fallback; synthetic data only")


if __name__ == "__main__":
    try:
        main()
    finally:
        HOME.cleanup()
