"""用发布包的 Grok2API 和本仓 GrokAccounts 实测管理员统一凭据与登录。仅创建临时空库。"""
import secrets
import sys

from core import admin_auth
from core.grok_accounts import GrokAccounts
from gateways.Grok2API.smoke import verify_archive


def verify_admin(port, password, directory):
    client = GrokAccounts(port=port)
    assert not client.dispatch("list", {}).get("ok")
    assert client.dispatch("login", {"password": password}).get("ok")
    listed = client.dispatch("list", {})
    assert listed.get("ok") is True and listed.get("accounts") == []
    assert client.dispatch("logout", {}).get("ok")
    assert not client.dispatch("list", {}).get("ok")
    managed = {"username": "prism-test-admin", "password": secrets.token_urlsafe(24)}
    assert admin_auth.sync_grok_admin(directory, managed)
    assert admin_auth.grok_admin_state(directory, managed)["synced"]
    assert not admin_auth.sync_grok_admin(directory, managed)
    assert client.dispatch("login", managed).get("ok")
    assert client.dispatch("list", {}).get("ok")
    assert client.dispatch("logout", {}).get("ok")
    print("PASS PrismGate -> Grok2API unified credentials, login, isolation, logout")


if __name__ == "__main__":
    verify_archive(sys.argv[1], verify_admin)
