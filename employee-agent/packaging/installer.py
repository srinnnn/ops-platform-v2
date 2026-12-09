"""Per-user installation helper; only manages its own unchanged executable."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
import winreg
import subprocess
import re

APP = "agent.exe"
MARKER = "installation.json"
UPGRADE = "upgrade-pending.json"
UNINSTALL = "uninstall-pending.json"


class WindowsUninstallRegistry:
    """Only the current user's product entry; no machine-wide changes."""
    key = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\OpsPlatformEmployeeAgent"

    def register(self, uninstaller):
        try:
            existing = winreg.OpenKey(winreg.HKEY_CURRENT_USER, self.key)
        except FileNotFoundError:
            existing = None
        if existing is not None:
            with existing:
                try:
                    owner, _ = winreg.QueryValueEx(existing, "PublisherMarker")
                except FileNotFoundError as exc:
                    raise RuntimeError("系统卸载入口不属于本程序，已保留") from exc
                if owner != "OpsPlatformEmployeeAgent-v1":
                    raise RuntimeError("系统卸载入口不属于本程序，已保留")
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, self.key) as key:
            winreg.SetValueEx(key, "PublisherMarker", 0, winreg.REG_SZ, "OpsPlatformEmployeeAgent-v1")
            winreg.SetValueEx(key, "DisplayName", 0, winreg.REG_SZ, "OPS 员工机客户端")
            winreg.SetValueEx(key, "UninstallString", 0, winreg.REG_SZ,
                              subprocess.list2cmdline([str(uninstaller), "uninstall"]))
            winreg.SetValueEx(key, "NoModify", 0, winreg.REG_DWORD, 1)
            winreg.SetValueEx(key, "NoRepair", 0, winreg.REG_DWORD, 1)

    def assert_owned(self):
        try:
            key = winreg.OpenKey(winreg.HKEY_CURRENT_USER, self.key)
        except FileNotFoundError:
            return
        with key:
            try:
                owner, _ = winreg.QueryValueEx(key, "PublisherMarker")
            except FileNotFoundError as exc:
                raise RuntimeError("系统卸载入口不属于本程序，已保留") from exc
            if owner != "OpsPlatformEmployeeAgent-v1":
                raise RuntimeError("系统卸载入口不属于本程序，已保留")
    def unregister(self):
        self.assert_owned()
        try:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, self.key)
        except FileNotFoundError:
            pass


def reject_links(path):
    path = Path(path)
    try:
        stat = path.lstat()
    except FileNotFoundError:
        return
    if path.is_symlink() or getattr(stat, "st_file_attributes", 0) & 0x400 or stat.st_nlink != 1:
        raise RuntimeError("升级记录或备份存在链接，已保留")


def publish_new(path, contents):
    """Publish a fully flushed owned file without replacing existing data."""
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as out:
            temporary = Path(out.name)
            out.write(contents)
            out.flush()
            os.fsync(out.fileno())
        # Windows rename is atomic on the same volume and refuses an existing
        # destination; unlike hard-link publication it leaves no second link
        # if the process stops immediately after the rename.
        os.rename(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def register_system_entry(root, installer, registry):
    """Preserve uninstaller on removal: Windows cannot delete the running executable."""
    installer = Path(installer)
    if not installer.is_file() or installer.is_symlink():
        raise ValueError("卸载程序不可用")
    cache = checked(root).parent / ("uninstaller-" + digest(installer) + ".exe")
    if cache.is_symlink():
        raise ValueError("卸载程序不能是链接")
    if cache.exists():
        if not cache.is_file() or digest(cache) != digest(installer):
            raise RuntimeError("已有不同卸载程序，已保留")
    else:
        with installer.open("rb") as src, cache.open("xb") as out:
            shutil.copyfileobj(src, out)
    registry.register(cache)


def recover_upgrade(root):
    root = checked(root)
    journal = root / UPGRADE
    reject_links(journal)
    if not journal.exists():
        return
    record = json.loads(journal.read_text(encoding="utf-8"))
    if set(record) != {"old", "new"} or any(not isinstance(record[k], str) or not re.fullmatch(r"[0-9a-f]{64}", record[k]) for k in record):
        raise RuntimeError("升级记录损坏，已保留文件")
    target, marker, backup = root / APP, root / MARKER, root / ("agent.previous." + record["old"] + ".exe")
    if not marker.is_file() or installed_hash(root) not in (record["old"], record["new"]):
        raise RuntimeError("升级中的安装记录已更改，已保留文件")
    reject_links(backup)
    if not backup.is_file() or digest(backup) != record["old"]:
        raise RuntimeError("升级备份不匹配，已保留文件")
    if target.exists() and (not target.is_file() or digest(target) not in (record["old"], record["new"])):
        raise RuntimeError("升级中的客户端已更改，已保留文件")
    if not target.exists() or digest(target) != record["old"]:
        with backup.open("rb") as src, tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
            shutil.copyfileobj(src, tmp)
            restore = Path(tmp.name)
        os.replace(restore, target)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=root, delete=False) as tmp:
        json.dump({"name": APP, "sha256": record["old"]}, tmp)
        mark_tmp = Path(tmp.name)
    os.replace(mark_tmp, marker)
    journal.unlink()


