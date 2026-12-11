"""Native SIT connection window; all storage and HTTP run on one worker."""
import os
from pathlib import Path
import queue
import threading
import tkinter as tk
from tkinter import messagebox
import urllib.parse
import webbrowser

from device_identity import SIT_ORIGIN
from native_buttons import NativeButtons
from private_data import ensure_private_data_dir
from version import VERSION
from desktop_theme import window_body, heading, StatusSurface, version_label


def run_sit_window():
    from sit_connection import Connection

    local = os.environ.get("LOCALAPPDATA")
    if not local:
        raise RuntimeError("找不到本机应用数据目录")
    data = ensure_private_data_dir(Path(local) / "OpsPlatformAgent" / "data")
    jobs, results = queue.Queue(), queue.Queue()

    def worker():
        connection = None
        try:
            connection = Connection(data)
            results.put(("ready", None))
            while True:
                action = jobs.get()
                if action == "close":
                    break
                try:
                    if action == "connect":
                        results.put(("url", connection.connect()))
                    elif action == "reset":
                        connection.reset()
                        results.put(("status", "原本机连接已解除，请点击连接上海 SIT。"))
                    elif action == "tick":
                        results.put(("status", connection.tick()))
                except Exception:
                    # Do not display arbitrary exception text, URLs, or credentials.
                    results.put(("error", "连接暂时无法核实，已保留原记录；请检查网络或重新登录中台。"))
        except Exception:
            results.put(("fatal", "无法安全恢复本机连接，或客户端已在运行；请保留数据并联系管理员。"))
        finally:
            if connection is not None:
                connection.close()
            results.put(("closed", None))

    thread = threading.Thread(target=worker, name="ops-sit-connection", daemon=True)
    thread.start()
    root = None
    try:
        root = tk.Tk()
        root.title("员工机客户端")
        frame = window_body(root, "员工机客户端", "员工数字工作站")
        heading(frame, "连接上海 SIT", "使用公司账号确认这台电脑，连接状态会在这里更新。")
        state = tk.StringVar(value="正在读取本机连接状态…")
        surface = StatusSurface(frame, state)
        busy, closing, ready = False, False, False

        def submit(action):
            nonlocal busy
            if closing or not ready or busy:
                return
            busy = True
            if action in ("connect", "reset"):
                buttons.set_enabled(False)
                surface.connected(False)
                state.set("正在核对设备连接…")
            jobs.put(action)

        def open_url(url):
            # The proof stays in DPAPI; only the public challenge may enter a browser.
            parts = urllib.parse.urlsplit(url)
            if parts.scheme + "://" + parts.netloc != SIT_ORIGIN or parts.path not in ("/downloads", "/workspace") or parts.fragment:
                raise ValueError("连接地址无效")
            if not webbrowser.open_new_tab(url):
                raise RuntimeError("无法打开公司登录页")

        def connect():
            submit("connect")

        def reset():
            if closing or busy or not ready:
                return
            if messagebox.askyesno("重新绑定", "解除这台电脑保存的连接并重新进行公司身份确认？历史任务和其他本机数据会保留。", parent=root):
                submit("reset")

        def workspace():
            if closing:
                return
            try:
                open_url(SIT_ORIGIN + "/workspace")
            except Exception:
                messagebox.showerror("无法打开工作站", "请检查默认浏览器设置后重试。", parent=root)

        buttons = NativeButtons(frame, [("连接上海 SIT", connect), ("打开工作站", workspace), ("重新绑定", reset)], daylight=True, horizontal=True)
        buttons.set_enabled(False)
        version_label(frame, VERSION)

        def close():
            nonlocal closing
            if not closing:
                closing = True
                buttons.set_enabled(False)
                state.set("正在关闭客户端…")
                jobs.put("close")

        def poll():
            nonlocal busy, ready
            while not results.empty():
                kind, value = results.get_nowait()
                if kind == "closed":
                    root.destroy()
                    return
                if kind == "ready":
                    ready = True
                    if not closing:
                        buttons.set_enabled(True)
                        submit("tick")
                    continue
                busy = False
                buttons.set_enabled(not closing and ready)
                if kind == "fatal":
                    ready = False
                    buttons.set_enabled(False)
                    state.set(value)
                    messagebox.showerror("无法恢复连接", value, parent=root)
                elif not closing:
                    if kind == "url":
                        if value:
                            try:
                                open_url(value)
                                state.set("请在公司登录页面确认这台电脑，客户端会自动核对结果。")
                            except Exception:
                                state.set("登录页未能打开，原连接请求已保存；请点击连接上海 SIT 重试打开。")
                        else:
                            submit("tick")
                    else:
                        state.set(value)
                        surface.connected(kind=="status" and value=="已连接上海 SIT")
            root.after(100, poll)

        def tick():
            if not closing:
                submit("tick")
                root.after(5000, tick)

        root.protocol("WM_DELETE_WINDOW", close)
        root.after(100, poll)
        root.after(5000, tick)
        root.mainloop()
    finally:
        jobs.put("close")
        # The existing ACL subprocess has a 60-second bound. Allow it to return
        # before releasing the same worker's connection and lock on UI failure.
        thread.join(timeout=65)
        if root is not None:
            try:
                root.destroy()
            except tk.TclError:
                pass
        if thread.is_alive():
            raise RuntimeError("客户端连接线程未能安全关闭")
