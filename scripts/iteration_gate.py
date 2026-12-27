"""由可信调度器传入实时 PR、测试与独立审查证据。只判定，不执行合并。"""
import argparse
import json
from pathlib import Path
import re
import sys

CHECKS = (
    "Unit Tests, Syntax & Core E2E (Windows)",
    "UI E2E (Playwright + Edge, Windows)",
    "Secret Leak Scan (Gitleaks)",
)
SENSITIVE = re.compile(
    r"auth|account|secret|token|password|credential|security|session|permission|"
    r"api[_-]?key|billing|payment|proxy|migration|database|backup|restore|"
    r"deploy|release|install|updater|workflow|iteration_|radar_|settings|conftest",
    re.I,
)


def names(value):
    return isinstance(value, list) and bool(value) and all(
        isinstance(item, str) and item.strip() for item in value
    )


def allowed_path(path, kind):
    if (path.casefold() in {"docs/iteration.md","docs/daily-triage-prompt.md","docs/radar-windows.md"}
            or not re.fullmatch(r"[\w./-]+", path)
            or any(not part or part.startswith(".") or part.endswith(".") for part in path.split("/"))
            or SENSITIVE.search(path)):
        return False
    if path.startswith("tests/"):
        return bool(re.fullmatch(r"tests/(unit|integration|e2e)/(test_|e2e_)[\w-]+\.py", path))
    if path == "README.md" or (path.startswith("docs/") and path.endswith(".md")):
        return True
    if kind == "dependency":
        return path == "requirements.txt"
    return kind in ("bugfix", "patch") and path.startswith(
        ("core/", "ui/", "gateways/")
    ) and path.endswith((".py", ".js", ".css", ".html", ".go", ".ts"))


def version_ok(change, kind):
    if not isinstance(change, dict):
        return False
    pair = [change.get(key) for key in ("before", "after")]
    if not all(isinstance(v, str) and re.fullmatch(r"v?\d{1,8}\.\d{1,8}\.\d{1,8}", v) for v in pair):
        return False
    a, b = [tuple(map(int, v.removeprefix("v").split("."))) for v in pair]
    # 0.x 的次版本也可能包含破坏性变化。
    return a < b and a[0] == b[0] and (a[1] == b[1] or (kind == "dependency" and a[0] > 0))


def evaluate(data, head):
    if not isinstance(data, dict) or not isinstance(head, str) or not re.fullmatch(r"[0-9a-f]{40}", head):
        return {"allow": False, "reasons": ["invalid_input"]}
    reasons = []
    if (data.get("head") != head or data.get("base") != "main"
            or data.get("mergeable") is not True or data.get("draft") is not False):
        reasons.append("pr")
    if data.get("paid") is not False:
        reasons.append("paid_requires_user")
    checks = data.get("checks")
    if not isinstance(checks, dict) or not all(
        isinstance(checks.get(name), dict) and checks[name].get("head") == head
        and checks[name].get("conclusion") == "success" for name in CHECKS
    ):
        reasons.append("ci")
    review = data.get("review")
    author = data.get("author")
    if (not isinstance(review, dict) or review.get("head") != head
            or not names([author, review.get("reviewer")])
            or review["reviewer"].strip().casefold() == author.strip().casefold()
            or review.get("approved") is not True or review.get("low_risk") is not True):
        reasons.append("independent_review")
    kind, files = data.get("kind"), data.get("files")
    if (kind not in ("docs", "tests", "bugfix", "patch", "dependency")
            or not names(files) or not all(allowed_path(path, kind) for path in files)):
        reasons.append("scope")
    tests = data.get("tests")
    docs_only = kind == "docs" and names(files) and all(path.endswith(".md") for path in files)
    if (not isinstance(tests, dict) or tests.get("head") != head
            or tests.get("passed") is not True or tests.get("full") is not True
            or (not docs_only and (not names(tests.get("unit")) or not names(tests.get("e2e"))
                or not names(files) or not any(f.startswith("tests/unit/") for f in files)
                or not any(f.startswith("tests/e2e/") for f in files)))):
        reasons.append("tests")
    if names(files) and any(f.startswith("gateways/") or f == "requirements.txt" for f in files):
        build = data.get("build")
        if not isinstance(build, dict) or build.get("head") != head or build.get("passed") is not True:
            reasons.append("candidate")
    versions = data.get("versions")
    if (not isinstance(versions, list) or bool(versions) != (kind in ("dependency", "patch"))
            or not all(version_ok(v, kind) for v in versions)):
        reasons.append("versions")
    return {"allow": not reasons, "head": head, "reasons": reasons}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--head", required=True)
    parser.add_argument("evidence", type=Path, nargs="?")
    args = parser.parse_args()
    try:
        raw = args.evidence.read_bytes() if args.evidence else sys.stdin.buffer.read()
        result = evaluate(json.loads(raw.decode("utf-8-sig")), args.head)
    except (OSError, ValueError, RecursionError):
        result = {"allow": False, "reasons": ["invalid_input"]}
    print(json.dumps(result))
    return 0 if result["allow"] else 1


if __name__ == "__main__":
    sys.exit(main())
