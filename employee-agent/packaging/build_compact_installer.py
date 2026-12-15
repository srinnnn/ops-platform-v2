"""Build a complete offline container, sharing identical shell/runtime files."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import zipfile

HERE = Path(__file__).resolve().parent
AGENT = HERE.parent
sys.path.insert(0, str(AGENT))
from build import verify_locked_versions, _PARENT_TCL_ZONES
from version import VERSION
from installer import review_release, reject_links
from client_layout import source_record
from slim_transport import restore_directory, restore_tar, digest, HEX, MAX_FILES, MAX_BYTES
from review_payload import verify_payload, payload_slot, DIRECTORY
from packaging_limits import MAX_WINDOWS_INSTALLER_BYTES, require_installer_size

MAX_INSTALLER_BYTES = MAX_WINDOWS_INSTALLER_BYTES
NSIS_VERSION = 'v3.13'


def distribution_paths(dist):
    return (dist / f'OpsEmployeeAgentSetup-{VERSION}-Compact.exe',
            dist / f'员工机客户端-{VERSION}-完整离线60M版.zip')


def enforce_size(path):
    return require_installer_size(path)


def nsis_string(value):
    value = str(value)
    if any(c in value for c in ('"', '\r', '\n', '\x00')):
        raise ValueError('INVALID_NSIS_PATH')
    return value.replace('$', '$$')


def trim_shell_timezones(shell):
    """Trim only the new build's shell Tcl zones using the parent's exact scope."""
    import tkinter
    root=Path(shell)/'_internal/_tcl_data/tzdata'
    reject_links(root)
    if not root.is_dir():raise ValueError('SHELL_TCL_TIMEZONES_MISSING')
    paths=list(root.rglob('*'))
    for path in paths:
        reject_links(path)
        if not path.is_file() and not path.is_dir():raise ValueError('SHELL_TCL_TIMEZONE_UNTRUSTED')
    original=Path(tkinter.Tcl().eval('info library'))/'tzdata'
    # Check every kept original before deleting any newly compiled extra file.
    for name in _PARENT_TCL_ZONES:
        target=root/name;source=original/name
        reject_links(target);reject_links(source)
        if not target.is_file() or not source.is_file() or digest(target)!=digest(source):
            raise ValueError('SHELL_TCL_TIMEZONE_CHANGED')
    removed=0
    for path in paths:
        if path.is_file() and path.relative_to(root).as_posix() not in _PARENT_TCL_ZONES:
            path.unlink();removed+=1
    for path in sorted((p for p in paths if p.is_dir()),key=lambda p:len(p.parts),reverse=True):
        if not any(path.iterdir()):path.rmdir()
    return removed


def container_script(shell, transport, output):
    """Only known actions are forwarded; NSIS owns its private temporary tree."""
    lines = ['Unicode true', 'RequestExecutionLevel user', 'SilentInstall silent',
             'CRCCheck force', 'SetCompressor /SOLID lzma', 'SetCompressorDictSize 128',
             'SetDatablockOptimize on', 'Name "员工机客户端"',
             'OutFile "' + nsis_string(output) + '"', '!include "FileFunc.nsh"',
             'Var Action', 'Section', '${GetParameters} $Action',
             'StrCmp $Action "" accepted', 'StrCmp $Action "install" accepted',
             'StrCmp $Action "upgrade" accepted', 'StrCmp $Action "uninstall" accepted',
             'StrCmp $Action "--verify-only" accepted', 'SetErrorLevel 1', 'Quit',
             'accepted:', 'InitPluginsDir', 'SetOverwrite off']

    def include_file(path, target):
        relative = path.relative_to(shell if target == 'ui' else transport)
        folder = relative.parent.as_posix().replace('/', '\\')
        prefix = '$PLUGINSDIR\\' + target
        lines.extend(['SetOutPath "' + prefix + ('\\' + nsis_string(folder) if folder != '.' else '') + '"',
                      'ClearErrors', 'File /oname=' + nsis_string(relative.name) + ' "' + nsis_string(path) + '"',
                      'IfErrors failed'])

    # The complete transport precedes the shell so identical runtime bytes stay
    # within the existing compressor dictionary. Uninstall does not extract it.
    lines.append('StrCmp $Action "uninstall" skip_transport')
    for path in sorted((p for p in transport.rglob('*') if p.is_file()), key=lambda p:(-p.stat().st_size, str(p))):
        include_file(path, 'transport')
    lines.append('skip_transport:')
    # Data-block optimization stores byte-identical source files only once.
    for path in sorted((p for p in shell.rglob('*') if p.is_file()), key=lambda p:(-p.stat().st_size, str(p))):
        include_file(path, 'ui')
    lines.extend(['SetOutPath "$PLUGINSDIR\\ui"',
        # NSIS is a 32-bit process: STARTUPINFOW=68, PROCESS_INFORMATION=16.
        "System::Call '*(i 68, p 0, p 0, p 0, i 0, i 0, i 0, i 0, i 0, i 0, i 0, i 0, &i2 0, &i2 0, p 0, p 0, p 0, p 0) p.r1'",
        "System::Call '*(p 0, p 0, i 0, i 0) p.r2'",
        "StrCpy $6 '\"$PLUGINSDIR\\ui\\OpsEmployeeAgentSetup.exe\" --container \"$EXEPATH\" $Action'",
        "System::Call 'kernel32::CreateProcessW(w \"$PLUGINSDIR\\ui\\OpsEmployeeAgentSetup.exe\", w r6, p 0, p 0, i 0, i 0, p 0, w \"$PLUGINSDIR\\ui\", p r1, p r2) i.r0'",
        "System::Call '*$2(p.r3, p.r4, i, i)'", 'System::Free $1', 'System::Free $2',
        'StrCmp $0 0 failed', "System::Call 'kernel32::CloseHandle(p r4)'",
        'StrCpy $5 0', 'StrCmp $Action "uninstall" wait_child'])
    lines.extend(['ClearErrors', 'FileOpen $1 "$PLUGINSDIR\\transport.ready" w',
                  'IfErrors prepare_failed', 'FileClose $1', 'Goto wait_child',
                  'prepare_failed:', 'StrCpy $5 1', 'FileOpen $1 "$PLUGINSDIR\\transport.failed" w',
                  'FileClose $1', 'wait_child:',
                  "System::Call 'kernel32::WaitForSingleObject(p r3, i -1) i.r0'",
                  "System::Call 'kernel32::GetExitCodeProcess(p r3, *i.r0) i.r1'",
                  "System::Call 'kernel32::CloseHandle(p r3)'",
                  'StrCmp $1 0 failed', 'StrCmp $5 1 failed', 'SetErrorLevel $0', 'Goto done',
                  'failed:', 'SetErrorLevel 1', 'done:', 'SectionEnd'])
    return '\n'.join(lines) + '\n'


def pack_transport(archive, destination):
    """Keep the existing TAR members; NSIS supplies the only compression."""
    seen=set();total=0;layout_sha=None
    with tarfile.open(archive,'r:*') as source,tarfile.open(destination,'x',format=tarfile.USTAR_FORMAT) as target:
        for member in source:
            if not member.isfile() or member.name in seen or not (member.name=='layout.json' or member.name.startswith('blobs/') and HEX.fullmatch(member.name[6:])):
                raise ValueError('INVALID_TRANSPORT_MEMBER')
            seen.add(member.name);total+=member.size
            if member.size<0 or len(seen)>MAX_FILES or total>MAX_BYTES:
                raise ValueError('TRANSPORT_TOO_LARGE')
            if member.name=='layout.json':
                if len(seen)!=1 or member.size>4*1024*1024:raise ValueError('INVALID_TRANSPORT_LAYOUT')
                with source.extractfile(member) as inp:
                    import hashlib,io
                    raw=inp.read();layout_sha=hashlib.sha256(raw).hexdigest()
                    target.addfile(member,io.BytesIO(raw))
            else:
                if layout_sha is None:raise ValueError('INVALID_TRANSPORT_LAYOUT')
                with source.extractfile(member) as inp:target.addfile(member,inp)
    if layout_sha is None:raise ValueError('INVALID_TRANSPORT_LAYOUT')
    return layout_sha


def build(release, archive, compiler, output):
    release, archive, compiler, output = map(Path, (release, archive, compiler, output))
    if os.name != 'nt' or not output.is_absolute() or output.exists():
        raise ValueError('NEW_WINDOWS_OUTPUT_REQUIRED')
    version = subprocess.check_output([str(compiler), '/VERSION'], text=True).strip()
    if version != NSIS_VERSION:
        raise ValueError('NSIS_VERSION_CHANGED')
    dependencies = verify_locked_versions()
    record = json.loads((release / 'review-release.json').read_text('utf8'))
    if review_release(release/'agent.exe') != record:
        raise ValueError('ORIGINAL_RELEASE_CHANGED')
    source_record(release)
    output.mkdir(parents=True)
    transport = output / 'transport'
    transport.mkdir()
    native_tar=transport/'release.tar'
    layout_sha = pack_transport(archive,native_tar)
    restored = output / 'restored-verification'
    restored.mkdir()
    restore_tar(native_tar, layout_sha, restored)
    originals = {'agent.exe', 'review-release.json'} | {
        p.relative_to(release).as_posix() for p in (release / DIRECTORY).rglob('*') if p.is_file()}
    originals |= {'installation-files.json'} | {p.relative_to(release).as_posix() for p in (release/'_internal').rglob('*') if p.is_file()}
    actual = {p.relative_to(restored).as_posix() for p in restored.rglob('*') if p.is_file()}
    if actual != originals or any(digest(release / name) != digest(restored / name) for name in originals):
        raise ValueError('RESTORED_RELEASE_DIFFERS')
    stage = output / 'stub-source'
    stage.mkdir()
    sources = {}
    for source in [HERE / name for name in ('native_setup_entry.py', 'slim_transport.py', 'installer.py','client_layout.py')] + [
            AGENT / name for name in ('review_payload.py', 'review_startup.py', 'native_buttons.py', 'desktop_theme.py', 'version.py')]:
        sources[str(source)] = digest(source)
        shutil.copyfile(source, stage / source.name)
    shutil.copytree(AGENT / 'assets', stage / 'assets')
    (stage / 'slim_transport_metadata.py').write_text('TRANSPORT_LAYOUT_SHA256 = ' + repr(layout_sha) + '\n', encoding='utf8')
    temporary, cache = output / 'build-tmp', output / 'build-cache'
    temporary.mkdir(); cache.mkdir()
    subprocess.run([sys.executable, '-m', 'PyInstaller', '--noconfirm', '--onedir', '--windowed',
        '--paths', str(stage), '--add-data', str(stage / 'assets') + ';assets', '--name', 'OpsEmployeeAgentSetup',
        '--distpath', str(output / 'shell-dist'), '--workpath', str(output / 'build'), '--specpath', str(output),
        str(stage / 'native_setup_entry.py')], check=True, cwd=stage,
        env=dict(os.environ, PYINSTALLER_CONFIG_DIR=str(cache), TEMP=str(temporary), TMP=str(temporary)))
    trimmed_zones=trim_shell_timezones(output/'shell-dist/OpsEmployeeAgentSetup')
    dist = output / 'dist'
    dist.mkdir()
    setup, zipped = distribution_paths(dist)
    script = output / 'container.nsi'
    script.write_text(container_script(output / 'shell-dist/OpsEmployeeAgentSetup', transport, setup), encoding='utf8')
    subprocess.run([str(compiler), '/V2', str(script)], check=True)
    if any(digest(Path(path)) != value for path, value in sources.items()):
        raise ValueError('BUILD_SOURCE_CHANGED')
    exe_bytes = enforce_size(setup)
    with zipfile.ZipFile(zipped, 'x', compression=zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        z.write(setup, setup.name)
    enforce_size(zipped)
    proof = {'version':VERSION, 'mode':'LOSSLESS_NATIVE_OFFLINE_CANDIDATE', 'installer_bytes':exe_bytes,
        'installer_sha256':digest(setup), 'zip_bytes':zipped.stat().st_size, 'zip_sha256':digest(zipped),
        'shell_timezone_files_removed':trimmed_zones,
        'max_installer_bytes':MAX_INSTALLER_BYTES, 'all_original_bytes_match':True, 'restored_files':len(originals),
        'agent_sha256':record['agent_sha256'], 'payload_sha256':record['payload_sha256'], 'layout_sha256':layout_sha,
        'transport_sha256':digest(archive), 'native_tar_sha256':digest(native_tar), 'source_files':sources, 'dependencies':dependencies,
        'compiler':{'version':version, 'sha256':digest(compiler)}, 'signed':False, 'sit_tested':False,
        'installer':str(setup), 'zip':str(zipped)}
    (output / 'build-manifest.json').write_text(json.dumps(proof, indent=2), encoding='utf8')
    print(json.dumps(proof))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('release', 'transport', 'compiler', 'output'):
        parser.add_argument('--' + name, type=Path, required=True)
    args = parser.parse_args()
    build(args.release, args.transport, args.compiler, args.output)
