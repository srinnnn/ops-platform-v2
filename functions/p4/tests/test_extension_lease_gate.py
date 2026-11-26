import subprocess
from pathlib import Path

import pytest


@pytest.mark.parametrize('tool', ['rapido', 'columbia'])
def test_original_extension_binding_rechecks_before_action(tool):
    root = Path(__file__).resolve().parents[1]
    result = subprocess.run(['node', str(root / 'integration/extension_lease_gate.mjs'),
                             str(root / 'tools' / tool), tool],
                            capture_output=True, text=True, encoding='utf-8', timeout=20)
    assert result.returncode == 0, result.stderr
    assert 'EXTENSION_LEASE_GATE_SYNTHETIC_OK' in result.stdout
