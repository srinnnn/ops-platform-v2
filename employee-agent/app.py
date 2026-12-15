"""Windows employee client: SIT device connection, with explicit local tests."""
import argparse
import logging
import os
import sys
import tempfile
from pathlib import Path

# The protocol entry must not import or start the independent GUI/test modes.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from version import VERSION


def self_test():
    from diagnostics import run_self_check
    from agent_state import Journal
    from mock_transport import MockClient, MockCore
    run_self_check()
    with tempfile.TemporaryDirectory() as folder:
        journal = Journal(Path(folder) / "journal.db")
        try:
            client = MockClient(MockCore(), journal)
            execution, fresh = client.receive()
            if not fresh or not client.confirm_noop(execution):
                raise RuntimeError("SYNTHETIC_TASK_CHECK_FAILED")
            client.flush()
            if journal.pending():
                raise RuntimeError("SYNTHETIC_REPORT_CHECK_FAILED")
        finally:
            journal.close()


def run_window(mock_origin=None, *, network_factory=None):
    import tkinter as tk
    from tkinter import messagebox
    from agent_state import Journal
    from browser_control import BrowserControl, _reject_reparse
    from mock_transport import MockClient, MockCore
    from native_buttons import NativeButtons
    from diagnostics import check_static
    from private_data import ensure_private_data_dir
    check_static()
    local = os.environ.get("LOCALAPPDATA")
    if not local:
        raise RuntimeError("找不到本机应用数据目录")
    data = ensure_private_data_dir(Path(local) / "OpsPlatformAgent" / "data")
    for name in ("agent.log", "journal.db", "journal.db.lock", "network.db", "network.db.lock"):
        item = _reject_reparse(data / name)
        if item.exists() and (not item.is_file() or item.stat().st_nlink != 1):
            raise RuntimeError("应用数据文件不安全")
    logger = logging.getLogger("ops-agent")
    logger.setLevel(logging.INFO)
    logger.propagate = False
    log_handler = logging.FileHandler(data / "agent.log", encoding="utf-8")
    log_handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(message)s"))
    logger.addHandler(log_handler)
    journal = None
    network = None
    if network_factory is not None:
        network = network_factory(data / "network.db")
        core = client = None
    elif mock_origin:
        from mock_network_flow import MockNetworkFlow
        network = MockNetworkFlow(mock_origin, data / "network.db")
        core = client = None
    else:
        journal = Journal(data / "journal.db")
        core = MockCore()
        client = MockClient(core, journal)
    browser = BrowserControl(data, verify_data=lambda: ensure_private_data_dir(data, allow_create=False))
    root = tk.Tk()
    root.title("员工机客户端（本地测试）")
    root.geometry("480x260")
    frame = tk.Frame(root, padx=24, pady=22)
    frame.pack(fill="both", expand=True)
    tk.Label(frame, text="员工机客户端", font=("Microsoft YaHei UI", 16, "bold")).pack(anchor="w")
    state = tk.StringVar(value="本地测试模式，尚未连接中台")
    tk.Label(frame, textvariable=state, pady=15).pack(anchor="w")

    def open_browser():
        try:
            browser.start()
            state.set("浏览器已打开；登录信息只保存在本机")
        except Exception:
            logger.error("BROWSER_START_FAILED")
            messagebox.showerror("无法打开浏览器", "请确认已安装 Chrome，且客户端浏览器没有在其他窗口运行。")

    def run_mock():
        try:
            if network:
                snapshot = network.prepare()
                if snapshot["blocked"]:
                    state.set("测试结果待核实，已暂停执行")
                    return
                if snapshot["last_status"] != "WAITING_FOR_USER":
                    labels = {"CANCELLED": "测试已取消。", "OUTCOME_UNKNOWN": "测试结果待核实。"}
                    state.set(labels.get(snapshot["last_status"], "当前没有待确认的测试任务。"))
                    return
                confirmed = messagebox.askyesno("确认测试", "这是不访问业务系统的本地测试。现在执行吗？")
                outcome = network.decide(confirmed)
                state.set("测试结果待模拟中台核实" if outcome["blocked"] else "测试已取消")
                return
            client.flush()
            execution, fresh = client.receive()
            status = journal.status(execution)
            if status != "WAITING_CONFIRMATION":
                labels = {"UNKNOWN": "上次测试结果待确认，请联系管理员处理。",
                          "CANCELLED": "测试已取消。", "COMPLETED": "测试已完成。",
                          "RUNNING": "测试正在进行。"}
                state.set(labels.get(status, "任务状态待确认。"))
                return
            if not messagebox.askyesno("确认测试", "这是不访问业务系统的本地测试。现在执行吗？"):
                journal.transition(execution, "WAITING_CONFIRMATION", "CANCELLED")
                client.flush()
                state.set("测试已取消")
                return
            client.confirm_noop(execution)
            client.flush()
            state.set("本地测试已完成")
        except Exception:
            logger.error("SYNTHETIC_TASK_FAILED")
            state.set("本地测试未完成，请关闭客户端后重试")

    def check_environment():
        try:
            self_test()
            state.set("基础检查通过；设备绑定和正式连接尚未检查")
        except Exception:
            logger.error("SELF_CHECK_FAILED")
            state.set("运行环境检查未通过，请联系管理员")

    buttons = NativeButtons(frame, [("打开浏览器", open_browser), ("运行本地测试", run_mock), ("检查运行环境", check_environment)])

    def pump_mock():
        try:
            if network:
                snapshot = network.pump()
                if snapshot["blocked"]:
                    state.set("测试结果待核实，已暂停执行")
            else:
                core.heartbeat()
                client.flush()
        except (ConnectionError, PermissionError):
            logger.warning("MOCK_CONNECTION_UNAVAILABLE")
            state.set("本地模拟服务暂不可用，待连接恢复后继续")
        except Exception:
            logger.warning("MOCK_CONNECTION_PENDING")
            state.set("本地模拟服务暂不可用或结果待核实")
        root.after(5000, pump_mock)

    def close():
        try:
            browser.close()
        finally:
            if network:
                network.close()
            if journal:
                journal.close()
            logger.removeHandler(log_handler)
            log_handler.close()
            root.destroy()

    root.protocol("WM_DELETE_WINDOW", close)
    root.after(0, pump_mock)
    root.mainloop()


