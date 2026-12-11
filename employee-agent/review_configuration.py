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
