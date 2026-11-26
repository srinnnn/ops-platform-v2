import importlib.util
from pathlib import Path
import pytest

spec = importlib.util.spec_from_file_location('assembly',Path(__file__).resolve().parents[1] / 'deployment/assemble_frontend.py')
assembly = importlib.util.module_from_spec(spec)
spec.loader.exec_module(assembly)


def test_real_frontend_manifest_and_tampering(tmp_path):
    source = Path(__file__).resolve().parents[1] / 'image_naming_ui/dist'
    manifest = assembly.assemble(source,tmp_path)
    assert assembly.verify(tmp_path) == manifest
    (tmp_path/'app.js').write_text('changed')
    with pytest.raises(ValueError,match='integrity mismatch'):
        assembly.verify(tmp_path)


def test_incomplete_frontend_does_not_touch_destination(tmp_path):
    source = tmp_path/'source';source.mkdir()
    target = tmp_path/'target';target.mkdir()
    sentinel = target/'index.html';sentinel.write_text('keep')
    with pytest.raises(ValueError,match='Incomplete'):
        assembly.assemble(source,target)
    assert sentinel.read_text() == 'keep'
