"""Task-bound collector shutdown proofs; no business calculation or key creation."""
from base64 import urlsafe_b64decode, urlsafe_b64encode
from datetime import datetime, timezone
from hashlib import sha256
import hmac
import os
from pathlib import Path
import re
from uuid import uuid4

from .stop_proof import BINDINGS, ID, canonical, strict_json

SCOPES = {
    'p4-biore-review': ('f394db42f21dc0b14546113c6bad3224', 'biore-official', 'biore'),
    'rituals-price-audit': ('6fda585d42e1e842fcdc26a34888c3be', 'sit-rituals-review', 'rituals'),
    'p4-rapido-review': ('842552234f8c9496f6c55ba2359ae221', 'sit-rapido-review', 'rapido'),
    'p4-columbia-review': ('44fb5b8cf9f4700a8ca57bd06605377e', 'sit-columbia-review', 'columbia'),
}
NESPRESSO_APP = "p4-nespresso-price-review"


def nespresso_scope():
    brand = os.environ.get("OPS_P4_NESPRESSO_BRAND_ID", "")
    shop = os.environ.get("OPS_P4_NESPRESSO_SHOP_ID", "")
    from .aape_scope import OTHER_BRANDS
    if (not re.fullmatch("[a-f0-9]{32}", brand) or brand in OTHER_BRANDS
            or brand == os.environ.get("OPS_P4_AAPE_BRAND_ID")
            or not re.fullmatch("[1-9][0-9]{0,29}", shop)):
        raise ValueError("NESPRESSO_SCOPE_REQUIRED")
    return brand, shop, "nespresso"


try:
    SCOPES[NESPRESSO_APP] = nespresso_scope()
except ValueError:
    # A missing enrollment cannot disable unrelated employees' collectors.
    pass

GRANT_LIMIT = 64 * 1024
PROOF_LIMIT = 8 * 1024


def _bounded(content, limit, error):
    if len(content) > limit:
        raise ValueError(error)
    return content


def _read_bounded(path, limit, error):
    with path.open('rb') as source:
        return _bounded(source.read(limit + 1), limit, error)


def collector_run_id(task_id, result_sha256, output):
    """The signed local run binds the business result AND its distinct archived bytes."""
    return sha256(canonical([task_id, result_sha256, output['file_id'], output['sha256'], output['size']])).hexdigest()[:32]


def configured_signer(raw, root, application, verify_private_root):
    try:
        verify_private_root()
        record = strict_json(raw)
        if record.keys() != {'brand_id', 'application_id', 'store_id', 'key_id', 'key_file'}:
            raise ValueError()
        brand, store, tool = SCOPES[application]
        if (record['brand_id'], record['application_id'], record['store_id']) != (brand, application, store):
            raise ValueError()
        if not ID.fullmatch(record['key_id']):
            raise ValueError()
        path, root = Path(record['key_file']), Path(root).absolute()
        if (not path.is_absolute() or path.resolve() != path or
                not path.is_relative_to(root / 'collector-stop-signers' / tool)
                or not path.is_file() or path.stat().st_nlink != 1):
            raise ValueError()
        with path.open('rb') as source:
            encoded = source.read(129)
        if len(encoded) > 128:
            raise ValueError()
        encoded = encoded.strip()
        if not re.fullmatch(rb'[A-Za-z0-9_-]{43}', encoded):
            raise ValueError()
        key = urlsafe_b64decode(encoded + b'=')
        if len(key) != 32 or urlsafe_b64encode(key).rstrip(b'=') != encoded:
            raise ValueError()
        return (brand, application, store), record['key_id'], key
    except (AttributeError, KeyError, OSError, TypeError, ValueError):
        raise ValueError('COLLECTOR_STOP_SIGNER_CONFIGURATION_REQUIRED') from None


def configured_tool_signer(root, application, verify_private_root):
    """Read only this tool's private non-secret reference, never another brand's key."""
    try:
        verify_private_root()
        tool = SCOPES[application][2]
        path = Path(root).absolute() / 'collector-stop-signers' / tool / 'signer.json'
        if path.resolve() != path or not path.is_file() or path.stat().st_nlink != 1:
            raise ValueError()
        with path.open('rb') as source:
            raw = source.read(4097)
        if len(raw) > 4096:
            raise ValueError()
        return configured_signer(raw, root, application, verify_private_root)
    except (KeyError, OSError, ValueError):
        raise ValueError('COLLECTOR_STOP_SIGNER_CONFIGURATION_REQUIRED') from None


