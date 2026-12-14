"""Native SIT connection window; all storage and HTTP run on one worker."""
import os
from pathlib import Path
import queue
import sys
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


class BackgroundReview:
    def __init__(self, startup, closing, *, settings=None):
        self.settings = settings
        self.startup = startup
        self.closing = closing
        self.thread = None
        self.stop = threading.Event()
        self.result = ""
        self.enabled = False

    def _run(self, url, proof):
        try:
            from review_adapter import launch_review_link
            launch_review_link(url, approved_verifier=proof, stop=self.stop)
            self.result = "本机执行已结束，请在工作站查看任务结果。"
        except Exception:
            self.result = "执行结果待确认，请在工作站查看任务状态。"

    def running(self):
        return self.thread is not None and self.thread.is_alive()

    def minimize_if_running(self, window):
        if not self.running():
            return False
        window.iconify()
        return True

    def disable(self):
        self.stop.set()
        self.startup.disable()
        self.enabled = False

    def close(self):
        self.stop.set()
        if self.thread:
            self.thread.join()

    def update(self, connection, action):
        if action == "enable":
            if self.closing.is_set() or self.running():
                return "请待当前任务结束后再开启。"
            if not connection.current_binding():
                return "请先连接上海 SIT 并确认本机绑定。"
            self.startup.enable(connection.current_binding())
            if not self.closing.is_set():
                self.stop.clear()
        binding = self.startup.current()
        self.enabled = binding is not None
        if self.running():
            return "正在停止本机执行…" if self.stop.is_set() else "正在执行本人已确认的 AF/HCO 任务。"
        if not self.enabled:
            return "后台运行已关闭。" + self.result
        if self.stop.is_set() or binding != connection.current_binding():
            return "自动执行已暂停，请核对本机绑定或停用后台运行。"
        if not self.closing.is_set():
            if self.settings is not None and not self.settings():
                return "未接收任务，请联系管理员检查本机 AF/HCO 执行配置。"
            task = connection.take_review(binding)
            if (task and not self.closing.is_set() and not self.stop.is_set()
                    and binding == self.startup.current() == connection.current_binding()):
                self.result = ""
                self.thread = threading.Thread(target=self._run, args=task, name="ops-approved-review")
                self.thread.start()
                return "正在启动本人已确认的 AF/HCO 任务。"
        return "已开启登录后后台运行。" + (self.result or "等待本人确认的 AF/HCO 任务。")


def run_sit_window(*, background=None):
    from sit_connection import Connection

    local = os.environ.get("LOCALAPPDATA")
    if not local:
        raise RuntimeError("找不到本机应用数据目录")
    data = ensure_private_data_dir(Path(local) / "OpsPlatformAgent" / "data")
    jobs, results = queue.Queue(), queue.Queue()

    exiting = threading.Event()
    review = None
    executable = Path(sys.executable)
    if getattr(sys, "frozen", False) and executable == Path(local) / "OpsPlatformAgent/app/agent.exe":
        from review_startup import Startup
        def settings():
            # Lightweight availability probe only. The adapter validates the full
            # private directory and settings before handing anything to the child.
            from review_payload import reject_path
            return bool(os.environ.get("P4_ANF_LOCAL_TOOL_BEARER")) or reject_path(
                data.parent / "p4-review" / "local-tool.key").is_file()
        review = BackgroundReview(Startup(executable), exiting, settings=settings)
    if background is not None and (review is None or background != review.startup.current()):
        return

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
                        if review:
                            if review.running():
                                raise RuntimeError("REVIEW_IN_PROGRESS")
                            if review.startup.current():
                                review.disable()
                                try:
                                    connection.disable_reviews()
                                except Exception:
                                    pass  # Core also expires availability after 30 seconds.
                                results.put(("review", ("后台运行已关闭。", False, False)))
                        connection.reset()
                        results.put(("status", "原本机连接已解除，请点击连接上海 SIT。"))
                    elif action in ("tick", "enable", "disable"):
                        if action == "disable":
                            try:
                                review.disable()
                                connection.disable_reviews()
                            except Exception:
                                results.put(("review", ("已暂停本次运行，停用结果待核实，请检查登录启动设置。",
                                                        review.enabled, review.running())))
                                results.put(("error", "请检查网络与设备连接。"))
                                continue
                        status = connection.tick()
                        if review:
                            try:
                                note = review.update(connection, action)
                            except Exception:
                                note = "后台设置或任务状态待核实，请检查连接和登录启动设置。"
                            results.put(("review", (note, review.enabled, review.running())))
                        results.put(("status", status))
                except Exception:
                    # Do not display arbitrary exception text, URLs, or credentials.
                    results.put(("error", "连接暂时无法核实，已保留原记录；请检查网络或重新登录中台。"))
        except Exception:
            results.put(("fatal", "无法安全恢复本机连接，或客户端已在运行；请保留数据并联系管理员。"))
        finally:
            if review:
                review.close()
                if review.enabled and connection is not None:
                    try:
                        connection.disable_reviews()
                    except Exception:
                        pass  # Availability also expires without further polls.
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
            if review and review.running():
                messagebox.showinfo("正在执行", "请先停用后台运行，待本机执行停止后再重新绑定。", parent=root)
                return
            if messagebox.askyesno("重新绑定", "停用后台运行，解除这台电脑保存的连接并重新进行公司身份确认？历史任务和其他本机数据会保留。", parent=root):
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
        if review:
            from desktop_theme import PAGE, INK
            root.geometry("640x590")
            root.minsize(600, 590)
            note = tk.StringVar(value="正在检查后台设置…")
            tk.Label(frame, textvariable=note, bg=PAGE, fg=INK, wraplength=540).pack(anchor="w")
            tk.Label(frame, text="执行中关闭窗口会最小化。空闲时关闭会退出，保留下次登录启动设置。",
                     bg=PAGE, fg=INK).pack(anchor="w")
            def toggle():
                if not ready or closing:
                    return
                if review.enabled:
                    if review.running() and not messagebox.askyesno(
                            "停用后台运行", "这会中断当前任务，并取消下次登录时自动启动。确认停用吗？", parent=root):
                        return
                    review.stop.set()
                background_button.configure(state="disabled")
                jobs.put("disable" if review.enabled else "enable")
            background_button = tk.Button(frame, text="开启登录后后台运行", command=toggle, state="disabled")
            background_button.pack(anchor="w")
            if background:
                root.iconify()
        version_label(frame, VERSION)

        def close():
            nonlocal closing
            if review and review.minimize_if_running(root):
                return
            if not closing:
                closing = True
                exiting.set()
                if review:
                    review.stop.set()
                    background_button.configure(state="disabled")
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
                if kind == "review":
                    if not closing:
                        message, enabled, running = value
                        note.set(message)
                        background_button.configure(text="停用后台运行" if enabled else "开启登录后后台运行",
                            state="normal" if enabled or not running else "disabled")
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
        exiting.set()
        if review:
            review.stop.set()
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
