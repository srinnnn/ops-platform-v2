"""Optional current-user sign-in entry. Only the installed agent owns it."""
from hashlib import sha256
import json
import re
import winreg

_KEY = r"Software\Microsoft\Windows\CurrentVersion\Run"
_NAME = "OpsPlatformEmployeeAgentAF"


def binding_id(identity):
    values = [identity.origin, identity.employee_id, identity.resource_id, identity.resource_generation]
    return sha256(json.dumps(values, separators=(",", ":")).encode()).hexdigest()


class Startup:
    def __init__(self, executable):
        if not executable.is_absolute() or executable.name.lower() != "agent.exe":
            raise ValueError("INVALID_AGENT_PATH")
        self.prefix = f'"{executable}" --background '
        # The uninstaller may spell AppData differently after agent.exe is gone.
        # Compare only ASCII path case, without resolving aliases or normalizing syntax.
        self._owned = re.compile(r'"(?ai:' + re.escape(str(executable)) + r')" --background ([0-9a-f]{64})')

    def _read(self, key):
        try:
            value, kind = winreg.QueryValueEx(key, _NAME)
        except FileNotFoundError:
            return None
        match = self._owned.fullmatch(value) if kind == winreg.REG_SZ and isinstance(value, str) else None
        if not match:
            raise ValueError("STARTUP_ENTRY_NOT_OWNED")
        return match.group(1)

    def current(self):
        try:
            with winreg.OpenKey(winreg.HKEY_CURRENT_USER, _KEY) as key:
                return self._read(key)
        except FileNotFoundError:
            return None

    def enable(self, binding):
        if not re.fullmatch("[0-9a-f]{64}", binding) or len(self.prefix + binding) > 260:
            raise ValueError("INVALID_STARTUP")
        with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, _KEY, 0,
                                winreg.KEY_QUERY_VALUE | winreg.KEY_SET_VALUE) as key:
            if self._read(key) not in (None, binding):
                raise ValueError("STARTUP_BINDING_CHANGED")
            winreg.SetValueEx(key, _NAME, 0, winreg.REG_SZ, self.prefix + binding)
            if self._read(key) != binding:
                raise ValueError("STARTUP_WRITE_FAILED")

    def disable(self):
        if self.current() is None:
            return
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, _KEY, 0,
                            winreg.KEY_QUERY_VALUE | winreg.KEY_SET_VALUE) as key:
            if self._read(key) is not None:
                winreg.DeleteValue(key, _NAME)
            if self._read(key) is not None:
                raise ValueError("STARTUP_REMOVE_FAILED")