def upgrade(source, root):
    root = checked(root)
    recover_upgrade(root)
    target, marker = root / APP, root / MARKER
    old = installed_hash(root)
    if not target.is_file() or digest(target) != old:
        raise RuntimeError("客户端已更改，已保留文件")
    source = Path(source)
    if not source.is_file() or source.is_symlink():
        raise ValueError("客户端安装文件不可用")
    new = digest(source)
    if new == old:
        return "已安装"
    backup = root / ("agent.previous." + old + ".exe")
    reject_links(backup)
    if backup.exists():
        if not backup.is_file() or backup.is_symlink() or digest(backup) != old:
            raise RuntimeError("升级备份不匹配，已保留文件")
    else:
        with target.open("rb") as src:
            publish_new(backup, src.read())
    if digest(backup) != old:
        raise RuntimeError("升级备份校验失败")
    reject_links(root / UPGRADE)
    publish_new(root / UPGRADE, json.dumps({"old": old, "new": new}).encode("utf-8"))
    try:
        with source.open("rb") as src, tempfile.NamedTemporaryFile(dir=root, delete=False) as tmp:
            shutil.copyfileobj(src, tmp)
            tmp.flush(); os.fsync(tmp.fileno())
            staged = Path(tmp.name)
        if digest(staged) != new:
            raise RuntimeError("新版本校验失败")
        os.replace(staged, target)
        with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=root, delete=False) as tmp:
            json.dump({"name": APP, "sha256": new}, tmp)
            tmp.flush(); os.fsync(tmp.fileno())
            mark_tmp = Path(tmp.name)
        os.replace(mark_tmp, marker)
        (root / UPGRADE).unlink()
    except Exception:
        recover_upgrade(root)
        raise
    return "升级完成"


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def checked(root):
    root = Path(root)
    if not root.is_absolute():
        raise ValueError("安装目录必须是本机的普通绝对路径")
    for path in (root / APP, root / MARKER, root, *root.parents):
        if path.is_symlink() or (path.exists() and getattr(path.lstat(), "st_file_attributes", 0) & 0x400):
            raise ValueError("安装文件不能是链接")
    return root


