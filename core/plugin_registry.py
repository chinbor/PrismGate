"""声明式产品插件。外部包只引用内置适配器，不能修改请求地址和凭据。"""
import base64
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import re
import secrets
import tarfile
import tempfile
import threading
import time
from urllib.parse import quote
from urllib.error import HTTPError, URLError
from urllib.request import build_opener, HTTPRedirectHandler, Request

from core.config import APP_DIR

LIMIT = 256 * 1024
PACKAGE = r"(?:@[a-z0-9][a-z0-9._-]*/)?[a-z0-9][a-z0-9._-]*"
VERSION = r"[0-9]+\.[0-9]+\.[0-9]+"
TOPIC = "prismgate-plugin"
INDEX = "https://raw.githubusercontent.com/chinbor/PrismGate/main/config/plugin-market.json"
PRODUCTS = {
    "flow": ("Flow", "Google", ["image", "video"]),
    "flowmusic": ("Flow Music", "Google", ["music"]),
    "aistudio": ("AI Studio", "Google", ["text", "image", "video", "music", "speech"]),
    "gemini": ("Gemini", "Google", ["text", "image"]),
    "vids": ("Vids", "Google", ["image", "video", "speech"]),
    "grok": ("Grok", "Grok", ["web", "build"]),
    "muse": ("Muse", "Muse", ["image", "video", "text"]),
}


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def fetch(url, limit=LIMIT):
    request = Request(url, headers={"User-Agent": "PrismGate-PluginCatalog/1"})
    try:
        with build_opener(_NoRedirect()).open(request, timeout=12) as response:
            data = response.read(limit + 1)
    except HTTPError as exc:
        if exc.code == 404 and url == INDEX:
            raise ValueError("社区索引尚未公开，可用 GitHub 发现或手动添加") from exc
        if exc.code in (403, 429):
            raise ValueError("来源拒绝访问或达到请求上限，请稍后重试") from exc
        raise ValueError(f"插件来源返回 HTTP {exc.code}") from exc
    except (URLError, TimeoutError) as exc:
        raise ValueError("无法连接公共来源，请检查网络或使用本地文件夹") from exc
    if len(data) > limit:
        raise ValueError("来源文件过大")
    return data


def checked(value, pattern, message):
    if not isinstance(value, str) or len(value) > 214 or not re.fullmatch(pattern, value):
        raise ValueError(message)
    return value


def obj(data):
    value = json.loads(data)
    if not isinstance(value, dict):
        raise ValueError("需要 JSON 对象")
    return value


def parse_package(package, manifest):
    if len(package) > LIMIT or len(manifest) > LIMIT:
        raise ValueError("单个声明文件不得超过 256 KiB")
    meta, item = obj(package), obj(manifest)
    name = checked(meta.get("name"), PACKAGE, "npm 包名无效")
    version = checked(meta.get("version"), VERSION, "版本须为 x.y.z")
    entry = meta.get("prismGate")
    if not isinstance(entry, dict) or entry.get("manifest") not in ("./prism-plugin.json", "prism-plugin.json"):
        raise ValueError("缺少 prismGate.manifest 声明")
    if item.get("version") != version or type(item.get("protocolVersion")) is not int or item["protocolVersion"] != 1:
        raise ValueError("包版本不一致或协议不兼容")
    if set(item) != {"id", "version", "protocolVersion", "name", "adapter", "capabilities"}:
        raise ValueError("插件字段不完整或包含未支持的字段")
    pid = checked(item["id"], r"[a-z][a-z0-9-]{1,62}", "插件 ID 无效")
    if pid in PRODUCTS:
        raise ValueError("内置 ID 不可覆盖")
    checked(item["name"], r"[\w .()-]{1,48}", "插件名称无效")
    adapter = checked(item["adapter"], r"[a-z]+", "适配器无效")
    caps = item["capabilities"]
    if adapter not in PRODUCTS or not isinstance(caps, list) or not caps or len(caps) > 8 or any(
        c not in PRODUCTS[adapter][2] for c in caps
    ) or len(caps) != len(set(caps)):
        raise ValueError("产品或能力不受支持")
    return {**item, "packageName": name, "sha256": hashlib.sha256(manifest).hexdigest()}


