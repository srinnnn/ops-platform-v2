import hashlib
import os
import shutil
import subprocess
from pathlib import Path

import pytest


@pytest.mark.skipif(os.name != "nt" or shutil.which("pwsh") is None, reason="Windows PowerShell package check")
def test_package_hash_check_detects_tampering(tmp_path):
    source = Path(__file__).resolve().parents[1] / "verify-package.ps1"
    shutil.copy2(source, tmp_path / source.name)
    sample = tmp_path / "sample.txt"
    sample.write_text("verified", encoding="utf-8")
    digest = hashlib.sha256(sample.read_bytes()).hexdigest()
    (tmp_path / "checksums.sha256").write_text(f"{digest}  sample.txt\n", encoding="utf-8")

    def check():
        return subprocess.run(["pwsh", "-NoProfile", "-File", str(tmp_path / source.name)],
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=15)

    assert check().returncode == 0
    sample.write_text("modified", encoding="utf-8")
    assert check().returncode != 0
