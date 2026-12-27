"""在独立目录、空账号和随机端口验证随包 AIStudio。禁止真实生成。"""
import http.client
import zipfile
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time


def probe(executable):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        exe = root / "aistudio2api.exe"
        shutil.copy2(executable, exe)
        with socket.socket() as first, socket.socket() as second:
            first.bind(("127.0.0.1", 0))
            second.bind(("127.0.0.1", 0))
            port, preview = first.getsockname()[1], second.getsockname()[1]
        token = secrets.token_hex(24)
        (root / "auth").mkdir()
        (root / ".env").write_text(
            f"LISTEN_ADDR=127.0.0.1:{port}\nPREVIEW_LISTEN_ADDR=127.0.0.1:{preview}\n"
            f"AISTUDIO_AUTH_STATES=auth\nPROXY_API_KEY={token}\nAUTO_START=false\nLOG_FILE=false\n",
            encoding="utf-8")
        env = {k: v for k, v in os.environ.items() if k.upper() in
               {"SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP", "COMSPEC", "PATHEXT"}}
        env.update(LOCALAPPDATA=tmp, APPDATA=tmp, USERPROFILE=tmp)
        proc = subprocess.Popen([str(exe), "-open-ui=false", "-listen", f"127.0.0.1:{port}"],
                                cwd=root, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))

        def request(path, auth=False, method="GET"):
            conn = http.client.HTTPConnection("127.0.0.1", port, timeout=4)
            try:
                headers = {"Authorization": "Bearer " + token} if auth else {}
                conn.request(method, path, headers=headers)
                response = conn.getresponse()
                raw = response.read()
                print(method, path, response.status)
                return response.status, raw
            finally:
                conn.close()

        try:
            for _ in range(150):
                if proc.poll() is not None:
                    raise RuntimeError("candidate stopped before readiness")
                try:
                    code, data = request("/health")
                    break
                except ConnectionRefusedError:
                    time.sleep(.1)
            else:
                raise TimeoutError("candidate readiness timed out")
            if code != 200 or json.loads(data).get("status") != "ok":
                raise RuntimeError("health")
            for path in ("/", "/api/status", "/api/accounts"):
                status, raw = request(path)
                if status != 200:
                    raise RuntimeError(path)
                if path == "/api/accounts" and json.loads(raw)["accounts"] not in (None, []):
                    raise RuntimeError("unexpected accounts")
            for method, path in (("GET", "/v1/models"), ("POST", "/v1/audio/speech")):
                if request(path, method=method)[0] != 401:
                    raise RuntimeError("missing authentication challenge")
            status, raw = request("/v1/models", auth=True)
            # 空账号且未启动生成服务时只应收到结构化的不可用响应。
            if status != 503 or not isinstance(json.loads(raw).get("error"), dict):
                raise RuntimeError("unexpected stopped service response")
        finally:
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=10)


def packaged_exe(archive):
    name = "gateways/aistudio2api/aistudio2api.exe"
    entries = [i for i in archive.infolist() if i.filename.replace(chr(92), "/").lower() == name]
    if len(entries) != 1 or not 0 < entries[0].file_size < 512 * 1024**2:
        raise ValueError("missing or ambiguous AIStudio executable")
    return entries[0]


def check_zip(path, expected):
    with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(path) as archive:
        target = Path(tmp) / "candidate.exe"
        with archive.open(packaged_exe(archive)) as src, target.open("wb") as dest:
            shutil.copyfileobj(src, dest)
        import filecmp
        if not filecmp.cmp(expected, target, shallow=False):
            raise ValueError("packaged AIStudio differs from build")
        probe(target)


if __name__ == "__main__":
    if os.environ.get("RUNNER_ENVIRONMENT") != "github-hosted":
        raise SystemExit("desktop smoke test requires isolated hosted runner")
    check_zip(sys.argv[1], sys.argv[2])