def installed_hash(root):
    marker = root / MARKER
    try:
        record = json.loads(marker.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise RuntimeError("安装记录不存在或损坏，已保留文件") from exc
    if set(record) != {"name", "sha256"} or record["name"] != APP or not isinstance(record["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", record["sha256"]):
        raise RuntimeError("安装记录无效，已保留文件")
    return record["sha256"]


def launch_installed(root):
    """Start only the verified installed payload, without modifying user data."""
    root = checked(root)
    for name in (UPGRADE, UNINSTALL):
        reject_links(root / name)
        if (root / name).exists():
            raise RuntimeError("安装或卸载尚未完成，请先核实原操作。")
    target = root / APP
    if not target.is_file() or target.stat().st_nlink != 1 or digest(target) != installed_hash(root):
        raise RuntimeError("客户端安装记录不匹配，请先安装或核实原操作。")
    return subprocess.Popen([str(target)], cwd=str(root), close_fds=True)


def prepare_installed_collectors(root):
    """Use the same verified executable; no extra client or machine-wide installer."""
    root = checked(root)
    target = root / APP
    if not target.is_file() or target.stat().st_nlink != 1 or digest(target) != installed_hash(root):
        raise RuntimeError('客户端安装记录不匹配，采集组件未启用')
    try:
        result = subprocess.run([str(target), '--p4-prepare'], cwd=str(root), close_fds=True,
                                creationflags=subprocess.CREATE_NO_WINDOW, timeout=10)
    except subprocess.TimeoutExpired:
        raise RuntimeError('客户端已安装；采集入口配置尚未确认，请先核实原操作') from None
    if result.returncode:
        raise RuntimeError('客户端已安装；采集入口尚未配置，请联系管理员核对原入口')


def remove_owned_collectors(root):
    """Remove only registry pointers that still name this exact installed client."""
    target = str(Path(root) / APP)
    protocol = r'Software\Classes\ops-p4-review'
    command_key = protocol + r'\shell\open\command'
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, command_key) as key:
            owned = winreg.QueryValueEx(key, '')[0] == '"' + target + '" "%1"'
        if owned:
            for key in (command_key, protocol + r'\shell\open', protocol + r'\shell', protocol):
                winreg.DeleteKey(winreg.HKEY_CURRENT_USER, key)
    except FileNotFoundError:
        pass
    host = r'Software\Google\Chrome\NativeMessagingHosts\com.ops.p4.agent'
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, host) as key:
            manifest = Path(winreg.QueryValueEx(key, '')[0])
        expected = Path(os.environ.get('LOCALAPPDATA', '')) / 'OpsPlatformAgent/data/p4-native-host.json'
        if manifest == expected and json.loads(manifest.read_text(encoding='utf-8')).get('path') == target:
            winreg.DeleteKey(winreg.HKEY_CURRENT_USER, host)
    except FileNotFoundError:
        pass


def install(source, root):
    root = checked(root)
    source = Path(source)
    if not source.is_file() or source.is_symlink():
        raise ValueError("客户端安装文件不可用")
    source_hash = digest(source)
    root.mkdir(parents=True, exist_ok=True)
    target, marker = root / APP, root / MARKER
    if target.exists() or marker.exists():
        if target.is_file() and marker.is_file() and installed_hash(root) == digest(target) == source_hash:
            return "已安装"
        raise RuntimeError("安装位置已有不同文件，已保留原文件")
    created = False
    try:
        with source.open("rb") as inp, target.open("xb") as out:
            created = True
            shutil.copyfileobj(inp, out)
        if digest(target) != source_hash:
            raise RuntimeError("安装文件校验失败")
        with marker.open("x", encoding="utf-8") as file:
            json.dump({"name": APP, "sha256": source_hash}, file)
    except Exception:
        if created and target.is_file() and not target.is_symlink():
            target.unlink()
        raise
    return "安装完成"


