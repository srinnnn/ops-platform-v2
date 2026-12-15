"""Build the isolated review child environment without inheriting any account credentials."""


def child_environment(environ):
    allowed = {'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'LOCALAPPDATA', 'APPDATA', 'USERPROFILE',
               'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES', 'COMSPEC', 'PATH'}
    return {**{k: v for k, v in environ.items() if k.upper() in allowed}, 'PYTHONDONTWRITEBYTECODE': '1'}
