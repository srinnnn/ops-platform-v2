"""Read the public SIT distribution manifest without device credentials."""
import json
from pathlib import Path
import re
import subprocess
import sys
import urllib.error
import urllib.request
import winreg

from device_identity import SIT_ORIGIN
from version import VERSION, DELIVERY_MODE


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("redirect")


def installed_digest():
    key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\OpsPlatformEmployeeAgent"
    with winreg.OpenKey(winreg.HKEY_CURRENT_USER, key) as handle:
        command = winreg.QueryValueEx(handle, "UninstallString")[0]
        owner = winreg.QueryValueEx(handle, "PublisherMarker")[0]
    match = re.search(r"uninstaller-([0-9a-f]{64})\.exe", command)
    if not match or owner != "OpsPlatformEmployeeAgent-v1":
        return None
    expected = Path(sys.executable).parent.parent / match[0]
    return match[1] if command == subprocess.list2cmdline([str(expected), "uninstall"]) else None


def compare(release, local):
    version = release["version"]
    digest = release["installer_sha256"]
    if (not re.fullmatch(r"[0-9]{1,4}\.[0-9]{1,4}\.[0-9]{1,4}", version)
            or not re.fullmatch("[0-9a-f]{64}", digest)
            or release["platform"] != "windows-x64" or release["mode"] != DELIVERY_MODE
            or release["installer_path"] != f"/assets/employee-client/{version}/OpsEmployeeAgentSetup-{version}-{digest[:12]}.exe"):
        raise ValueError("invalid release")
    remote = tuple(map(int, version.split(".")))
    here = tuple(map(int, VERSION.split(".")))
    if remote < here:
        return "工作站版本较旧，请保留当前版本。", False
    if remote > here:
        return f"发现新版本 {version}。请在任务结束后更新。", True
    if not local:
        return "版本号相同，未能核实当前安装包。", False
    if digest != local:
        return f"同版本安装包不同。工作站发布包尾号 {digest[:12]}，请核对后再安装。", True
    return "已与工作站发布包核对一致。", False


def check_release():
    opener = urllib.request.build_opener(NoRedirect())
    for path in ("current", VERSION):
        request = urllib.request.Request(SIT_ORIGIN + "/assets/employee-client/" + path + "/manifest.json",
                                         headers={"Cache-Control": "no-cache"})
        try:
            with opener.open(request, timeout=5) as response:
                raw = response.read(8193)
                if len(raw) > 8192:
                    raise ValueError("oversized")
                return compare(json.loads(raw), installed_digest())
        except urllib.error.HTTPError as exc:
            exc.close()
            if path != "current" or exc.code != 404:
                raise
    raise ValueError("manifest unavailable")