def uninstall(root, registry=None):
    root = checked(root)
    if registry is not None:
        registry.assert_owned()
    recover_upgrade(root)
    target, marker, pending = root / APP, root / MARKER, root / UNINSTALL
    reject_links(pending)
    if pending.exists():
        try:
            record = json.loads(pending.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise RuntimeError("卸载记录损坏，已保留文件") from exc
        if set(record) != {"sha256"} or not isinstance(record["sha256"], str) or not re.fullmatch(r"[0-9a-f]{64}", record["sha256"]):
            raise RuntimeError("卸载记录无效，已保留文件")
        expected = record["sha256"]
        if marker.exists() and installed_hash(root) != expected:
            raise RuntimeError("安装记录已更改，已保留文件")
    else:
        expected = installed_hash(root)
        if not target.is_file() or digest(target) != expected:
            raise RuntimeError("客户端已更改或丢失，已保留文件")
        publish_new(pending, json.dumps({"sha256": expected}).encode("utf-8"))
    if isinstance(registry, WindowsUninstallRegistry):
        remove_owned_collectors(root)
    if target.exists():
        if not target.is_file() or digest(target) != expected:
            raise RuntimeError("客户端已更改，已保留文件")
        target.unlink()
    if marker.exists():
        marker.unlink()
    if registry is not None:
        registry.unregister()
    pending.unlink()
    return "卸载完成，个人数据已保留"


def main(payload_source=None):
    parser = argparse.ArgumentParser(description="员工机客户端安装程序")
    parser.add_argument("action", nargs="?", choices=("install", "upgrade", "uninstall"))
    args = parser.parse_args()
    local = os.environ.get("LOCALAPPDATA")
    if not local:
        parser.error("无法找到当前用户的本地应用目录")
    root = Path(local) / "OpsPlatformAgent" / "app"
    bundle = Path(getattr(sys, "_MEIPASS", Path(__file__).parent))
    source = Path(payload_source) if payload_source is not None else bundle / APP
    if args.action is None:
        return graphical_install(source, root)
    try:
        if args.action == "uninstall":
            result = uninstall(root, WindowsUninstallRegistry())
        else:
            result = install(source, root) if args.action == "install" else upgrade(source, root)
            if getattr(sys, "frozen", False):
                register_system_entry(root, sys.executable, WindowsUninstallRegistry())
                prepare_installed_collectors(root)
        print(result)
    except (OSError, ValueError, RuntimeError) as exc:
        print(str(exc), file=sys.stderr)
        return 1
    return 0


def graphical_install(source, root):
    root = Path(root)
    import tkinter as tk
    from tkinter import messagebox
    if not getattr(sys, "frozen", False):
        sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from native_buttons import NativeButtons
    from desktop_theme import window_body, heading, StatusSurface, version_label
    from version import VERSION

    window = tk.Tk()
    window.title("员工机客户端安装程序")
    frame = window_body(window, "员工机客户端", "安装与更新")
    heading(frame, "安装员工机客户端", "安装到当前 Windows 用户，无需接管你的日常浏览器。")
    text = tk.StringVar(value="卸载时保留个人数据和浏览器登录信息。")
    surface = StatusSurface(frame, text, title="安装状态")

    def perform(action):
        question = "现在安装或升级 SIT 测试版客户端吗？" if action == "install" else "现在卸载客户端吗？个人数据和浏览器登录信息会保留。"
        if not messagebox.askyesno("请确认", question, parent=window):
            return
        buttons.set_enabled(False)
        text.set("正在安装或升级客户端…" if action == "install" else "正在卸载客户端…")
        window.update_idletasks()
        try:
            if action == "uninstall":
                result = uninstall(root, WindowsUninstallRegistry() if getattr(sys, "frozen", False) else None)
            else:
                result = upgrade(source, root) if (root / MARKER).exists() else install(source, root)
                if getattr(sys, "frozen", False):
                    register_system_entry(root, sys.executable, WindowsUninstallRegistry())
                    prepare_installed_collectors(root)
            text.set(result)
        except (OSError, ValueError, RuntimeError):
            text.set("操作未完成，请联系管理员检查安装状态。")
        finally:
            buttons.set_enabled(True)

    def launch():
        try:
            launch_installed(root)
            text.set("已启动客户端，请在客户端连接上海 SIT。")
        except (OSError, ValueError, RuntimeError):
            text.set("无法启动，请先完成安装并核实客户端文件。")

    buttons = NativeButtons(frame, [("安装或升级", lambda: perform("install")), ("启动客户端", launch), ("卸载", lambda: perform("uninstall"))], daylight=True, horizontal=True)
    version_label(frame, VERSION)
    window.mainloop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
