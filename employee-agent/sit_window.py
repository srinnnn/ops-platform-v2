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
from desktop_theme import FONT, INK, LINE, MUTED, PAGE, window_body, StatusSurface, version_label


_WAITING_FOR_CONFIRMATION = "等待本人在公司登录页面确认设备；原绑定请求保持不变。"


def _can_rebind(status):
    return status not in (
        "尚未绑定设备，请连接上海 SIT。",
        "原本机连接已解除，请点击连接上海 SIT。",
        "已清除本机设备绑定，可重新连接上海 SIT；历史执行记录保持不变。",
    )


def _connection_view(status):
    if status == "已连接上海 SIT":
        return 1, "已连接上海 SIT，可打开工作站查看任务。"
    if "重新绑定" in status:
        if status.startswith("设备登录已到期"):
            return 2, "设备登录已过期。请重新绑定这台电脑，历史任务会保留。"
        return 2, status
    if status == _WAITING_FOR_CONFIRMATION:
        return 0, "请在公司登录页确认这台电脑。再次打开登录页会继续原请求。"
    if status == "尚未绑定设备，请连接上海 SIT。":
        return 0, "请连接上海 SIT，在浏览器中用公司账号确认这台电脑。"
    return 0, status


_FINISHED_WAITING = "上个任务已结束，正在等待下一项。"
_REJECTED_WAITING = "上一项结果待确认，不会重跑。等待下一项。"


def _background_view(message, enabled, running, online):
    if message == "后台运行已关闭。":
        message = ("开启后，登录 Windows 时自动启动。\n仅接收本人已确认的 AF/HCO 任务。"
                   if online else "连接后可开启后台接收。\n开启后，下次登录 Windows 时会自动启动。")
    elif message == "已开启登录后后台运行。等待本人确认的 AF/HCO 任务。":
        message = ("已开启，登录 Windows 时自动启动。\n等待本人确认的 AF/HCO 任务。"
                   if online else "已保留登录后启动设置。连接恢复后才能接收新任务。")
    elif not online and message in (_FINISHED_WAITING, _REJECTED_WAITING):
        outcome = "上个任务已结束。" if message == _FINISHED_WAITING else "上一项结果待确认，不会重跑。"
        message = outcome + "连接恢复后才能接收新任务。"
    elif message == "自动执行已暂停，请核对本机绑定或停用后台运行。":
        message = "接收已暂停。请核对本机绑定，或停用后台接收。"
    return message, "停用后台接收" if enabled else "开启后台接收", enabled or (online and not running)


def _background_controls(frame, note, toggle):
    tk.Frame(frame, bg=LINE, height=1).pack(fill="x", pady=(22, 18))
    row = tk.Frame(frame, bg=PAGE)
    row.pack(fill="x")
    control = tk.Frame(row, bg=PAGE)
    control.pack(side="right", anchor="n", padx=(14, 0))
    button = NativeButtons(control, [("开启后台接收", toggle)], daylight=True, primary_index=None, button_width=176)
    button.set_enabled(False)
    tk.Label(row, text="后台接收任务", bg=PAGE, fg=INK, font=(FONT, -15, "bold")).pack(anchor="w")
    tk.Label(row, textvariable=note, bg=PAGE, fg=MUTED, font=(FONT, -14),
             height=2, anchor="nw", justify="left", wraplength=352).pack(fill="x", pady=(5, 0))
    tk.Label(frame, text="空闲时关闭窗口会退出客户端，本次不再接收任务。执行中关闭只会最小化。",
             bg=PAGE, fg=MUTED, font=(FONT, -13), justify="left", wraplength=536).pack(anchor="w", pady=(10, 0))
    return button


