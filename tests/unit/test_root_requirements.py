# -*- coding: utf-8 -*-
"""根 requirements.txt 桌面依赖下限，以及 Flow2API / 便携包隔离契约。"""
from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ROOT_REQ = ROOT / "requirements.txt"
FLOW_REQ = ROOT / "gateways" / "Flow2API" / "requirements.txt"
VIDS_REQ = ROOT / "gateways" / "Vids2API" / "requirements.txt"
RELEASE_WF = ROOT / ".github" / "workflows" / "release-windows.yml"

_REQ_RE = re.compile(
    r"^\s*(?P<name>[A-Za-z0-9_.-]+)(?:\[[^\]]+\])?\s*(?P<op>==|>=|<=|~=|>|<)\s*(?P<ver>[A-Za-z0-9_.+-]+)"
)


def _parse_req_file(path: Path) -> dict[str, tuple[str, str]]:
    parsed: dict[str, tuple[str, str]] = {}
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.split("#", 1)[0].strip()
        if not line:
            continue
        match = _REQ_RE.match(line)
        if not match:
            continue
        parsed[match.group("name").lower()] = (match.group("op"), match.group("ver"))
    return parsed


def _version_tuple(text: str) -> tuple[int, ...]:
    parts: list[int] = []
    for item in text.split("."):
        digits = "".join(ch for ch in item if ch.isdigit())
        if not digits:
            break
        parts.append(int(digits))
    return tuple(parts)


class RootRequirementsContractTests(unittest.TestCase):
    def test_desktop_floors_match_verified_combo(self):
        req = _parse_req_file(ROOT_REQ)
        self.assertEqual(req["pywebview"], (">=", "6.2.1"))
        self.assertEqual(req["pystray"], (">=", "0.19.5"))
        self.assertEqual(req["pillow"], (">=", "13.0.0"))

    def test_desktop_bcrypt_floor_updated_and_colab_floor_not_raised(self):
        req = _parse_req_file(ROOT_REQ)
        self.assertEqual(req["bcrypt"], (">=", "5.1.0"))
        self.assertEqual(req["google-colab-cli"], (">=", "0.1.0"))

    def test_flow2api_keeps_isolated_pydantic_and_bcrypt_pins(self):
        flow = _parse_req_file(FLOW_REQ)
        vids = _parse_req_file(VIDS_REQ)
        self.assertEqual(flow["pydantic"], ("==", "2.10.4"))
        self.assertEqual(flow["bcrypt"], ("==", "4.2.1"))
        self.assertEqual(vids["pydantic"], ("==", "2.10.4"))
        self.assertGreaterEqual(_version_tuple(flow["pillow"][1]), (10, 0, 0))

    def test_portable_release_rewrites_pydantic_before_mixing_colab_cli(self):
        workflow = RELEASE_WF.read_text(encoding="utf-8")
        self.assertIn("pydantic==2.10.4", FLOW_REQ.read_text(encoding="utf-8"))
        self.assertIn("pydantic>=2.12.5,<3.0.0", workflow)
        self.assertIn("google-colab-cli", workflow)
        self.assertIn("scripts/windows_portable_deps.py check-runtime", workflow)
        self.assertNotIn("过滤可选的 playwright", workflow)
        self.assertIn("playwright>=1.40.0", FLOW_REQ.read_text(encoding="utf-8"))
        self.assertLess(
            workflow.index("pydantic>=2.12.5,<3.0.0"),
            workflow.rindex("google-colab-cli"),
        )
        self.assertIn("pip install -r requirements.txt", workflow)
        self.assertIn("node desktop/stage.mjs", workflow)
        self.assertIn("npm run build", workflow)
        self.assertNotIn("pyinstaller --", workflow)

    def test_installed_desktop_packages_meet_floors_when_present(self):
        try:
            from importlib.metadata import PackageNotFoundError, version
        except ImportError:  # pragma: no cover
            self.skipTest("importlib.metadata unavailable")
        floors = {
            "pywebview": "6.2.1",
            "pystray": "0.19.5",
            "Pillow": "13.0.0",
        }
        missing = []
        for name, floor in floors.items():
            try:
                installed = version(name)
            except PackageNotFoundError:
                missing.append(name)
                continue
            self.assertGreaterEqual(
                _version_tuple(installed),
                _version_tuple(floor),
                msg=f"{name} {installed} < {floor}",
            )
        if missing and len(missing) == len(floors):
            self.skipTest("桌面依赖未安装，仅校验 requirements 契约")


if __name__ == "__main__":
    unittest.main()