def github(spec):
    match = re.fullmatch(r"https://github\.com/([\w-]+/[\w.-]+?)(?:\.git)?(?:#([\w./-]{1,128}))?", spec, re.ASCII)
    if not match or ".." in spec:
        raise ValueError("请输入公开 GitHub HTTPS 仓库地址，可带 #分支、标签或提交")
    repo, ref = match.groups()
    api = "https://api.github.com/repos/" + repo
    if not ref:
        ref = obj(fetch(api)).get("default_branch")
    commit = obj(fetch(api + "/commits/" + quote(ref, safe=""), 2 * 1024 * 1024)).get("sha")
    checked(commit, r"[0-9a-f]{40}", "无法解析 Git 提交")
    base = f"https://raw.githubusercontent.com/{repo}/{commit}/"
    data = parse_package(fetch(base + "package.json"), fetch(base + "prism-plugin.json"))
    return dict(data, source=spec, commit=commit)


def npm(spec):
    match = re.fullmatch(f"({PACKAGE})(?:@({VERSION}|latest))?", spec)
    if not match:
        raise ValueError("请使用 npm 包名，可带 @latest 或精确版本")
    name, ref = match.groups()
    base = "https://registry.npmjs.org/"
    meta = obj(fetch(base + name.replace("/", "%2f") + "/" + (ref or "latest")))
    version = checked(meta["version"], VERSION, "无效版本")
    dist = meta["dist"]
    if meta["name"] != name or ref not in (version, "latest", None):
        raise ValueError("npm 元数据不匹配")
    url = base + name + "/-/" + name.split("/")[-1] + "-" + version + ".tgz"
    if dist["tarball"] != url:
        raise ValueError("仅支持 npm 公共仓库标准归档")
    archive = fetch(url, 2 * 1024 * 1024)
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode()
    if dist.get("integrity") != integrity:
        raise ValueError("npm 完整性校验失败")
    files = {}
    with gzip.GzipFile(fileobj=io.BytesIO(archive)) as stream:
        raw = stream.read(8 * 1024 * 1024 + 1)
    if len(raw) > 8 * 1024 * 1024:
        raise ValueError("解压后超出限制")
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as tar:
        for entry in tar:
            if entry.name not in ("package/package.json", "package/prism-plugin.json"):
                continue
            if not entry.isfile() or entry.size > LIMIT or entry.name in files:
                raise ValueError("归档中的声明文件无效")
            files[entry.name] = tar.extractfile(entry).read()
    data = parse_package(files["package/package.json"], files["package/prism-plugin.json"])
    if data["packageName"] != name or data["version"] != version:
        raise ValueError("归档与 npm 元数据不一致")
    return dict(data, source=spec, integrity=integrity)


def preview(payload):
    kind, spec = payload.get("kind"), payload.get("spec", "")
    if not isinstance(spec, str) or len(spec) > 300:
        raise ValueError("来源无效")
    if kind == "example":
        folder = Path(APP_DIR) / "config/plugin-examples/flow-video"
        data = parse_package((folder / "package.json").read_bytes(), (folder / "prism-plugin.json").read_bytes())
        data["source"] = "随包示例"
    elif kind == "folder":
        data = parse_package(payload["package"].encode(), payload["manifest"].encode())
        data["source"] = "本地文件夹"
    elif kind == "npm":
        data = npm(spec)
    elif kind == "git":
        data = github(spec)
    else:
        raise ValueError("未知插件来源")
    return dict(data, kind=kind)


