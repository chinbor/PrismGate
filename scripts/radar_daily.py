"""共享日报领取、正文暂存与消息回查。"""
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


def pending(db, day):
    if not db.exists():
        return None
    with closing(sqlite3.connect(db, timeout=10)) as conn:
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='outbox'").fetchone():
            return None
        return conn.execute("SELECT marker,body,anchor FROM outbox WHERE day=? AND confirmed IS NULL", (day,)).fetchone()


def stage(db, owner, body, now, anchor=None):
    day = dt.datetime.fromtimestamp(now, TAIPEI).date().isoformat()
    with closing(sqlite3.connect(db, timeout=10)) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        if not conn.execute("UPDATE runs SET started=? WHERE day=? AND owner=? AND done=0 AND started>?",
                            (now, day, owner, now - LEASE)).rowcount:
            raise ValueError("执行权已失效")
        if body:
            marker = f"日报编号 {day}-{uuid.uuid4().hex[:12]}"
            conn.execute("INSERT INTO outbox(day,marker,body,generated,anchor) VALUES(?,?,?,?,?)",
                         (day, marker, body, now, anchor))
        if not conn.execute("UPDATE outbox SET attempted=? WHERE day=? AND confirmed IS NULL "
                            "AND (attempted IS NULL OR attempted<=?)", (now, day, now - LEASE)).rowcount:
            raise ValueError("无可发送的日报或已在发送")
        text, marker = conn.execute("SELECT body,marker FROM outbox WHERE day=?", (day,)).fetchone()
        return text + "\n\n" + marker


def reconcile(db, day, thread, cli, now, run=subprocess.run):
    item = pending(db, day)
    if not item:
        return "clear"
    marker, body, anchor = item
    result = run([str(cli), "thread", "show", thread, "--messages", "100", "--json"],
                 cwd=ROOT, capture_output=True, check=True, timeout=60)
    data = json.loads(result.stdout)
    if data["thread"]["threadId"] != thread or data.get("error"):
        return "unknown"
    messages = data["messages"]
    if any(m["role"] == "assistant" and ((m["text"] or "").strip().endswith(marker)
           or (anchor and m.get("runId") == anchor and (m["text"] or "").strip() == body))
           for m in messages):
        with closing(sqlite3.connect(db, timeout=10)) as conn, conn:
            conn.execute("PRAGMA secure_delete=ON")
            conn.execute("UPDATE outbox SET confirmed=?, body='' "
                         "WHERE day=? AND marker=? AND confirmed IS NULL",
                         (now, day, marker))
            conn.execute("UPDATE runs SET done=1 WHERE day=?", (day,))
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
        conn.execute("CREATE TABLE IF NOT EXISTS outbox(day TEXT PRIMARY KEY, marker TEXT UNIQUE, "
                     "body TEXT NOT NULL, generated REAL, attempted REAL, confirmed REAL, anchor TEXT)")
        row = conn.execute("SELECT started,done FROM runs WHERE day=?", (day,)).fetchone()
        if row and (row[1] or now - row[0] < LEASE):
            return {"day": day, "status": "done" if row[1] else "busy"}
        draft = conn.execute("SELECT 1 FROM outbox WHERE day=?", (day,)).fetchone()
        if draft and not retry:
            return {"day": day, "status": "busy"}
        owner = uuid.uuid4().hex
        conn.execute("INSERT OR REPLACE INTO runs(day,owner,started) VALUES(?,?,?)", (day, owner, now))
        return {"day": day, "status": "resend" if draft else "ready", "owner": owner, "recovery": bool(row)}


def complete(db, owner, success):
    with closing(sqlite3.connect(db, timeout=10)) as conn, conn:
        query = "UPDATE runs SET done=1" if success else "UPDATE runs SET started=0"
        if not conn.execute(query + " WHERE owner=? AND done=0", (owner,)).rowcount:
            raise ValueError("本次执行已过期或已完成，请勿重复发送")


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser()
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--finish")
    action.add_argument("--prepare")
    action.add_argument("--resend")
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
    if args.prepare or args.resend:
        anchor = None
        if args.prepare and not args.test_dir:
            if not args.thread:
                parser.error("--prepare requires --thread")
            raw = command(str(Path.home() / ".t3/bin/t3.cmd"), "thread", "show", args.thread,
                          "--messages", "0", "--json")
            info = json.loads(raw)["thread"]
            if info["threadId"] != args.thread or not info["activeRunId"]:
                parser.error("无法确认发送来源")
            anchor = info["activeRunId"]
        body = sys.stdin.buffer.read().decode("utf-8-sig").strip() if args.prepare else None
        if args.prepare and not body:
            parser.error("日报正文不可为空")
        print(stage(db, args.prepare or args.resend, body, time.time(), anchor))
        return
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
            if (directory / "iteration.sqlite3").exists():
                from scripts.iteration import summary, transaction
                with transaction(directory) as queue:
                    ticket["report"]["iteration"] = summary(queue, time.time())
        except BaseException:
            complete(db, ticket["owner"], False)
            raise
    print(json.dumps(ticket, ensure_ascii=False))


if __name__ == "__main__":
    main()