class CollectorStopControl:
    """Only the current employee-agent browser owner can close and attest its context."""
    def __init__(self, root, signer, close_browser, verify_private_root, channel, *, crypt=None):
        self.root, self.signer = Path(root), signer
        self.close_browser, self.verify_private_root = close_browser, verify_private_root
        self.channel = Path(channel)
        self.quiesced = None
        self.crypt, self.grant_path = crypt, None

    def _write(self, path, content, limit, error):
        _bounded(content, limit, error)
        self.verify_private_root()
        self.root.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(path.name + '.' + uuid4().hex + '.tmp')
        try:
            with temporary.open('xb') as target:
                target.write(content)
                target.flush()
                os.fsync(target.fileno())
            os.replace(temporary, path)
        finally:
            if temporary.exists():
                temporary.unlink()

    def load_grant(self, scope, portal):
        self.verify_private_root()
        brand, application, store = self.signer[0]
        if (scope.get('brand_id'), scope.get('application_id')) != (brand, application) or self.crypt is None:
            raise ValueError('COLLECTOR_GRANT_SCOPE_MISMATCH')
        self.grant_path = self.root / ('grant-' + sha256(canonical([scope, portal])).hexdigest() + '.dpapi')
        if not self.grant_path.exists():
            if any(self.root.glob('collector-stop-' + scope['task_id'] + '-*.json')):
                raise ValueError('COLLECTOR_GRANT_RECONCILIATION_REQUIRED')
            return None
        try:
            ciphertext = _read_bounded(self.grant_path, GRANT_LIMIT, 'COLLECTOR_GRANT_RECONCILIATION_REQUIRED')
            plaintext = _bounded(self.crypt(ciphertext, decrypt=True), GRANT_LIMIT, 'COLLECTOR_GRANT_RECONCILIATION_REQUIRED')
            saved = strict_json(plaintext)
            self.verify_private_root()
            if saved['scope'] != scope or saved['portal'] != portal:
                raise ValueError()
            return saved['grant']
        except (KeyError, OSError, TypeError, ValueError):
            raise ValueError('COLLECTOR_GRANT_RECONCILIATION_REQUIRED') from None

    def save_grant(self, scope, portal, payload):
        previous = self.load_grant(scope, portal)
        if previous is not None:
            if previous != payload:
                raise ValueError('COLLECTOR_GRANT_SCOPE_MISMATCH')
            return
        error = 'COLLECTOR_GRANT_RECONCILIATION_REQUIRED'
        plaintext = _bounded(canonical({'scope': scope, 'portal': portal, 'grant': payload}), GRANT_LIMIT, error)
        self._write(self.grant_path, self.crypt(plaintext), GRANT_LIMIT, error)

    def completed(self):
        self.verify_private_root()
        if self.grant_path is not None and self.grant_path.exists():
            self.grant_path.unlink()

    def rpc_stopped(self, task_id, execution_id, facts):
        if facts != {'closed': True, 'active_operations': 0} or self.channel.exists():
            raise ValueError('COLLECTOR_RPC_STOP_UNCONFIRMED')
        self.quiesced = (task_id, execution_id)

    def rituals_shutdown(self, assignment, resource, generation, *, snapshot=None, saved=None):
        """Authenticate the local shutdown separately from the final result-bound proof."""
        self.verify_private_root()
        run = assignment['task_id'], assignment['execution_id']
        app = assignment['application_id']
        if app not in ('rituals-price-audit', 'p4-biore-review', NESPRESSO_APP):
            raise ValueError('COLLECTOR_SHUTDOWN_SCOPE_MISMATCH')
        scope = SCOPES[app]
        if (self.channel.exists() or self.signer[0] != (scope[0], app, scope[1])
                or (assignment['brand_id'], assignment['application_id']) != self.signer[0][:2]
                or self.quiesced not in (None, run)):
            raise ValueError('RITUALS_SHUTDOWN_SCOPE_MISMATCH')
        if saved is None:
            # Biore uses direct, synchronous browser reads. There is no native messaging RPC for that scope.
            if ((app != 'p4-biore-review' and self.quiesced != run)
                    or self.close_browser() is not True or self.channel.exists()):
                raise ValueError('COLLECTOR_SHUTDOWN_UNCONFIRMED')
            self.quiesced = run
        else:
            snapshot = saved['snapshot']
        binding = [scope[2].upper() + '_SHUTDOWN_V1', assignment, resource, generation, self.signer[1], snapshot]
        signature = hmac.digest(self.signer[2], canonical(binding), 'sha256').hex()
        if saved is not None:
            if not hmac.compare_digest(saved['signature'], signature):
                raise ValueError('RITUALS_SHUTDOWN_BINDING_MISMATCH')
            self.quiesced = run
        return {'snapshot': snapshot, 'signature': signature}

    def proof(self, context, output, result_sha256):
        self.verify_private_root()
        if (set(context) != set(BINDINGS) or tuple(context[k] for k in ('brand_id', 'application_id', 'store_id')) != self.signer[0]
                or context['local_run_id'] != collector_run_id(context['task_id'], result_sha256, output)):
            raise ValueError('COLLECTOR_STOP_BINDING_MISMATCH')
        for key in ('task_id', 'execution_id'):
            if not isinstance(context[key], str) or not ID.fullmatch(context[key]):
                raise ValueError('COLLECTOR_STOP_BINDING_MISMATCH')
        # A resumed journal never opens another collector session. A leftover
        # discovery channel must be reconciled, never treated as proof of exit.
        if self.channel.exists() or self.quiesced not in (None, (context['task_id'], context['execution_id'])):
            raise ValueError('COLLECTOR_RPC_STOP_UNCONFIRMED')
        path = self.root / ('collector-stop-' + context['task_id'] + '-' + context['execution_id'] + '.json')
        binding = {'context': context, 'output': output, 'result_sha256': result_sha256}
        error = 'COLLECTOR_STOP_RECONCILIATION_REQUIRED'
        saved = strict_json(_read_bounded(path, PROOF_LIMIT, error)) if path.exists() else None
        if saved is not None and saved.get('binding') != binding:
            raise ValueError('COLLECTOR_STOP_BINDING_MISMATCH')
        if saved is None and self.quiesced is None:
            # After a crash, channel absence is not proof that the old Chrome
            # or collector exited. Only an already durable proof may resume.
            raise ValueError('COLLECTOR_STOP_RECONCILIATION_REQUIRED')
        payload = {**context, 'version': 'P4_STOP_V1', 'key_id': self.signer[1],
                   'stopped_at': '0' * 32, 'active_operations': 0, 'control_channel': 'CLOSED'}
        _bounded(canonical({'binding': binding, 'proof': {'payload': payload, 'signature': '0' * 64}}), PROOF_LIMIT, error)
        # Also close a newly opened approval context on a journal-only restart.
        # A failed real close must never produce or replay a CLOSED assertion.
        if self.close_browser() is not True:
            raise ValueError('COLLECTOR_BROWSER_STOP_UNCONFIRMED')
        if saved is not None:
            proof = saved['proof']
            if (any(proof['payload'].get(key) != value for key, value in context.items())
                    or proof['payload'].get('key_id') != self.signer[1]
                    or proof['payload'].get('active_operations') != 0 or proof['payload'].get('control_channel') != 'CLOSED'
                    or not hmac.compare_digest(proof['signature'], hmac.digest(self.signer[2], canonical(proof['payload']), 'sha256').hex())):
                raise ValueError('COLLECTOR_STOP_BINDING_MISMATCH')
            return saved['proof']
        payload['stopped_at'] = datetime.now(timezone.utc).isoformat()
        proof = {'payload': payload, 'signature': hmac.digest(self.signer[2], canonical(payload), 'sha256').hex()}
        self._write(path, canonical({'binding': binding, 'proof': proof}), PROOF_LIMIT, error)
        return proof
