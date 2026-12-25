"""Verify immutable source and motion-preserving migration; no source writes."""
import argparse
import hashlib
import json
import os
from pathlib import Path, PurePosixPath

SOURCE_COUNT = 87
RENAMED_TARGETS = {'src/App.jsx': 'src/App.tsx', 'vite.config.js': 'vite.config.ts',
                   'src/layout/InternalShell.jsx': 'src/layout/DigitalWorkspaceShell.tsx',
                   'src/layout/InternalShell.test.jsx': 'src/AppNavigation.test.jsx'}
MOTION_FILES = {
    'src/auth/GradientWaves.jsx', 'src/auth/LoginBackdrop.jsx',
    'src/layout/StaggeredMenu.jsx', 'src/layout/DigitalClock.jsx',
    'src/pages/LayoutTextFlip.jsx', 'src/ui/HorizontalCarousel.jsx',
    'src/ui/FloatingPanel.jsx', 'src/ui/SpotlightSurface.jsx',
    'src/ui/StatefulButton.jsx', 'src/downloads/BrandDiscovery.jsx',
    'src/downloads/useLinkedLogoLoop.js', 'src/dashboard/WorkloadTreemap.jsx',
}


def verify(root, source):
    result = {'status': 'FAIL', 'source_files': 0, 'motion_files_unchanged': 0,
              'unchanged': [], 'adapted': [], 'errors': []}
    errors = result['errors']
    if source is None:
        errors.append('PROTOTYPE_SOURCE_REQUIRED: set --source or PORTAL_PROTOTYPE_SOURCE')
        return result
    if not source.is_dir():
        errors.append(f'PROTOTYPE_SOURCE_NOT_DIRECTORY: {source}')
        return result

    baseline = json.loads((root / 'docs/prototype-baseline.json').read_text(encoding='utf-8'))
    files = baseline['files']
    paths = {item['path'] for item in files}
    if len(files) != SOURCE_COUNT or len(paths) != SOURCE_COUNT or not MOTION_FILES <= paths:
        errors.append('PROTOTYPE_BASELINE_INVALID: expected 87 unique public files including all 12 motion files')
        return result

    for item in files:
        relative = item['path']
        if (not relative or PurePosixPath(relative).is_absolute()
                or '..' in PurePosixPath(relative).parts or '\\' in relative or ':' in relative):
            errors.append(f'PROTOTYPE_BASELINE_INVALID_PATH: {relative}')
            continue
        try:
            original = (source / relative).read_bytes()
        except OSError as exc:
            errors.append(f'SOURCE_UNREADABLE:{relative} ({exc.strerror})')
            continue
        if hashlib.sha256(original).hexdigest() != item['sha256']:
            errors.append(f'SOURCE_CHANGED:{relative}')
            continue
        result['source_files'] += 1

        target_path = RENAMED_TARGETS.get(relative, relative)
        target = root / 'frontend' / target_path
        if not target.is_file():
            errors.append(f'TARGET_MISSING:{target_path}')
            continue
        try:
            migrated = target.read_bytes()
        except OSError as exc:
            errors.append(f'TARGET_UNREADABLE:{target_path} ({exc.strerror})')
            continue
        same = target_path == relative and migrated.replace(b'\r\n', b'\n') == original.replace(b'\r\n', b'\n')
        result['unchanged' if same else 'adapted'].append(relative)
        if relative in MOTION_FILES:
            if same:
                result['motion_files_unchanged'] += 1
            else:
                errors.append(f'MOTION_CHANGED:{relative}')
    if not errors:
        result['status'] = 'PASS'
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, help='Original frontend directory (overrides PORTAL_PROTOTYPE_SOURCE)')
    args = parser.parse_args()
    configured = os.environ.get('PORTAL_PROTOTYPE_SOURCE')
    source = args.source if args.source is not None else Path(configured) if configured else None
    result = verify(Path(__file__).resolve().parents[1], source)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0 if result['status'] == 'PASS' else 1


if __name__ == '__main__':
    raise SystemExit(main())