def local_core_workflow(profile_path):
    import json
    from urllib.parse import urlsplit
    from local_transport import CoreDeviceTransport
    from mock_network_flow import MockNetworkFlow
    from network_runtime import MockRuntime

    profile = json.loads(Path(profile_path).read_text(encoding="utf-8"))
    origin = profile["origin"]
    target = urlsplit(origin)
    bearer = os.environ.pop("OPS_AGENT_LOCAL_FIXTURE_BEARER", "")
    if target.hostname != "127.0.0.1" or not target.port or not bearer.startswith("synthetic-"):
        raise ValueError("本机联验需要回环地址和隔离测试身份")
    resource = profile["resource_id"]
    transport = CoreDeviceTransport(origin, bearer, resource, ca_file=profile["ca_file"])

    def create(path):
        runtime = MockRuntime(None, path, transport=transport, resource_id=resource)
        return MockNetworkFlow(adapter=runtime)

    return create


def start_requested_review(value):
    from review_link import validate_dispatch_link
    # Windows can insert a root slash. Keep the original query byte-for-byte.
    if isinstance(value, str) and len(value) <= 1024:
        endpoint, separator, query = value.partition('?')
        if separator and endpoint in ('ops-p4-review://start/', 'ops-anf-employee://review/'):
            value = endpoint[:-1] + separator + query
    scope = validate_dispatch_link(value)
    if scope['application_id'] == 'p4-anf-hco-review':
        # Keep both original AF/HCO URI guards and the isolated 1.63 child.
        if getattr(sys, 'frozen', False) and os.environ.get('OPS_REVIEW_SYNTHETIC_HEADLESS') != '1':
            from review_window import run_review_window
            return run_review_window(value)
        from review_adapter import launch_review_link
        return launch_review_link(value)
    from p4_components import start_review
    from review_adapter import reserve_dispatch
    with reserve_dispatch():
        return start_review(value)


def main():
    executable=Path(sys.executable).stem.lower()
    installer_mode=getattr(sys,'frozen',False) and (executable.startswith('opsemployeeagentsetup') or executable.startswith('uninstaller-'))
    if installer_mode or len(sys.argv)>1 and sys.argv[1]=='--installer':
        if len(sys.argv)>1 and sys.argv[1]=='--installer':sys.argv.pop(1)
        if not getattr(sys,'frozen',False):sys.path.insert(0,str(Path(__file__).resolve().parent/'packaging'))
        from installer import main as installer_main
        return installer_main(payload_source=Path(sys.executable))
    if len(sys.argv)==2 and sys.argv[1] in ('--p4-check','--p4-prepare'):
        stage = 41
        def progress(code):
            nonlocal stage
            stage = code
        try:
            from p4_components import check_components, setup_integration
            if sys.argv[1]=='--p4-check':
                check_components()
            else:
                setup_integration(progress)
        except Exception:
            return stage if sys.argv[1]=='--p4-prepare' else 1
        return 0
    if len(sys.argv)>2 and sys.argv[1]=='--p4-component':
        from p4_components import run_component
        run_component(sys.argv[2],sys.argv[3:])
        return 0
    if len(sys.argv)>1 and sys.argv[1].startswith('chrome-extension://'):
        from p4_components import browser_entry
        browser_entry(sys.argv[1:])
        return 0
    if len(sys.argv)==2 and sys.argv[1].startswith(('ops-p4-review://','ops-anf-employee://')):
        try:start_requested_review(sys.argv[1])
        except Exception:
            print('复查未启动或停止结果待核实，请保留原任务并核对客户端配置。',file=sys.stderr)
            return 1
        return 0
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", action="version", version=VERSION)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--background", help=argparse.SUPPRESS)
    mode.add_argument("--review-url", help="由中台打开当前电脑的 AF/HCO 复查任务")
    mode.add_argument("--local-simulation", action="store_true", help="仅启动本机合成测试窗口，不连接 SIT")
    mode.add_argument("--local-core-profile", help="连接本机隔离 Core 的合成任务配置")
    mode.add_argument("--mock-core", help="仅允许 127.0.0.1 上的合成模拟服务")
    parser.add_argument("--self-test", action="store_true")
    args = parser.parse_args()
    if args.review_url is not None:
        if args.self_test:
            parser.error("复查链接不能与模拟自检组合")
        try:
            start_requested_review(args.review_url)
        except Exception:
            # Never display arbitrary URLs, HTTP bodies or credential-bearing errors.
            print("复查未启动或停止结果待核实，请保留原任务并核对客户端配置。", file=sys.stderr)
            return 1
        return 0
    if args.self_test:
        self_test()
    else:
        try:
            if args.local_simulation or args.local_core_profile or args.mock_core:
                factory = local_core_workflow(args.local_core_profile) if args.local_core_profile else None
                run_window(args.mock_core, network_factory=factory)
            else:
                from sit_window import run_sit_window
                if args.background is None:
                    run_sit_window()
                else:
                    run_sit_window(background=args.background)
        except (OSError, RuntimeError, ValueError, KeyError, TypeError, ImportError):
            from tkinter import messagebox
            messagebox.showerror("无法启动", "无法确认运行环境或本地数据保护，请联系管理员检查。")
            return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
