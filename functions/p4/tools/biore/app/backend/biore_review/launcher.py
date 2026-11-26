"""Windows local validation launcher and independent heartbeat watcher."""
from __future__ import annotations

import json
import os
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

import uvicorn

from .api import ORIGIN, PORT, create_app


def data_root() -> Path:
    base = os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    return Path(base) / "BioreReview" / "data"


def emergency(root: Path, session: str, reason: str):
    root.mkdir(parents=True, exist_ok=True)
    path = root / "emergency.jsonl"
    entry = {"at": datetime.now(timezone.utc).isoformat(), "session": session,
             "event": "SERVICE_HEARTBEAT_MISSING", "reason": reason,
             "limitation": "守护进程本机记录，不证明通知已送达或有人查看"}
    with path.open("a", encoding="utf-8") as output:
        output.write(json.dumps(entry, ensure_ascii=False) + "\n")
        output.flush()
        os.fsync(output.fileno())


def watchdog(root: Path, session: str):
    heartbeat = root / "heartbeat.json"
    stop = root / ("graceful-stop-" + session)
    launched = time.monotonic()
    sent = False
    while True:
        if stop.exists():
            return
        try:
            marker = json.loads(heartbeat.read_text(encoding="utf-8"))
            healthy = marker.get("session") == session and time.time()-float(marker["at"]) < 25
        except (OSError, ValueError, KeyError, TypeError):
            healthy = False
        if not healthy and time.monotonic()-launched >= 40 and not sent:
            emergency(root, session, "超过25秒未见当前服务心跳；可能是崩溃、休眠或程序未启动")
            sent = True
            if os.name == "nt":
                try:
                    import ctypes
                    ctypes.windll.user32.MessageBoxW(None, "碧柔复查服务心跳中断。请检查本地程序与应急记录。", "碧柔复查告警", 0x30 | 0x40000)
                except Exception as error:
                    emergency(root, session, "桌面告警窗口调用失败：" + str(error))
        if healthy:
            sent = False
        time.sleep(5)


def main():
    if sys.argv[1:] == ["--version"]:
        from . import __version__
        print(__version__)
        return
    if len(sys.argv) >= 2 and sys.argv[1] == "--self-test":
        if getattr(sys, "frozen", False):
            from p4.web_device_worker import Worker
            if not callable(Worker.step):
                raise RuntimeError("缺少网页复查设备程序")
        with tempfile.TemporaryDirectory(prefix="biore-review-smoke-") as temporary:
            app = create_app(Path(temporary), ui_token="self-test", background=False, minimum_free=0)
            ui = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parents[2])) / "frontend" / "dist" / "index.html"
            if not ui.is_file() or app.state.store.verify()["events"] != 0:
                raise RuntimeError("打包资源或本地数据初始化失败")
            app.state.store.db.close()
        print("SELF_TEST_OK")
        return
    if len(sys.argv) >= 4 and sys.argv[1] == "--watchdog":
        watchdog(Path(sys.argv[2]), sys.argv[3])
        return
    # Do not open a new page with a new token against an already running service.
    with socket.socket(socket.AF_INET,socket.SOCK_STREAM) as probe:
        probe.settimeout(1)
        occupied=probe.connect_ex(('127.0.0.1',PORT))==0
    if occupied:
        message='碧柔复查程序已在运行。请使用已经打开的页面；如需切换版本，请先在旧程序中点击“退出程序”后再打开新版。'
        if os.name=='nt':
            import ctypes
            ctypes.windll.user32.MessageBoxW(None,message,'碧柔复查已打开',0x40)
        else:print(message)
        return
    root = data_root()
    root.mkdir(parents=True, exist_ok=True)
    token = secrets.token_urlsafe(32)
    app = create_app(root, ui_token=token)
    session = app.state.store.session
    stop = root / ("graceful-stop-" + session)
    if stop.exists():
        stop.unlink()
    args = ([sys.executable, "--watchdog", str(root), session] if getattr(sys, "frozen", False)
            else [sys.executable, "-m", "biore_review.launcher", "--watchdog", str(root), session])
    creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0) if os.name == "nt" else 0
    subprocess.Popen(args, creationflags=creationflags, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    device_stop = threading.Event()
    managed = bool(os.environ.get("BIORE_DEVICE_ORIGIN"))
    if managed:
        from p4.web_device_worker import serve_managed_device
        threading.Thread(target=serve_managed_device, args=(root, ORIGIN, token, device_stop),
                         daemon=True, name="biore-device").start()
    if not managed or not any(not p.get("revoked") for p in app.state.store.list("pair")):
        threading.Timer(2,lambda: webbrowser.open(ORIGIN + "/?session="+session+"#token=" + quote(token))).start()
    server=uvicorn.Server(uvicorn.Config(app,host="127.0.0.1",port=PORT,log_level="warning",access_log=False))
    def request_shutdown():server.should_exit=True
    app.state.request_shutdown=request_shutdown
    try:
        server.run()
    finally:
        device_stop.set()
        stop.write_text(datetime.now(timezone.utc).isoformat(), encoding="utf-8")


if __name__ == "__main__":
    main()
