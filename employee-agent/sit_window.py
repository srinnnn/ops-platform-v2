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


def _configuration_warning(issues):
    from review_configuration import AF_BRANDS
    from review_window import MISSING
    brands = '/'.join(label for name, label in (('anf', 'AF'), ('hco', 'HCO')) if AF_BRANDS[name] in issues)
    missing = MISSING[next(iter(issues.values()))] if len(set(issues.values())) == 1 else MISSING['credentials']
    return f"{brands} {missing}缺失或无效。请联系管理员修复，其他品牌仍可接收。"


def _background_controls(frame, note, toggle):
    tk.Frame(frame, bg=LINE, height=1).pack(fill="x", pady=(22, 18))
    row = tk.Frame(frame, bg=PAGE)
    row.pack(fill="x")
    control = tk.Frame(row, bg=PAGE)
    control.pack(side="right", anchor="n", padx=(14, 0))
    button = NativeButtons(control, [("开启登录自启", toggle)], daylight=True, primary_index=None, button_width=176)
    button.set_enabled(False)
    tk.Label(row, text="任务接收与 Windows 登录自启", bg=PAGE, fg=INK, font=(FONT, -15, "bold")).pack(anchor="w")
    tk.Label(row, textvariable=note, bg=PAGE, fg=MUTED, font=(FONT, -14),
             height=2, anchor="nw", justify="left", wraplength=352).pack(fill="x", pady=(5, 0))
    tk.Label(frame, text="连接后自动接收本人已确认任务。登录自启只影响下次登录 Windows。空闲时关闭即退出，执行中关闭只会最小化。",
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
        self.progress = queue.SimpleQueue()
        self._shown = set()
        self.manual = False
        self.manual_stop = threading.Event()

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
        from review_window import execute, TERMINAL, MISSING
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
                issue = self.settings().get(scope['brand_id']) if self.settings else None
                if issue:
                    outcome = issue
                else:
                    execute(url, publish, reservation=owner, stop=self.manual_stop)
        except Exception as exc:
            if exc.args == ('LOCAL_REVIEW_IN_PROGRESS',):
                outcome = 'busy'
        finally:
            if outcome in ('busy', 'configuration') or outcome in MISSING:
                self._shown.discard((scope['brand_id'], scope['task_id']))
            if outcome == 'unknown':
                self._uncertain = True
                self.result = '停止结果待确认，已暂停接续。请在工作站核实。'
            self.progress.put((scope, outcome))
            self.finished.set()

    def _run(self, url, proof, reservation):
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
            if run(url, approved_verifier=proof, stop=self.stop, reservation=reservation) != 0:
                raise RuntimeError("REVIEW_NOT_CONFIRMED")
            outcome = 'finished'
            self.result = _FINISHED_WAITING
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
            if self.startup.current():
                self.disable()
            try:
                connection.disable_reviews()
            except Exception:
                pass  # Core also expires availability after 30 seconds.
            connection.reset()

    def update(self, connection, action):
        if not self._dispatch.acquire(blocking=False):
            return "正在核对本机任务，请稍候。"
        try:
            return self._update(connection, action)
        finally:
            self._dispatch.release()

    def _update(self, connection, action):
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
                issues = self.settings() if self.settings else {}
                try:
                    task = connection.take_review(binding)
                except FileExistsError:
                    return "该授权已使用，本次未重复启动。请在工作站核实。"
                except Exception:
                    return "领取结果待确认，正在向工作站核对。"
                if not task:
                    return _configuration_warning(issues) if issues else self.result or _WAITING_FOR_REVIEW
                if (self.closing.is_set() or self.stop.is_set()
                        or binding != connection.current_binding() or startup_binding != self.startup.current()):
                    return "设备状态已变化，未启动任务。请在工作站核实。"
                from review_link import validate_dispatch_link
                scope = validate_dispatch_link(task[0])
                if scope['application_id'] == 'p4-anf-hco-review' and self.settings:
                    issues = self.settings()
                if scope['brand_id'] in issues:
                    self._shown.add((scope['brand_id'], scope['task_id']))
                    self.progress.put((scope, issues[scope['brand_id']]))
                    self.result = ""
                    return _configuration_warning(issues)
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
        def settings():
            from review_configuration import review_configuration_issues
            return review_configuration_issues(data.parent / "p4-review", os.environ)
        review = BackgroundReview(Startup(executable), exiting, settings=settings)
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
                            review.reset_binding(connection)
                            results.put(("review", ("连接后自动接收本人已确认的任务。", False, False)))
                        else:
                            connection.reset()
                        results.put(("reset", "原本机连接已解除，请点击连接上海 SIT。"))
                    elif action in ("tick", "enable", "disable"):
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
                    results.put(("reset" if action == "reset" else "error", "连接暂时无法核实，已保留原记录；请检查网络或重新登录中台。"))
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
        frame = window_body(root, "员工机客户端", "员工数字工作站")
        state = tk.StringVar(value="正在读取本机连接状态…")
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
            note.set(message)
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
            confirmed = messagebox.askyesno("重新绑定", "关闭登录自启，解除这台电脑保存的连接并重新进行公司身份确认？历史任务和其他本机数据会保留。", parent=root)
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

        buttons = NativeButtons(frame, [("连接上海 SIT", connect), ("打开工作站", workspace), ("重新绑定", reset)],
                                daylight=True, horizontal=True, button_width=176)
        buttons.set_enabled(False)
        buttons.set_item_enabled(2, False)
        if review:
            note = tk.StringVar(value="正在检查后台设置…")
            def toggle():
                if not ready or closing or rebinding or busy:
                    return
                background_button.set_enabled(False)
                note.set("正在更新 Windows 登录自启设置…")
                submit("disable" if review.enabled else "enable")
            background_button = _background_controls(frame, note, toggle)
            buttons.tab_with(background_button)
            if background:
                root.iconify()
            from review_window import TaskPanel
            panel = TaskPanel(frame, root, buttons, background_button)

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

        def poll():
            nonlocal busy, ready, online, background_state, rebinding, pending
            if review and not closing:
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
                if kind == "review":
                    if not closing:
                        background_state = value
                    continue
                if rebinding and kind not in ("reset", "fatal"):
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
