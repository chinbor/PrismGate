"""共享日报领取、仅聊天投递与消息回查。"""
import argparse
from contextlib import closing
import datetime as dt
import json
import re
from pathlib import Path
import sqlite3
import subprocess
import sys
import time
import uuid

from scripts.radar_triage import ROOT, command

TAIPEI = dt.timezone(dt.timedelta(hours=8))
LEASE = 1800


def instructions(day):
    return (f"只在当前聊天发一条消息，首行严格使用「## {day} 每日迭代清单」。"
            "汇总当天自动任务、近期反馈和未完成项，去重后只分两栏："
            "「可自动处理」列出我能直接做的事、已完成结果、在途负责人和下一步，避免重复派发；"
            "「需要你判断」只列确需用户选择的事项，每项说明影响、推荐方案及需要的决定。"
            "没有待决事项时写「今天无需你操作」。采集缺口列入自动排查，禁止混作无更新。"
            "禁止写入清单正文、草稿、附件或快照，不输出编号、内部凭证。")


def pending(db, day):
    if not db.exists():
        return None
    with closing(sqlite3.connect(db, timeout=10)) as conn:
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='receipts'").fetchone():
            return None
        return conn.execute("SELECT r.owner,m.anchor FROM runs r JOIN receipts m ON r.owner=m.owner "
                            "WHERE day=? AND done=0", (day,)).fetchone()


def expect_message(db, owner, anchor):
    with closing(sqlite3.connect(db, timeout=10)) as conn, conn:
        if not anchor or not conn.execute(
                "INSERT INTO receipts SELECT owner,? FROM runs WHERE owner=? AND done=0",
                (anchor, owner)).rowcount:
            raise ValueError("没有有效的聊天执行记录")


def reconcile(db, day, thread, cli, now, run=subprocess.run):
    item = pending(db, day)
    if not item:
        return "clear"
    owner, anchor = item
    result = run([str(cli), "thread", "show", thread, "--messages", "100", "--json"],
                 cwd=ROOT, capture_output=True, check=True, timeout=60)
    data = json.loads(result.stdout)
    if data["thread"]["threadId"] != thread or data.get("error"):
        return "unknown"
    messages = data["messages"]
    heading = f"## {day} 每日迭代清单"
    if any(m["role"] == "assistant" and m.get("runId") == anchor
           and (m.get("text") or "").strip().splitlines()[:1] == [heading] for m in messages):
        complete(db, owner, True)
        return "done"
    if not messages or (len(messages) >= 100 and not any(anchor and m.get("runId") == anchor for m in messages)):
        return "unknown"
    return "retry"


def reserve(db, now, *, retry=False):
    day = dt.datetime.fromtimestamp(now, TAIPEI).date().isoformat()
    with closing(sqlite3.connect(db, timeout=10)) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("CREATE TABLE IF NOT EXISTS runs(day TEXT PRIMARY KEY, owner TEXT UNIQUE, "
                     "started REAL, done INTEGER DEFAULT 0)")
        conn.execute("PRAGMA secure_delete=ON")
        conn.execute("DROP TABLE IF EXISTS outbox")
        conn.execute("CREATE TABLE IF NOT EXISTS receipts(owner TEXT PRIMARY KEY, anchor TEXT NOT NULL)")
        row = conn.execute("SELECT started,done FROM runs WHERE day=?", (day,)).fetchone()
        if row and (row[1] or now - row[0] < LEASE):
            return {"day": day, "status": "done" if row[1] else "busy"}
        awaiting = conn.execute("SELECT 1 FROM receipts JOIN runs USING(owner) WHERE day=?", (day,)).fetchone()
        if awaiting and not retry:
            return {"day": day, "status": "busy"}
        conn.execute("DELETE FROM receipts WHERE owner IN (SELECT owner FROM runs WHERE day=?)", (day,))
        owner = uuid.uuid4().hex
        conn.execute("INSERT OR REPLACE INTO runs(day,owner,started) VALUES(?,?,?)", (day, owner, now))
        return {"day": day, "status": "ready", "owner": owner, "recovery": bool(row)}


def complete(db, owner, success):
    with closing(sqlite3.connect(db, timeout=10)) as conn, conn:
        query = "UPDATE runs SET done=1" if success else "UPDATE runs SET started=0"
        if not conn.execute(query + " WHERE owner=? AND done=0", (owner,)).rowcount:
            raise ValueError("本次执行已过期或已完成，请勿重复发送")
        conn.execute("DELETE FROM receipts WHERE owner=?", (owner,))


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser()
    parser.add_argument("--finish")
    parser.add_argument("--thread")
    parser.add_argument("--snapshot", type=Path, help="离线测试，须指定独立目录")
    parser.add_argument("--test-dir", type=Path)
    args = parser.parse_args()
    if args.snapshot and not args.test_dir:
        parser.error("--snapshot requires --test-dir")
    directory = args.test_dir or ROOT / command("git", "rev-parse", "--git-common-dir")
    db = directory / "radar-daily.sqlite3"
    if args.thread and not re.fullmatch(r"mcp:[0-9a-f-]{36}", args.thread):
        parser.error("invalid thread")
    if args.finish and not args.test_dir:
        parser.error("仅离线测试允许 --finish，正式日报须回查消息")
    if args.finish:
        complete(db, args.finish, True)
        print("done")
        return
    now = time.time()
    day = dt.datetime.fromtimestamp(now, TAIPEI).date().isoformat()
    retry = False
    if pending(db, day) and args.thread:
        state = reconcile(db, day, args.thread, Path.home() / ".t3/bin/t3.cmd", now)
        retry = state == "retry"
    ticket = reserve(db, now, retry=retry)
    if ticket["status"] == "ready":
        cmd = [sys.executable, "-m", "scripts.radar_triage", "--record"]
        if args.test_dir:
            cmd.extend(["--state", str(directory / "radar-history.json")])
        if args.snapshot:
            cmd.extend(["--snapshot", str(args.snapshot)])
        if ticket["recovery"]:
            cmd.append("--all")
        try:
            raw = subprocess.check_output(cmd, cwd=ROOT, timeout=600, encoding="utf-8")
            ticket["report"] = json.loads(raw)
            ticket["instructions"] = instructions(day)
            if args.thread and not args.test_dir:
                info = json.loads(command(str(Path.home() / ".t3/bin/t3.cmd"), "thread", "show",
                                          args.thread, "--messages", "0", "--json"))["thread"]
                if info["threadId"] != args.thread:
                    raise ValueError("线程不匹配")
                expect_message(db, ticket["owner"], info["activeRunId"])
            if (directory / "iteration.sqlite3").exists():
                from scripts.iteration import summary, transaction
                with transaction(directory) as queue:
                    ticket["report"]["iteration"] = summary(queue, time.time())
        except BaseException:
            complete(db, ticket["owner"], False)
            raise
    if not args.test_dir:
        ticket.pop("owner", None)
    print(json.dumps(ticket, ensure_ascii=False))


if __name__ == "__main__":
    main()
