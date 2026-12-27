import unittest

from scripts.iteration_gate import CHECKS, evaluate


HEAD = "a" * 40


def evidence():
    return {
        "head": HEAD, "base": "main", "draft": False, "mergeable": True,
        "kind": "dependency", "author": "developer", "paid": False,
        "files": ["requirements.txt", "tests/unit/test_demo.py", "tests/e2e/e2e_demo.py"],
        "build": {"head": HEAD, "passed": True},
        "versions": [{"before": "1.1.0", "after": "1.2.0"}],
        "checks": {name: {"head": HEAD, "conclusion": "success"} for name in CHECKS},
        "review": {"head": HEAD, "reviewer": "reviewer", "approved": True, "low_risk": True},
        "tests": {"head": HEAD, "full": True, "passed": True, "unit": ["unit1"], "e2e": ["e2e1"]},
    }


class GateTests(unittest.TestCase):
    def test_required_fields_and_head(self):
        self.assertTrue(evaluate(evidence(), HEAD)["allow"])
        for field in evidence():
            data = evidence()
            del data[field]
            self.assertFalse(evaluate(data, HEAD)["allow"], field)
        self.assertFalse(evaluate(evidence(), "b" * 40)["allow"])
        for group in ("review", "tests", *CHECKS):
            data = evidence()
            (data["checks"] if group in CHECKS else data)[group]["head"] = "b" * 40
            self.assertFalse(evaluate(data, HEAD)["allow"], group)

    def test_high_risk(self):
        for path in ["core/auth.py", "tests/../core/a.py", ".github/workflows/ci.yml",
                     "tests/unit/test_password.py", "config/settings.json"]:
            data = evidence()
            data["kind"], data["versions"], data["files"][0] = "bugfix", [], path
            self.assertFalse(evaluate(data, HEAD)["allow"], path)
        for before, after in [("1.0.1", "2.0.0"), ("1.0.0", "latest"), ("0.1.0", "0.2.0"),
                              ("1.0.1", "1.0.0")]:
            data = evidence()
            data["versions"] = [dict(before=before, after=after)]
            self.assertFalse(evaluate(data, HEAD)["allow"])

    def test_independent_and_complete(self):
        for key, patch in [("review", {"reviewer": "DEVELOPER "}), ("review", {"low_risk": False}),
                           ("tests", {"e2e": []}), ("tests", {"full": False})]:
            data = evidence()
            data[key].update(patch)
            self.assertFalse(evaluate(data, HEAD)["allow"])
        self.assertFalse(evaluate(dict(evidence(), paid=True), HEAD)["allow"])

class GuardTests(unittest.TestCase):
    def test_control_files_and_candidate(self):
        for change in (dict(files=["docs/iteration.md"], kind="docs", versions=[]),
                       dict(build={"head": "0"*40, "passed": True})):
            self.assertFalse(evaluate(dict(evidence(), **change), HEAD)["allow"])