def discover(kind):
    if kind == "topic":
        result = obj(fetch(f"https://api.github.com/search/repositories?q=topic:{TOPIC}+archived:false&per_page=30", 1024 * 1024))
        return [{"kind": "git", "spec": "https://github.com/" + checked(
            row["full_name"], r"[a-zA-Z0-9_-]+/[a-zA-Z0-9_.-]+", "仓库名无效"
        )} for row in result["items"]]
    if kind != "community":
        raise ValueError("未知目录来源")
    return community_entries(obj(fetch(INDEX)))


def community_entries(data):
    if data.get("schemaVersion") != 1 or not isinstance(data.get("plugins"), list):
        raise ValueError("不兼容的社区目录")
    rows = []
    if len(data["plugins"]) > 200:
        raise ValueError("目录最多收录 200 个插件")
    for row in data["plugins"]:
        if row["kind"] == "npm":
            checked(row["spec"], f"{PACKAGE}@{VERSION}", "清单需固定 npm 版本")
        elif row["kind"] == "git":
            checked(row["spec"], r"https://github\.com/[\w-]+/[\w.-]+#[a-f0-9]{40}", "清单需固定提交")
        else:
            raise ValueError("目录包含无效来源")
        if ".." in row["spec"] or any(x["spec"] == row["spec"] for x in rows):
            raise ValueError("无效或重复的来源")
        rows.append({"kind": row["kind"], "spec": row["spec"]})
    return rows


class Registry:
    def __init__(self, directory):
        self.path = Path(directory) / "plugins.json"
        self.lock = threading.Lock()
        self.pending = {}

    def _read(self):
        if not self.path.exists():
            return {}
        return obj(self.path.read_bytes())

    def _save(self, items):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=self.path.parent, delete=False) as tmp:
            path = Path(tmp.name)
            tmp.write(json.dumps(items, ensure_ascii=False).encode())
        try:
            os.replace(path, self.path)
        finally:
            path.unlink(missing_ok=True)

    def catalog(self, services):
        ids = {s["id"] for s in services}
        with self.lock:
            installed = self._read()
        return {"products": [
            dict(id=k, service=k + "2api", name=v[0], family=v[1], capabilities=v[2])
            for k, v in PRODUCTS.items() if k + "2api" in ids
        ], "installed": list(installed.values())}

    def handle(self, body):
        action = body.get("action")
        if action == "discover":
            return {"entries": discover(body.get("kind"))}
        if action == "preview":
            candidate = preview(body)
            with self.lock:
                now = time.monotonic()
                self.pending = {k: v for k, v in self.pending.items() if v[0] > now}
                if len(self.pending) >= 32:
                    self.pending.pop(next(iter(self.pending)))
                token = secrets.token_urlsafe(24)
                current = self._read().get(candidate["id"], {}).get("current")
                self.pending[token] = (now + 600, candidate, current)
                return {"token": token, "candidate": candidate, "current": current}
        with self.lock:
            items = self._read()
            if action == "install":
                ticket = self.pending.pop(body.get("token"), None)
                if not ticket or ticket[0] < time.monotonic():
                    raise ValueError("预览已失效，请重新预览")
                _, candidate, previous = ticket
                pid = candidate["id"]
                if items.get(pid, {}).get("current") != previous:
                    raise ValueError("版本已变化，请重新预览")
                if previous and (previous["adapter"], previous["packageName"]) != (candidate["adapter"], candidate["packageName"]):
                    raise ValueError("ID 冲突，请先核对并卸载旧插件")
                items[pid] = dict(current=candidate, previous=previous, enabled=items.get(pid, {}).get("enabled", True))
            else:
                pid = body.get("id")
                if pid not in items:
                    raise ValueError("未安装该插件")
                item = items[pid]
                if action == "toggle":
                    item["enabled"] = not item["enabled"]
                elif action == "rollback" and item["previous"]:
                    item["current"], item["previous"] = item["previous"], None
                elif action == "uninstall":
                    del items[pid]
                else:
                    raise ValueError("无法进行该操作")
            self._save(items)
            return {"ok": True}
