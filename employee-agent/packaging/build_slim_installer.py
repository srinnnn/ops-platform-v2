"""Package an existing, verified offline release without changing installed bytes."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

HERE = Path(__file__).resolve().parent
AGENT = HERE.parent
ORIGINAL_AGENT = 'da6637756eb14f88f02061325d225b8e0e98805dba0e68d5166a6b846631f0d9'
ORIGINAL_PAYLOAD = '01eefe5b303562f296503b1e81e23ad78b1fdf584f52e0ab644a533ae724d83c'
sys.path.insert(0, str(AGENT))
from review_payload import verify_payload, payload_slot, DIRECTORY
from slim_transport import restore, digest
from packaging_limits import require_installer_size


def build(release, prepared_transport, output):
    release, prepared_transport, output = Path(release), Path(prepared_transport), Path(output)
    if os.name != 'nt' or not output.is_absolute() or output.exists():
        raise ValueError('NEW_WINDOWS_OUTPUT_REQUIRED')
    from build import verify_locked_versions
    dependencies = verify_locked_versions()
    record = json.loads((release / 'review-release.json').read_text('utf8'))
    if set(record) != {'format_version', 'agent_sha256', 'payload_sha256'} or record['format_version'] != 1:
        raise ValueError('INVALID_ORIGINAL_RELEASE')
    if record['agent_sha256'] != ORIGINAL_AGENT or record['payload_sha256'] != ORIGINAL_PAYLOAD or digest(release / 'agent.exe') != ORIGINAL_AGENT:
        raise ValueError('ORIGINAL_AGENT_CHANGED')
    verify_payload(release / DIRECTORY / payload_slot(record['payload_sha256']), record['payload_sha256'])
    output.mkdir(parents=True)
    restored = output / 'restored-verification'
    restored.mkdir()
    transport_sha = digest(prepared_transport)
    restore(prepared_transport, transport_sha, restored)
    originals = {'agent.exe', 'review-release.json'} | {
        p.relative_to(release).as_posix() for p in (release / DIRECTORY).rglob('*') if p.is_file()}
    actual = {p.relative_to(restored).as_posix() for p in restored.rglob('*') if p.is_file()}
    if originals != actual or any(digest(release / name) != digest(restored / name) for name in originals):
        raise ValueError('RESTORED_RELEASE_DIFFERS')
    verify_payload(restored / DIRECTORY / payload_slot(record['payload_sha256']), record['payload_sha256'])
    staging = output / 'stub-source'
    staging.mkdir()
    sources = {}
    for source in [HERE / 'slim_setup_entry.py', HERE / 'slim_transport.py', HERE / 'installer.py', HERE/'client_layout.py'] + [
            AGENT / name for name in ('review_payload.py', 'review_startup.py', 'native_buttons.py', 'desktop_theme.py', 'version.py')]:
        target = staging / source.name
        shutil.copyfile(source, target)
        sources[str(source)] = digest(source)
    shutil.copytree(AGENT / 'assets', staging / 'assets')
    (staging / 'slim_transport_metadata.py').write_text('TRANSPORT_SHA256 = ' + repr(transport_sha) + '\n', encoding='utf8')
    shutil.copyfile(prepared_transport, staging / 'release.tar.xz')
    temp = output / 'build-tmp'
    temp.mkdir()
    cache = output / 'build-cache'
    cache.mkdir()
    subprocess.run([sys.executable, '-m', 'PyInstaller', '--noconfirm', '--onefile', '--windowed',
        '--paths', str(staging), '--add-data', str(staging / 'assets') + ';assets',
        '--add-data', str(staging / 'release.tar.xz') + ';.', '--name', 'OpsEmployeeAgentSetup-Slim',
        '--distpath', str(output / 'dist'), '--workpath', str(output / 'build'), '--specpath', str(output),
        str(staging / 'slim_setup_entry.py')], check=True, cwd=staging,
        env=dict(os.environ, PYINSTALLER_CONFIG_DIR=str(cache), TEMP=str(temp), TMP=str(temp)))
    if any(digest(Path(name)) != value for name, value in sources.items()):
        raise ValueError('BUILD_SOURCE_CHANGED')
    installer = output / 'dist/OpsEmployeeAgentSetup-Slim.exe'
    require_installer_size(installer)
    proof = {'mode':'LOSSLESS_SLIM_INSTALLER_CANDIDATE', 'dependencies':dependencies,
        'transport_sha256':transport_sha, 'transport_bytes':prepared_transport.stat().st_size,
        'source_files':sources, 'restored_files':len(originals), 'all_original_bytes_match':True,
        'agent_sha256':record['agent_sha256'], 'payload_sha256':record['payload_sha256'],
        'installer_sha256':digest(installer), 'installer_bytes':installer.stat().st_size,
        'real_sit_tested':False, 'lifecycle_tested':False, 'installer':str(installer)}
    (output / 'build-manifest.json').write_text(json.dumps(proof, indent=2), encoding='utf8')
    print(json.dumps(proof))
    return proof


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--release', type=Path, required=True)
    parser.add_argument('--transport', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    build(args.release, args.transport, args.output)