class BackgroundReview:
    def __init__(self, startup, closing, *, settings=None):
        self.settings = settings
        self.startup = startup
        self.closing = closing
        self.thread = None
        self.stop = threading.Event()
        self.result = ""
        self.enabled = False
        self.finished = threading.Event()
        self._dispatch = threading.Lock()
        self._uncertain = False

    def _run(self, url, proof, reservation):
        try:
            from review_adapter import launch_review_link
            if launch_review_link(url, approved_verifier=proof, stop=self.stop, reservation=reservation) != 0:
                raise RuntimeError("REVIEW_NOT_CONFIRMED")
            self.result = _FINISHED_WAITING
        except Exception as exc:
            # A child whose exit could not be established may still own the profile.
            self._uncertain = exc.args != ("LOCAL_REVIEW_CHILD_REJECTED",)
            self.result = ("停止结果待确认，已暂停接续。请在工作站核实。" if self._uncertain else
                           _REJECTED_WAITING)
        except BaseException:
            self._uncertain = True
            self.result = "执行意外中断，已暂停接续。请在工作站核实。"
            raise
        finally:
            reservation.close()
            self.finished.set()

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
        if not self._dispatch.acquire(blocking=False):
            return "正在核对本机任务，请稍候。"
        try:
            return self._update(connection, action)
        finally:
            self._dispatch.release()

    def _update(self, connection, action):
        if action == "enable":
            if self._uncertain:
                return self.result
            if self.closing.is_set() or self.running():
                return "请待当前任务结束后再开启。"
            if not connection.current_binding():
                return "请先连接上海 SIT 并确认本机绑定。"
            self.startup.enable(connection.current_binding())
            if not self.closing.is_set():
                self.stop.clear()
                self.result = ""
        binding = self.startup.current()
        self.enabled = binding is not None
        if self.running():
            return "正在停止本机执行…" if self.stop.is_set() else "正在执行本人已确认的 AF/HCO 任务。"
        if not self.enabled:
            return "后台运行已关闭。" + self.result
        if self._uncertain:
            return self.result
        if self.stop.is_set() or binding != connection.current_binding():
            return "自动执行已暂停，请核对本机绑定或停用后台运行。"
        if not self.closing.is_set():
            if self.settings is not None and not self.settings():
                return "未接收任务，请联系管理员检查本机 AF/HCO 执行配置。"
            from review_adapter import reserve_dispatch
            try:
                reservation = reserve_dispatch()
            except Exception as exc:
                if exc.args == ("LOCAL_REVIEW_IN_PROGRESS",):
                    return "本机已有任务在执行，等待空闲后接续。"
                return "本机执行状态待核实，已暂停领取。请检查工作站。"
            started = False
            try:
                if (self.closing.is_set() or self.stop.is_set()
                        or not binding == self.startup.current() == connection.current_binding()):
                    return "设备状态已变化，未领取任务。"
                try:
                    task = connection.take_review(binding)
                except FileExistsError:
                    return "该授权已领取，不会重跑。请在工作站核实。"
                except Exception:
                    return "领取结果待确认，正在向工作站核对。"
                if not task:
                    return self.result or "已开启登录后后台运行。等待本人确认的 AF/HCO 任务。"
                if (self.closing.is_set() or self.stop.is_set()
                        or not binding == self.startup.current() == connection.current_binding()):
                    return "设备状态已变化，未启动任务。请在工作站核实。"
                previous = self.result
                self.result = ""
                self.thread = threading.Thread(target=self._run, args=(*task, reservation), name="ops-approved-review")
                try:
                    self.thread.start()
                    started = True
                except Exception:
                    self.thread = None
                    self._uncertain = True
                    self.result = "任务启动待核实，已暂停接续。请查看工作站。"
                    return self.result
                if previous:
                    return ("上一项结果待确认，正在接续下一项。" if "待确认" in previous
                            else "正在接续下一项已确认任务。")
                return "正在启动本人已确认的 AF/HCO 任务。"
            finally:
                if not started:
                    reservation.close()
        return "后台接收正在关闭。"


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
        state = tk.StringVar(value="正在读取本机连接状态…")
        surface = StatusSurface(frame, state, title="本机连接")
        surface.configure(height=114)
        busy, closing, ready = False, False, False
        online = False
        background_state = None

        def show_background():
            if not review or background_state is None or closing:
                return
            message, label, available = _background_view(*background_state, online)
            note.set(message)
            background_button.set_label(0, label)
            background_button.set_enabled(available)

        def submit(action):
            nonlocal busy
            if closing or not ready or busy:
                return
            busy = True
            if action in ("connect", "reset"):
                buttons.set_enabled(False)
                if review:
                    background_button.set_enabled(False)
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
                messagebox.showinfo("正在执行", "请先停用后台接收，待本机执行停止后再重新绑定。", parent=root)
                return
            if messagebox.askyesno("重新绑定", "停用后台接收，解除这台电脑保存的连接并重新进行公司身份确认？历史任务和其他本机数据会保留。", parent=root):
                submit("reset")

        def workspace():
            if closing:
                return
            try:
                open_url(SIT_ORIGIN + "/workspace")
            except Exception:
                messagebox.showerror("无法打开工作站", "请检查默认浏览器设置后重试。", parent=root)

        buttons = NativeButtons(frame, [("连接上海 SIT", connect), ("打开工作站", workspace), ("重新绑定", reset)],
                                daylight=True, horizontal=True, button_width=176)
        buttons.set_enabled(False)
        buttons.set_item_enabled(2, False)
        if review:
            note = tk.StringVar(value="正在检查后台设置…")
            def toggle():
                if not ready or closing:
                    return
                if review.enabled:
                    if review.running() and not messagebox.askyesno(
                            "停用后台接收", "这会中断当前任务，并取消下次登录时自动启动。确认停用吗？", parent=root):
                        return
                    review.stop.set()
                background_button.set_enabled(False)
                note.set("正在停用后台接收…" if review.enabled else "正在开启后台接收…")
                jobs.put("disable" if review.enabled else "enable")
            background_button = _background_controls(frame, note, toggle)
            buttons.tab_with(background_button)
            if background:
                root.iconify()
        version_label(frame, VERSION)
        root.update_idletasks()
        height = root.winfo_reqheight()
        root.minsize(600, height)
        root.geometry(f"600x{height}")

        def close():
            nonlocal closing
            if review and review.minimize_if_running(root):
                return
            if not closing:
                closing = True
                exiting.set()
                if review:
                    review.stop.set()
                    background_button.set_enabled(False)
                buttons.set_enabled(False)
                state.set("正在关闭客户端…")
                jobs.put("close")

        def poll():
            nonlocal busy, ready, online, background_state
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
                        background_state = value
                    continue
                busy = False
                buttons.set_enabled(not closing and ready)
                if kind == "fatal":
                    ready = False
                    buttons.set_enabled(False)
                    state.set(value)
                    messagebox.showerror("无法恢复连接", value, parent=root)
                elif not closing:
                    online = kind == "status" and value == "已连接上海 SIT"
                    if kind == "url":
                        buttons.set_item_enabled(2, True)
                        buttons.set_primary(0)
                        buttons.set_label(0, "重新打开登录页" if value else "连接上海 SIT")
                        if value:
                            try:
                                open_url(value)
                                state.set("请在公司登录页面确认这台电脑，客户端会自动核对结果。")
                            except Exception:
                                state.set("登录页未能打开。原连接请求已保存，请点击“重新打开登录页”。")
                        else:
                            submit("tick")
                    else:
                        primary, description = _connection_view(value)
                        state.set(description)
                        buttons.set_primary(primary)
                        label = "刷新连接状态" if primary in (1, 2) else "连接上海 SIT"
                        buttons.set_label(0, "重新打开登录页" if value == _WAITING_FOR_CONFIRMATION else label)
                        buttons.set_item_enabled(2, _can_rebind(value))
                    surface.connected(online)
                    show_background()
            if review and ready and not busy and not closing and review.finished.is_set() and not review.running():
                review.finished.clear()
                submit("tick")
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
