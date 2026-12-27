import json
from pathlib import Path
import subprocess
import sys
import unittest

from tests.unit.test_iteration_gate import HEAD, evidence


class GateCLI(unittest.TestCase):
    def test_gate_cli(self):
        cmd = [sys.executable, "-m", "scripts.iteration_gate", "--head", HEAD]
        for raw, allowed in [(json.dumps(evidence()), True), ("{", False),
                             (json.dumps(dict(evidence(), checks={})), False),
                             (json.dumps(dict(evidence(), paid=True)), False)]:
            result = subprocess.run(cmd, cwd=Path(__file__).resolve().parents[2], input=raw,
                                    encoding="utf-8", capture_output=True, timeout=15)
            self.assertEqual(result.returncode, 0 if allowed else 1)
            self.assertIs(json.loads(result.stdout)["allow"], allowed)
