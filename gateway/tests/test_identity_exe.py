"""Unit tests for doubao_gw.identity Doubao.exe discovery."""
from __future__ import annotations

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from doubao_gw import identity


class _FakeKey:
    def __init__(self, value):
        self.value = value

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class _FakeWinreg:
    HKEY_CURRENT_USER = 1
    HKEY_LOCAL_MACHINE = 2

    def __init__(self, values):
        self.values = values

    def OpenKey(self, root, path):
        if root in self.values:
            return _FakeKey(root)
        raise FileNotFoundError(path)

    def QueryValue(self, key, name):
        return self.values[key.value]


class TestFindDoubaoExe(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        patcher = patch.dict(os.environ, {"LOCALAPPDATA": str(self.root / "local")}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        os.environ.pop("DOUBAO_EXE_PATH", None)
        no_registry = patch.dict(sys.modules, {"winreg": _FakeWinreg({})})
        no_registry.start()
        self.addCleanup(no_registry.stop)

    def _make_exe(self, relative):
        path = self.root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("")
        return path

    def test_env_override(self):
        exe = self._make_exe("custom/Doubao.exe")
        os.environ["DOUBAO_EXE_PATH"] = str(exe)
        self.assertEqual(identity.find_doubao_exe(), exe)

    def test_missing_env_override_falls_through(self):
        exe = self._make_exe("local/Doubao/Application/app/Doubao.exe")
        os.environ["DOUBAO_EXE_PATH"] = str(self.root / "missing.exe")
        self.assertEqual(identity.find_doubao_exe(), exe)

    def test_default_local_appdata_path(self):
        exe = self._make_exe("local/Doubao/Application/app/Doubao.exe")
        self.assertEqual(identity.find_doubao_exe(), exe)

    def test_none_when_absent(self):
        self.assertIsNone(identity.find_doubao_exe())

    @unittest.skipUnless(os.name == "nt", "Windows registry only")
    def test_registry_app_path(self):
        exe = self._make_exe("program/Doubao.exe")
        with patch.dict(sys.modules, {"winreg": _FakeWinreg({_FakeWinreg.HKEY_LOCAL_MACHINE: f'"{exe}"'})}):
            self.assertEqual(identity.find_doubao_exe(), exe)


if __name__ == "__main__":
    unittest.main()
