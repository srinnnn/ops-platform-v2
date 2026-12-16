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
_REJECTED_WAITING = "上一项结果待确认，请勿重复提交。等待下一项。"


_WAITING_FOR_REVIEW = "正在等待本人已确认的复查任务。"


def _background_view(message, enabled, running, online):
    if message == _WAITING_FOR_REVIEW and not online:
        message = "连接恢复后才能接收新任务。"
    elif not online and message in (_FINISHED_WAITING, _REJECTED_WAITING):
        outcome = "上个任务已结束。" if message == _FINISHED_WAITING else "上一项结果待确认，请勿重复提交。"
        message = outcome + "连接恢复后才能接收新任务。"
    return message, "关闭登录自启" if enabled else "开启登录自启", enabled or (online and message != "正在停止本机执行…")


class CompactWindow:
    """The installed client keeps one fixed body for binding, idle and current task."""
    def __init__(self, root, state, workspace):
        from desktop_theme import ACTION, SURFACE
        self.update_queue = queue.SimpleQueue()
        self.checking = self.user_check = False
        self.connection = tk.StringVar(root, "上海 SIT  ·  正在核对")
        self.identity = tk.StringVar(root, "正在核对本机绑定…")
        self.note = tk.StringVar(root, "正在检查接收状态…")
        self.setting_note = tk.StringVar(root, "登录自启只影响下次登录 Windows。")
        self.online = self.settings_open = False
        self.frame = window_body(root, "员工机客户端", self.connection, compact=True)
        bar = tk.Frame(self.frame, bg=SURFACE)
        bar.pack(fill="x")
        tk.Label(bar, textvariable=self.identity, bg=SURFACE, fg=INK,
                 font=(FONT, -14, "bold")).pack(side="left")
        self.settings = NativeButtons(bar, [("本机设置", self.toggle_settings)],
                                      daylight=True, primary_index=None, button_width=106)
        self.settings.frame.pack_configure(side="right")
        footer = tk.Frame(self.frame, bg=SURFACE)
        footer.pack(side="bottom", fill="x")
        self.version = NativeButtons(footer, [("版本与更新", self.version_info)],
                                     daylight=True, primary_index=None, button_width=112)
        self.version.frame.pack_configure(side="right")
        self.close_note = tk.StringVar(root, "空闲时关闭窗口会暂停接收")
        tk.Label(footer, textvariable=self.close_note, bg=SURFACE, fg=MUTED,
                 font=(FONT, -13)).pack(side="left")
        tk.Frame(self.frame, bg=LINE, height=1).pack(side="bottom", fill="x", pady=(6, 8))
        self.body = tk.Frame(self.frame, bg=SURFACE)
        self.body.pack(fill="both", expand=True, pady=(10, 0))
        self.options = tk.Frame(self.body, bg=SURFACE)
        self.idle = tk.Frame(self.body, bg=SURFACE)
        self.title = tk.StringVar(root, "正在核对设备")
        self.headline = tk.StringVar(root, "任务接收")
        for box, title, detail in [(self.options, self.title, state), (self.idle, self.headline, self.note)]:
            tk.Label(box, textvariable=title, bg=SURFACE, fg=INK,
                     font=(FONT, -21, "bold"), anchor="w").pack(fill="x")
            label = tk.Label(box, textvariable=detail, bg=SURFACE, fg=MUTED, anchor="nw",
                             font=(FONT, -14), justify="left", wraplength=426)
            label.pack(fill="x", pady=(6, 12))
            box.bind("<Configure>", lambda e, l=label: l.configure(wraplength=max(1, e.width-6)))
        self.open = NativeButtons(self.idle, [("打开工作站", workspace)],
                                  daylight=True, horizontal=True, button_width=144)
        tk.Label(self.idle, text="仅接收本人确认并指定到本机的任务。", fg=ACTION,
                 bg=SURFACE, font=(FONT, -13)).pack(anchor="w", pady=14)

    def attach(self, buttons, background, panel):
        self.buttons, self.background, self.panel = buttons, background, panel
        self.render()

    def connected(self, online, caption=""):
        self.online = online
        self.connection.set("上海 SIT  ·  已连接" if online else "上海 SIT  ·  未就绪")
        self.identity.set((caption or "当前员工已绑定本机") if online else "本机连接")
        self.title.set("连接与登录自启" if online else "核对本机连接")
        self.render()

    def receiving(self, message, running):
        self.note.set("已开启自动接收，创建任务时请选择这台电脑。" if message == _WAITING_FOR_REVIEW else message)
        self.headline.set("等待任务" if message == _WAITING_FOR_REVIEW else "任务接收")
        self.close_note.set("执行中关闭窗口只会最小化" if running else "空闲时关闭窗口会暂停接收")

    def toggle_settings(self):
        self.settings_open = not self.settings_open
        self.render()

    def task_changed(self):
        self.settings_open = False
        self.render()

    def render(self):
        has_task = self.panel.visible
        options = self.settings_open or (not self.online and not has_task)
        self.settings.set_label(0, "返回主页" if self.settings_open else "本机设置")
        self.settings.set_enabled(self.online or has_task or self.settings_open)
        visible = self.options if options else self.panel.row if has_task else self.idle
        for box in (self.options, self.idle, self.panel.row):
            if box is visible:
                if not box.winfo_manager():
                    box.pack(fill="both", expand=True)
            elif box.winfo_manager() == "pack":
                box.pack_forget()
        groups = [self.buttons, self.background] if options else [self.panel.links if has_task else self.open]
        self.settings.tab_with(*groups, self.version)

    def version_info(self):
        self.check_version(True)

    def check_version(self, requested=False):
        self.user_check |= requested
        if self.checking:
            return
        self.checking = True
        self.version.set_label(0, "正在检查…")
        output = self.update_queue

        def check():
            try:
                from client_update import check_release
                output.put(check_release())
            except Exception:
                output.put(("暂时无法核实发布版本。请检查网络后重试。", False))

        threading.Thread(target=check, name="release-check", daemon=True).start()

    def poll_version(self):
        try:
            message, available = self.update_queue.get_nowait()
        except queue.Empty:
            return
        self.checking = False
        self.version.set_label(0, "查看更新" if available else "版本与更新")
        if self.user_check:
            self.user_check = False
            if messagebox.askyesno("当前版本 " + VERSION,
                    message + "\n请等任务结束后再升级。现在打开工作站下载页吗？", parent=self.frame):
                try:
                    if not webbrowser.open_new_tab(SIT_ORIGIN + "/downloads"):
                        raise RuntimeError()
                except (OSError, RuntimeError, webbrowser.Error):
                    messagebox.showerror("未打开下载页", "请在工作站打开员工机下载页。", parent=self.frame)


