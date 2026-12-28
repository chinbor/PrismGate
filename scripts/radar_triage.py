"""从本机工作树生成每日候选，处理记录仅保存在 Git 公共目录。"""
import argparse
import contextlib
import datetime as dt
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time

from scripts import daily_radar as radar

ROOT = Path(__file__).resolve().parents[1]
STATES = ("pending", "urgent", "verify", "deferred", "ignored", "done")
VERIFY_STATES = ("verify", "verified", "excluded")


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def command(*args):
    return subprocess.check_output(args, cwd=ROOT, encoding="utf-8", stderr=subprocess.PIPE).strip()


def save(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp_name = None
    try:
        with tempfile.NamedTemporaryFile("w", dir=path.parent, encoding="utf-8", delete=False) as f:
            tmp_name = f.name
            json.dump(data, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        for attempt in range(20):
            try:
                os.replace(tmp_name, path)
                tmp_name = None
                return
            except PermissionError:
                if attempt == 19:
                    raise
                time.sleep(0.02)
    finally:
        if tmp_name and os.path.exists(tmp_name):
            try:
                os.unlink(tmp_name)
            except OSError:
                pass


@contextlib.contextmanager
def history_lock(path, timeout=5.0):
    path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = path.with_name(path.name + ".lock")
    deadline = time.monotonic() + timeout
    fd = None
    while True:
        try:
            fd = os.open(lock_path, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
            break
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(lock_path) > 30:
                    os.unlink(lock_path)
                    continue
            except OSError:
                pass
            if time.monotonic() >= deadline:
                raise TimeoutError(f"等待巡检历史锁超时: {lock_path}")
            time.sleep(0.02)
    try:
        os.write(fd, str(os.getpid()).encode("ascii"))
        os.close(fd)
        fd = None
        yield
    finally:
        if fd is not None:
            os.close(fd)
        try:
            os.unlink(lock_path)
        except OSError:
            pass


def baseline_matches(recorded, actual):
    a, b = (recorded or "").strip().lower(), (actual or "").strip().lower()
    if not a or not b:
        return False
    if a == b:
        return True
    short, full = (a, b) if len(a) <= len(b) else (b, a)
    return len(short) >= 7 and full.startswith(short)


def verification_id(gateway, capability):
    return f"verify/{gateway.strip()}/{capability.strip()}"


def set_verification(history, gateway, baseline, capability, status, evidence_text="", pending_checks=(), now=None):
    gateway = gateway.strip()
    baseline = baseline.strip()
    capability = capability.strip()
    if not gateway or not baseline or not capability or "/" in gateway or "/" in capability:
        raise ValueError("gateway、baseline、capability 不能为空，且 gateway/capability 不得含 /")
    if status not in VERIFY_STATES:
        raise ValueError(f"未知验收状态 {status}，可用状态 {VERIFY_STATES}")
    cleaned_evidence = (evidence_text or "").strip()
    cleaned_pending = []
    if status == "verify":
        for item in pending_checks or ():
            text = str(item).strip()
            if text and text not in cleaned_pending:
                cleaned_pending.append(text)
    vid = verification_id(gateway, capability)
    verifications = history.setdefault("verifications", {})
    old = verifications.get(vid, {})
    same_payload = (
        old.get("gateway") == gateway
        and old.get("baseline") == baseline
        and old.get("capability") == capability
        and old.get("status") == status
        and old.get("offline_evidence", "") == cleaned_evidence
        and old.get("pending_checks", []) == cleaned_pending
    )
    if same_payload:
        return vid, False
    stamp = (now or radar._utc_now()).isoformat()
    decisions = list(old.get("decisions", []))
    if old.get("status") != status or old.get("baseline") != baseline:
        decisions.append([stamp, status, baseline])
    verifications[vid] = {
        "gateway": gateway,
        "baseline": baseline,
        "capability": capability,
        "status": status,
        "offline_evidence": cleaned_evidence,
        "pending_checks": cleaned_pending,
        "updated_at": stamp,
        "decisions": decisions,
    }
    return vid, True


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode()).hexdigest()[:24]


def evidence(folder):
    info = {"folder": folder.is_dir()}
    if (folder / "version.json").exists():
        info["source_version"] = read(folder / "version.json").get("version")
    build = folder / "build.ps1"
    if build.exists():
        match = re.search(r"\$revision\s*=\s*['\"]([a-f0-9]{40})", build.read_text(encoding="utf-8-sig"))
        tag = re.search(r"--branch (v[\w.-]+)", build.read_text(encoding="utf-8-sig"))
        if tag:
            info["build_tag"] = tag[1]
        if match:
            info["build_pin"] = match[1]
    for binary in sorted(folder.glob("*.exe")):
        try:
            meta = command("go", "version", "-m", str(binary))
        except (OSError, subprocess.CalledProcessError):
            info["binary_unknown"] = True
            continue
        for key, pattern in (("binary_version", r"\bmod\s+\S+\s+(v[\w.+-]+)"),
                             ("revision", r"vcs.revision=(\w+)"), ("modified", r"vcs.modified=(true|false)")):
            match = re.search(pattern, meta)
            if match:
                info[key] = match[1]
    return info


def docs_only(up):
    files = up.get("changed_files", [])
    return (0 < len(files) < 300 and not up.get("truncated_commits")
            and not any(c.get("high_signal") for c in up.get("commits", []))
            and all(re.fullmatch(r"(?:.*/)?README(?:[_.][\w-]+)?\.md|frontend/public/spon(?:ner|sor)/[^/]+\.(?:png|jpg|webp)",
                                 name, re.I) for name in files))


def board_checks(board, live, now):
    warnings = []
    stamp = radar._parse_iso(board.get("generated_at"))
    if not stamp or not dt.timedelta(0) <= now - stamp <= dt.timedelta(hours=36):
        warnings.append("看板缺失、时间异常或超过 36 小时")
    if board.get("json_truncated"):
        warnings.append("看板快照截断")
    if board.get("self_repo") != live["self_repo"]:
        warnings.append("看板仓库不符")
    remote = {u["id"]: u for u in board.get("upstreams", [])}
    for up in live["upstreams"]:
        old = remote.pop(up["id"], {})
        for field in ("repo", "synced_sha", "branch"):
            if old.get(field) != up.get(field):
                warnings.append(f"{up['id']} 看板缺项或 {field} 不一致")
                break
        if old.get("error"):
            warnings.append(f"{up['id']} 看板采集异常")
    warnings.extend(f"看板多出 {key}" for key in remote)
    previous = board.get("self", {})
    if previous.get("error") or previous.get("comment_errors"):
        warnings.append("看板本仓采集不完整")
    for kind in ("issues", "prs"):
        a, b = ({x["number"] for x in source.get(kind, [])} for source in (previous, live["self"]))
        if a != b:
            warnings.append(f"{kind} 看板 {len(a)}，实时 {len(b)}，差异 {sorted(a ^ b)}")
    for feed in board.get("social", []):
        if feed.get("error"):
            warnings.append(f"{feed['id']} 看板采集异常")
    return warnings


def triage(snapshot, services, history, root=ROOT, show_all=False):
    report = {"warnings": [], "gateways": {}, "feeds": {}, "items": [], "hidden": 0, "filtered": []}
    warnings = report["warnings"]
    records = history.setdefault("records", {})

    def add(key, signal, category, details, urgent=False, comments=()):
        old = records.get(key, {})
        # 评论滑出回溯窗口时沿用水位，避免把旧决定重新打开。
        watermark = max([old.get("comment_at", "")] + [
            c.get("updated_at") or c.get("created_at") or "" for c in comments])
        fingerprint = digest([signal, watermark])
        changed = old.get("fingerprint") != fingerprint
        state = "pending" if changed else old["state"]
        if changed:
            records[key] = {"fingerprint": fingerprint, "comment_at": watermark,
                            "state": state, "decisions": old.get("decisions", [])}
        if show_all or changed or old.get("notify") or state in ("urgent", "verify") or (urgent and state == "pending"):
            report["items"].append({"id": key, "state": state, "category": category,
                                    "change": "new" if not old else "changed" if changed else
                                    "decision" if old.get("notify") else "ongoing", "details": details})
            records[key].pop("notify", None)
        else:
            report["hidden"] += 1

    folders = {s["id"]: root / s["folder"].replace("\\", "/") for s in services}
    for up in snapshot["upstreams"]:
        key = up["id"]
        if key not in folders:
            warnings.append(f"{key} 未注册或重复")
            continue
        local = evidence(folders.pop(key))
        base = up.get("synced_sha")
        report["gateways"][key] = {**local, "baseline": base, "ahead": up["ahead_by"],
                                    "latest": (up.get("latest_release") or {}).get("tag")}
        if not local["folder"] or not base or up.get("error") or up.get("mode") != "compare":
            warnings.append(f"{key} 目录、基线或采集异常 {up.get('error', '')}")
        if local.get("build_pin", base) != base:
            warnings.append(f"{key} 构建锁与基线不符")
        if up.get("truncated_commits") or len(up.get("changed_files", [])) >= 300:
            warnings.append(f"{key} 提交或文件清单可能截断")
        releases = [r["tag"] for r in up.get("releases", [])
                    if r["tag"].lstrip("v") not in (str(local.get("source_version", "")).lstrip("v"),
                                                    local.get("binary_version", "").lstrip("v"),
                                                    local.get("build_tag", "").lstrip("v"))]
        commits = up["commits"]
        if docs_only(up):
            report["filtered"].append(key)
            commits = []
        if commits or releases:
            urgent = any(c["high_signal"] for c in commits)
            add("upstream/" + key, [base, [c["sha"] for c in commits], releases, local],
                "风险待核实" if urgent else "上游待评估",
                {"commits": commits[:15], "releases": releases, "files": up["changed_files"][:25]}, urgent)
    warnings.extend(f"{key} 巡检源缺失" for key in folders)
    upstream_items = {item["id"]: item for item in report["items"] if item["id"].startswith("upstream/")}
    for vid, entry in (history.get("verifications") or {}).items():
        if not isinstance(entry, dict):
            continue
        gateway = entry.get("gateway", "")
        if gateway not in report["gateways"]:
            continue
        status = entry.get("status", "")
        capability = entry.get("capability", "")
        recorded_base = entry.get("baseline", "")
        if status == "excluded":
            report["gateways"][gateway].setdefault("excluded_capabilities", []).append(capability)
            continue
        current_base = report["gateways"][gateway].get("baseline", "")
        if not baseline_matches(recorded_base, current_base):
            warnings.append(f"{gateway}/{capability} 验收记录基线 {recorded_base} 与当前 {current_base} 不符，旧结论已失效")
            report["gateways"][gateway].setdefault("stale_verifications", []).append(vid)
            continue
        if status == "verified":
            report["gateways"][gateway].setdefault("verified_capabilities", []).append(capability)
            report["hidden"] += 1
            continue
        if status == "verify":
            detail = {
                "gateway": gateway,
                "baseline": recorded_base,
                "capability": capability,
                "offline_evidence": entry.get("offline_evidence", ""),
                "pending_checks": list(entry.get("pending_checks", [])),
                "updated_at": entry.get("updated_at", ""),
            }
            report["gateways"][gateway].setdefault("pending_verifications", []).append(detail)
            upstream_key = "upstream/" + gateway
            if upstream_key in upstream_items:
                upstream_items[upstream_key]["details"].setdefault("verifications", []).append(detail)
            else:
                report["items"].append({
                    "id": vid,
                    "state": "verify",
                    "category": "待实机验收",
                    "change": "ongoing",
                    "details": detail,
                })
    own = snapshot["self"]
    if own.get("error"):
        warnings.append(own["error"])
    for kind in ("issues", "prs"):
        for row in own[kind]:
            bot = row["author"].startswith("dependabot")
            urgent = any(label.lower() in ("critical", "security", "p0", "urgent") for label in row["labels"])
            add(f"{kind}/{row['number']}", [row["updated_at"], row["title"], row["labels"]],
                "依赖更新" if bot else "用户反馈" if kind == "issues" else "代码变更", row, urgent,
                row.get("latest_comments", []))
    for feed in snapshot["social"]:
        report["feeds"][feed["id"]] = ("未启用" if not feed["enabled"] else
                                       "失败" if feed["error"] else len(feed["items"]))
        if feed["error"]:
            warnings.append(f"{feed['id']} 采集失败")
        for item in feed["items"]:
            add("social/" + digest(item["url"] or item["title"]), item, "社区反馈", item)
    return report


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser()
    parser.add_argument("--state", type=Path)
    parser.add_argument("--snapshot", type=Path)
    parser.add_argument("--board", type=Path)
    parser.add_argument("--all", action="store_true")
    parser.add_argument("--evidence", default="")
    parser.add_argument("--pending", action="append", default=[])
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--record", action="store_true")
    action.add_argument("--set", nargs=2, metavar=("ID", "STATE"))
    action.add_argument("--verify", nargs=4, metavar=("GATEWAY", "BASELINE", "CAPABILITY", "STATUS"))
    action.add_argument("--list", action="store_true")
    args = parser.parse_args()
    path = args.state or ROOT / command("git", "rev-parse", "--git-common-dir") / "radar-history.json"
    history = read(path) if path.exists() else {"records": {}}
    if args.list:
        print(json.dumps(history, ensure_ascii=False))
        return
    if args.set:
        key, state = args.set
        with history_lock(path):
            history = read(path) if path.exists() else {"records": {}}
            if key not in history.get("records", {}) or state not in STATES:
                parser.error(f"未知条目或状态，可用状态 {STATES}")
            entry = history["records"][key]
            if entry["state"] != state:
                entry.update(state=state, notify=True)
                entry.setdefault("decisions", []).append([radar._utc_now().isoformat(), state, entry["fingerprint"]])
                save(path, history)
        return
    if args.verify:
        gateway, baseline, capability, status = args.verify
        with history_lock(path):
            history = read(path) if path.exists() else {"records": {}}
            try:
                _, changed = set_verification(
                    history, gateway, baseline, capability, status,
                    evidence_text=args.evidence, pending_checks=args.pending,
                )
            except ValueError as exc:
                parser.error(str(exc))
            if changed:
                save(path, history)
        return
    cfg = ROOT / "config/radar-sources.json"
    if args.snapshot:
        snapshot = read(args.snapshot)
        board = read(args.board) if args.board else snapshot
    else:
        settings = read(cfg)
        try:
            issues = json.loads(command("gh", "issue", "list", "--repo", settings["self_repo"],
                                        "--label", settings["board_label"], "--state", "open",
                                        "--limit", "1", "--json", "number,title,updatedAt,body"))
            board = json.loads(issues[0]["body"].rsplit("```json\n", 1)[1].split("\n```", 1)[0])
        except (IndexError, ValueError, subprocess.CalledProcessError):
            board = {}
        token = os.getenv("GITHUB_TOKEN") or command("gh", "auth", "token")
        snapshot, _ = radar.run_radar(str(cfg), token=token)
    report = triage(snapshot, read(ROOT / "config/services.json"), history, show_all=args.all)
    dirty = command("git", "status", "--porcelain", "--", "gateways", "config/radar-sources.json")
    for service in read(ROOT / "config/services.json"):
        folder = service["folder"].replace("\\", "/")
        if folder + "/" in dirty:
            report["gateways"].setdefault(service["id"], {})["uncommitted"] = True
    if "config/radar-sources.json" in dirty:
        report["warnings"].append("本地巡检配置有未提交修改，核实基线是否已验收")
    report["warnings"] += board_checks(board, snapshot, radar._utc_now())
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)
    if args.record:
        with history_lock(path):
            if path.exists():
                latest = read(path)
                if "verifications" in latest:
                    history["verifications"] = latest["verifications"]
            save(path, history)


if __name__ == "__main__":
    main()
