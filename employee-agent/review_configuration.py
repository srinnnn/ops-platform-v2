"""Read installed P4 settings from the already verified private user directory."""
import json
from pathlib import Path
import re

from review_payload import reject_path


def installed_review_environment(data, environ):
    """Never create credentials or adopt the basic Core device credential."""
    env = dict(environ)
    root = Path(data)
    if not root.is_absolute():
        raise ValueError('P4_LOCAL_TOOL_CONFIGURATION_REQUIRED')
    try:
        bearer = reject_path(root / 'local-tool.key')
        signers = reject_path(root / 'stop-signers.json')
        if not env.get('P4_ANF_LOCAL_TOOL_BEARER') and bearer.exists():
            with bearer.open('rb') as stream:
                raw = stream.read(44)
            if not re.fullmatch(rb'[A-Za-z0-9_-]{43}', raw):
                raise ValueError
            env['P4_ANF_LOCAL_TOOL_BEARER'] = raw.decode('ascii')
        if not env.get('ANF_P4_STOP_SIGNERS_JSON') and signers.exists():
            with signers.open('rb') as stream:
                raw = stream.read(16385)
            if len(raw) > 16384:
                raise ValueError
            text = raw.decode('utf-8')
            declarations = json.loads(text)
            if not isinstance(declarations, dict) or not declarations or not declarations.keys() <= {'anf', 'hco'}:
                raise ValueError
            # The unchanged child validates the exact signer declarations.
            # The parent never opens a stop-proof signing key.
            env['ANF_P4_STOP_SIGNERS_JSON'] = text
    except (OSError, ValueError, UnicodeError, TypeError):
        raise ValueError('P4_LOCAL_TOOL_CONFIGURATION_REQUIRED') from None
    return env


AF_BRANDS = {'anf': 'e4df136a99874a164cf5910e8f8921c9', 'hco': 'ac21743329a6a4f80f7be4438c19c5ef'}


def review_configuration_issues(root, environ):
    """Probe metadata only for secrets. Actual key validation stays in the child."""
    try:
        token = environ.get('P4_ANF_LOCAL_TOOL_BEARER')
        if token:
            bearer_ok = bool(re.fullmatch(r'[!-~]+', token))
        else:
            bearer = reject_path(root / 'local-tool.key')
            bearer_ok = bearer.is_file() and bearer.stat().st_size == 43
    except (OSError, ValueError, TypeError):
        bearer_ok = False

    ready = set()
    try:
        text = environ.get('ANF_P4_STOP_SIGNERS_JSON')
        if not text:
            with reject_path(root / 'stop-signers.json').open('rb') as stream:
                text = stream.read(16385).decode('utf-8')
        if len(text.encode('utf-8')) > 16384:
            raise ValueError
        declarations = json.loads(text)
        if not isinstance(declarations, dict) or not declarations.keys() <= AF_BRANDS.keys():
            raise ValueError
        ids, paths = set(), set()
        for name, item in declarations.items():
            if not isinstance(item, dict) or item.keys() != {'brand_id', 'key_id', 'key_file'}:
                raise ValueError
            key = Path(item['key_file'])
            key_id = item['key_id']
            if (item['brand_id'] != AF_BRANDS[name] or not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9._-]{0,127}', key_id)
                    or key_id in ids or key in paths or not key.is_absolute() or key.drive.startswith("\\")
                    or not reject_path(key).is_file() or key.stat().st_size < 43):
                raise ValueError
            ids.add(key_id)
            paths.add(key)
            ready.add(name)
    except (OSError, ValueError, TypeError, RecursionError):
        # The child loads every declared signer together, including the other brand.
        ready.clear()
    return {brand: ('signer' if bearer_ok else 'credential' if name in ready else 'credentials')
            for name, brand in AF_BRANDS.items() if not bearer_ok or name not in ready}