def _background_controls(frame, feedback, toggle):
    from desktop_theme import SURFACE
    row = tk.Frame(frame, bg=SURFACE)
    row.pack(fill="x", pady=(14, 0))
    button = NativeButtons(row, [("开启登录自启", toggle)], daylight=True, primary_index=None, button_width=136)
    button.frame.pack_configure(side="right")
    button.set_enabled(False)
    tk.Label(row, textvariable=feedback, bg=SURFACE, fg=MUTED, justify="left",
             wraplength=288, font=(FONT, -13)).pack(side="left")
    return button


class BackgroundReview:
    def __init__(self, startup, closing):
        self.startup = startup
        self.closing = closing
        self.thread = None
        self.stop = threading.Event()
        self.result = ""
        self.enabled = False
        self.finished = threading.Event()
        self._dispatch = threading.Lock()
        self._uncertain = False
        self.progress = queue.SimpleQueue()
        self._shown = set()
        self.manual = False
        self.manual_stop = threading.Event()
        self.poll_failures = 0
        self.reset_notice = ""

    def start_manual(self, url):
        """Called by the UI. Retry only a busy poll, never queue behind a task."""
        from review_link import validate_native_review_link
        scope = validate_native_review_link(url)
        if not self._dispatch.acquire(blocking=False):
            return False
        try:
            key = (scope['brand_id'], scope['task_id'])
            if key in self._shown:
                self.progress.put((scope, 'duplicate'))
                return True
            if self.closing.is_set():
                return True
            if self.running() or self._uncertain:
                self.progress.put((None, 'blocked'))
                return True
            self.manual = True
            self._shown.add(key)
            self.progress.put((scope, 'checking'))
            self.thread = threading.Thread(target=self._manual, args=(url, scope), name='review-launch')
            try:
                self.thread.start()
            except Exception:
                self.thread = None
                self._shown.discard(key)
                self.progress.put((scope, 'failed'))
            return True
        finally:
            self._dispatch.release()

    def _manual(self, url, scope):
        from review_window import execute, TERMINAL
        from review_adapter import reserve_dispatch
        outcome = 'unknown'

        def publish(state):
            nonlocal outcome
            if state in TERMINAL:
                outcome = state
            else:
                self.progress.put((scope, state))

        try:
            with reserve_dispatch() as owner:
                execute(url, publish, reservation=owner, stop=self.manual_stop)
        except Exception as exc:
            if exc.args == ('LOCAL_REVIEW_IN_PROGRESS',):
                outcome = 'busy'
        finally:
            if outcome in ('busy', 'configuration'):
                self._shown.discard((scope['brand_id'], scope['task_id']))
            if outcome == 'unknown':
                self._uncertain = True
                self.result = '停止结果待确认，已暂停接续。请在工作站核实。'
            self.progress.put((scope, outcome))
            self.finished.set()

    def _run(self, url, proof, reservation):
        from review_adapter import StartAttempts, StartFailure
        scope = None
        outcome = 'unknown'
        try:
            from review_link import validate_dispatch_link
            scope = validate_dispatch_link(url)
            self._shown.add((scope['brand_id'], scope['task_id']))
            self.progress.put((scope, 'automatic'))
            if self.closing.is_set() or self.stop.is_set():
                raise RuntimeError("REVIEW_STOPPING")
            if scope['application_id'] == 'p4-anf-hco-review':
                from review_adapter import launch_review_link
                run = launch_review_link
            else:
                from p4_components import start_review
                run = start_review
            attempts = StartAttempts(self.stop, lambda stage: self.progress.put((scope, stage)))
            if run(url, approved_verifier=proof, stop=self.stop, reservation=reservation, attempts=attempts) != 0:
                raise RuntimeError("REVIEW_NOT_CONFIRMED")
            outcome = 'finished'
            self.result = _FINISHED_WAITING
        except StartFailure as exc:
            outcome = exc.args[0]
            self.result = '本次未启动，请查看任务提示。正在等待下一项。'
        except Exception as exc:
            # A child whose exit could not be established may still own the profile.
            self._uncertain = exc.args != ("LOCAL_REVIEW_CHILD_REJECTED",)
            if not self._uncertain:
                outcome = 'failed'
            self.result = ("停止结果待确认，已暂停接续。请在工作站核实。" if self._uncertain else
                           _REJECTED_WAITING)
        except BaseException:
            self._uncertain = True
            self.result = "执行意外中断，已暂停接续。请在工作站核实。"
            raise
        finally:
            reservation.close()
            if scope:
                self.progress.put((scope, outcome))
            self.finished.set()

    def running(self):
        return self.thread is not None and self.thread.is_alive()

    def minimize_if_running(self, window):
        if not self.running():
            return False
        window.iconify()
        return True

    def disable(self):
        self.startup.disable()
        self.enabled = False

    def close(self):
        self.manual_stop.set()
        self.stop.set()
        if self.thread:
            self.thread.join()

    def reset_binding(self, connection):
        with self._dispatch:
            if self.running() or self._uncertain:
                raise RuntimeError("REVIEW_IN_PROGRESS")
            self.reset_notice = "尚未确认服务端停收，未清除本机身份。请检查网络后重试。"
            if self.startup.current():
                self.disable()
            stopped = connection.disable_reviews()
            self.reset_notice = f"{stopped}。本机清除未确认，未撤销服务端登记。请重试。"
            connection.reset()
            self.reset_notice = ""
            result = f"{stopped}。已清除本机身份，未撤销服务端登记。请连接上海 SIT。"
            # Preserve the launch replay guard across employees, not the previous result.
            self.result = ""
            self.poll_failures = 0
            self.finished.clear()
            return result

    def update(self, connection, action):
        if not self._dispatch.acquire(blocking=False):
            return "正在核对本机任务，请稍候。"
        try:
            return self._update(connection, action)
        finally:
            self._dispatch.release()

    def _update(self, connection, action):
        if self.reset_notice:
            return self.reset_notice
        binding = connection.current_binding()
        if action == "enable":
            if self._uncertain:
                return self.result
            if self.closing.is_set() or not binding:
                return "请先连接上海 SIT 并确认本机绑定。"
            self.startup.enable(binding)
        elif action == "disable":
            self.disable()
        startup_binding = self.startup.current()
        self.enabled = startup_binding is not None
        if self.running():
            return "正在停止本机执行…" if self.stop.is_set() else "正在执行本人已确认的复查任务。"
        if self._uncertain:
            return self.result
        if not binding or self.stop.is_set():
            return "接收已暂停，连接恢复后才能接收新任务。"
        if self.enabled and startup_binding != binding:
            return "接收已暂停，登录自启与当前绑定不符。请关闭登录自启后再核对。"
        if not self.closing.is_set():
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
                        or binding != connection.current_binding() or startup_binding != self.startup.current()):
                    return "设备状态已变化，未领取任务。"
                # The shared poll reveals the brand only after allocation.
                from sit_device_client import PickupUnavailable
                try:
                    task = connection.take_review(binding)
                    self.poll_failures = 0
                except PickupUnavailable:
                    # Keep the regular polling interval and the pending device challenge.
                    self.poll_failures += 1
                    if self.poll_failures <= 3:
                        return f"网络或服务暂时不可用，将重试领取（{self.poll_failures}/3）。请勿重复创建任务。"
                    return "已重试领取 3 次，网络或服务仍不可用。请检查连接，恢复后会自动接收任务。"
                except FileExistsError:
                    return "该授权已使用，本次未重复启动。请在工作站核实。"
                except Exception:
                    return "领取结果待确认，正在向工作站核对。"
                if not task:
                    return self.result or _WAITING_FOR_REVIEW
                if (self.closing.is_set() or self.stop.is_set()
                        or binding != connection.current_binding() or startup_binding != self.startup.current()):
                    return "设备状态已变化，未启动任务。请在工作站核实。"
                from review_link import validate_dispatch_link
                scope = validate_dispatch_link(task[0])
                previous = self.result
                self.result = ""
                self.manual = False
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
                return "正在启动本人已确认的复查任务。"
            finally:
                if not started:
                    reservation.close()
        return "后台接收正在关闭。"


def run_sit_window(*, background=None, initial_review=None):
    local = os.environ.get("LOCALAPPDATA")
    if not local:
        raise RuntimeError("找不到本机应用数据目录")
    data = ensure_private_data_dir(Path(local) / "OpsPlatformAgent" / "data")

    exiting = threading.Event()
    review = None
    executable = Path(sys.executable)
    if getattr(sys, "frozen", False) and executable == Path(local) / "OpsPlatformAgent/app/agent.exe":
        from review_startup import Startup
        review = BackgroundReview(Startup(executable), exiting)
    if background is not None and (review is None or background != review.startup.current()):
        return

    if initial_review and not review:
        raise RuntimeError("请使用已安装的员工机客户端")
    if review:
        from review_window import WindowChannel
        channel = WindowChannel(data)
        try:
            if channel.claim(initial_review, background):
                _run_window(data, review, exiting, channel, initial_review, background)
        finally:
            channel.close()
    else:
        _run_window(data, None, exiting, None, None, None)


def _run_window(data, review, exiting, channel, initial_review, background):
    from sit_connection import Connection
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
                        if review:
                            result = review.reset_binding(connection)
                            results.put(("review", ("连接后自动接收本人已确认的任务。", False, False)))
                        else:
                            connection.reset()
                            result = "已清除本机身份，服务端停收未确认，未撤销服务端登记。"
                        results.put(("reset", result))
                    elif action in ("tick", "enable", "disable"):
                        status = connection.tick()
                        if review:
                            try:
                                note = review.update(connection, action)
                            except Exception:
                                note = "后台设置或任务状态待核实，请检查连接和登录启动设置。"
                                if action in ("enable", "disable"):
                                    results.put(("autostart", "自启设置未确认，请检查 Windows 启动项。"))
                            else:
                                if action in ("enable", "disable"):
                                    changed = review.enabled == (action == "enable")
                                    outcome = "已开启登录自启。" if review.enabled else "已关闭登录自启。"
                                    results.put(("autostart", outcome if changed else "未更改自启设置，请核对连接和任务。"))
                            results.put(("review", (note, review.enabled, review.running())))
                            caption = connection.binding_caption() if status == "已连接上海 SIT" else ""
                            results.put(("caption", caption if isinstance(caption, str) else ""))
                        results.put(("status", status))
                except Exception:
                    # Do not display arbitrary exception text, URLs, or credentials.
                    if action in ("enable", "disable"):
                        results.put(("autostart", "暂时无法确认自启设置，请核对连接。"))
                    if action == "reset":
                        reason = review.reset_notice if review else ""
                        results.put(("reset_error", reason or "未完成本机清除，服务端登记未撤销。请核对原任务。"))
                    else:
                        results.put(("error", "连接暂时无法核实，请检查网络或重新登录中台。"))
        except Exception:
            results.put(("fatal", "无法安全恢复本机连接，或客户端已在运行；请保留数据并联系管理员。"))
        finally:
            if review:
                review.close()
                if connection is not None:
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
        state = tk.StringVar(value="正在读取本机连接状态…")
        if not review:
            frame = window_body(root, "员工机客户端", "员工数字工作站")
            surface = StatusSurface(frame, state, title="本机连接")
            surface.configure(height=114)
        busy, closing, ready = False, False, False
        online = rebinding = False
        pending = initial_review
        background_state = None

        def show_background():
            if not review or background_state is None or closing:
                return
            message, label, available = _background_view(*background_state, online)
            surface.receiving(message, background_state[2])
            background_button.set_label(0, label)
            background_button.set_enabled(available and not busy)

        def submit(action):
            nonlocal busy, rebinding
            if closing or not ready or busy or rebinding:
                return
            busy = True
            rebinding = action == "reset"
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
            nonlocal rebinding
            if closing or busy or not ready or rebinding:
                return
            if review and (pending or review.running() or review._uncertain):
                messagebox.showinfo("暂不能重新绑定", "请先核实原任务，确认本机执行已停止后再重新绑定。", parent=root)
                return
            rebinding = True
            confirmed = messagebox.askyesno("重新绑定", "关闭登录自启并请求停收，再清除本机身份？身份已过期时只能清除本机。此操作不撤销服务端设备登记。", parent=root)
            rebinding = False
            if confirmed:
                submit("reset")

        def workspace():
            if closing:
                return
            try:
                open_url(SIT_ORIGIN + "/workspace")
            except Exception:
                messagebox.showerror("无法打开工作站", "请检查默认浏览器设置后重试。", parent=root)

        if review:
            surface = CompactWindow(root, state, workspace)
            frame = surface.options
        buttons = NativeButtons(frame, [("连接上海 SIT", connect), ("打开工作站", workspace), ("重新绑定", reset)],
                                daylight=True, horizontal=True, button_width=136 if review else 176)
        buttons.set_enabled(False)
        buttons.set_item_enabled(2, False)
        if review:
            def toggle():
                if not ready or closing or rebinding or busy:
                    return
                background_button.set_enabled(False)
                surface.setting_note.set("正在更新登录自启设置…")
                submit("disable" if review.enabled else "enable")
            background_button = _background_controls(frame, surface.setting_note, toggle)
            buttons.tab_with(background_button)
            if background:
                root.iconify()
            from review_window import TaskPanel
            panel = TaskPanel(surface.body, root, workspace, surface.task_changed)
            surface.attach(buttons, background_button, panel)
            surface.check_version()

            def activate(url):
                nonlocal pending
                root.deiconify()
                root.lift()
                if url:
                    if rebinding:
                        state.set("正在重新绑定，未启动复查。绑定完成后请从原任务重新打开。")
                    elif pending:
                        panel.blocked()
                    else:
                        pending = url
        else:
            version_label(frame, VERSION)
            root.update_idletasks()
            height = root.winfo_reqheight()
            root.minsize(600, height)
            root.geometry(f"600x{height}")

        def close():
            nonlocal closing
            if review and not closing:
                if pending or review.running():
                    root.iconify()
                    return
                if not review._dispatch.acquire(blocking=False):
                    root.after(100, close)
                    return
                try:
                    if review.minimize_if_running(root):
                        return
                    exiting.set()
                finally:
                    review._dispatch.release()
            if not closing:
                closing = True
                exiting.set()
                if review:
                    review.stop.set()
                    background_button.set_enabled(False)
                buttons.set_enabled(False)
                state.set("正在关闭客户端…")
                jobs.put("close")

        caption = reset_feedback = ""
        reset_cleared = False

        def poll():
            nonlocal reset_cleared, reset_feedback, caption, busy, ready, online, background_state, rebinding, pending
            if review and not closing:
                surface.poll_version()
                panel.update_elapsed()
                if ready:
                    channel.poll(activate)
                    if pending and review.start_manual(pending):
                        pending = None
                while not review.progress.empty():
                    scope, stage = review.progress.get()
                    if scope:
                        panel.display(scope, stage)
                    else:
                        panel.blocked()
                    show_background()
            while not results.empty():
                kind, value = results.get_nowait()
                if kind == "closed":
                    root.destroy()
                    return
                if kind == "ready":
                    ready = True
                    if not closing:
                        buttons.set_enabled(True)
                        if review and pending and review.start_manual(pending):
                            pending = None
                        submit("tick")
                    continue
                if kind == "autostart":
                    surface.setting_note.set(value)
                    continue
                if kind == "caption":
                    caption = value
                    continue
                if kind == "review":
                    if not closing:
                        background_state = value
                    continue
                if rebinding and kind not in ("reset", "reset_error", "fatal"):
                    continue
                busy = rebinding = False
                buttons.set_enabled(not closing and ready)
                if kind == "fatal":
                    ready = False
                    pending = None
                    buttons.set_enabled(False)
                    state.set(value)
                    messagebox.showerror("无法恢复连接", value, parent=root)
                elif not closing:
                    if kind in ("reset", "reset_error"):
                        reset_cleared = kind == "reset"
                        reset_feedback = value
                    elif kind == "url":
                        reset_cleared = False
                        reset_feedback = ""
                    if review and kind == "reset":
                        caption = ""
                        surface.setting_note.set("登录自启只影响下次登录 Windows。")
                        panel.clear_binding()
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
                        state.set(reset_feedback or description)
                        buttons.set_primary(primary)
                        label = "刷新连接状态" if primary in (1, 2) else "连接上海 SIT"
                        buttons.set_label(0, "重新打开登录页" if value == _WAITING_FOR_CONFIRMATION else label)
                        buttons.set_item_enabled(2, not reset_cleared and (_can_rebind(value) or bool(reset_feedback)))
                    if review:
                        surface.connected(online, caption)
                    else:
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
