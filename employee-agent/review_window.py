"""Read-only progress view for the isolated AF/HCO client."""
import json
import os
from pathlib import Path
import sys
import time
from urllib.parse import urlencode
import subprocess

from review_link import validate_native_review_link

STATES = {
    'checking': ('正在检查客户端', '正在核对本机配置和复查组件，请稍候。'),
    'started': ('正在启动复查工具', '请留意浏览器中的授权页面。运行时关闭窗口只会最小化。'),
    'ready': ('复查工具运行中', '请在浏览器中确认授权，按提示登录商家后台。授权后请等待执行结束。运行时关闭窗口只会最小化。'),
    'finishing': ('正在收尾', '已收到本机结束回执，正在等待复查工具退出。'),
    'finished': ('本机运行已结束', '复查结论请以工作站的任务详情为准。若结果还未显示，请稍后查看原任务。'),
    'merchant_login': ('等待本人登录', '请在已打开的智慧商城窗口登录。核实店铺后会继续这笔任务，请勿关闭窗口。'),
    'automatic': ('正在执行已确认的任务', '请等待本机执行结束，进度和复查结论可在工作站查看。'),
    'busy': ('未启动本次复查', '本机已有任务在运行。请先核对执行记录，等待当前任务结束。'),
    'configuration': ('缺少本机配置', '本次未启动。请联系管理员修复，仍在排队的任务可能自动开始，请勿重复提交。'),
    'failed': ('本次启动未完成', '请查看执行记录核对原任务，勿重复提交。收起提示不会取消任务或停止接收。'),
    'unknown': ('无法确认复查工具已停止', '请勿重新启动任务。请联系管理员确认本机浏览器和原任务的状态。'),
}
START_FAILURES = {
    'bape_prior': ('上次 BAPE 采集停止情况待核实', '本次尚未启动。请联系管理员核对原任务和浏览器，其他品牌仍可接收。'),
    'bape_folder': ('无法读取 BAPE 采集目录', '请联系管理员恢复本机采集目录及访问权限。未占用店铺，配置恢复后将自动接收仍有效的任务。'),
    'bape_signer': ('BAPE 签名配置缺失或不匹配', '请联系管理员核对本机店铺签名。未占用店铺，配置恢复后将自动接收仍有效的任务。'),
    'bape_contract': ('BAPE 店铺采集配置无效', '请联系管理员核对店铺和导出配置。未占用店铺，配置恢复后将自动接收仍有效的任务。'),
    'locked': ('复查文件被占用，启动失败', '已重试 3 次。请关闭占用文件的程序，再到工作站核对原任务。'),
    'resources': ('电脑资源不足，启动失败', '已重试 3 次。请释放内存或关闭占用资源的程序，再核对原任务。'),
    'missing': ('缺少复查组件', '请从工作站重新安装员工机，再核对原任务。'),
    'denied': ('无法访问复查组件', '请联系管理员核对员工机文件权限，再查看原任务。'),
    'cancelled': ('启动已停止', '复查尚未启动，请在工作站核对原任务。'),
}
STATES.update(START_FAILURES)
for index in range(1, 4):
    STATES[f'retry{index}'] = (f'准备重试启动（{index}/3）', '文件被占用或系统资源暂时不足，员工机会自动再试，请勿重复提交。')
TERMINAL = {'finished', 'busy', 'configuration', 'failed', 'unknown', *START_FAILURES}


def execute(url, publish, *, reservation=None, stop=None):
    from review_adapter import launch_review_link, StartAttempts, StartFailure
    attempts = StartAttempts(stop, publish)

    started = stop_unknown = False

    def start(*args, **kwargs):
        nonlocal started
        process = attempts.attempt(subprocess.Popen, *args, **kwargs)
        started = True
        publish('started')
        # Observe the same pipe the pinned adapter drains. Never consume an
        # extra line or pass child output through to the user interface.
        read = process.stdout.readline

        def observe(size):
            nonlocal stop_unknown
            line = read(size)
            if line:
                try:
                    event = json.loads(line)
                except ValueError:
                    return line
                if event == {'event': 'CHILD_READY'}:
                    publish('ready')
                elif event == {'event': 'CHILD_FINISHED'}:
                    publish('finishing')
                elif event == {'event': 'CHILD_STOP_UNKNOWN'}:
                    stop_unknown = True
            return line

        process.stdout.readline = observe
        return process

    try:
        result = launch_review_link(url, process_factory=start, reservation=reservation, stop=stop, attempts=attempts)
    except Exception as error:
        if (stop_unknown or str(error) == 'LOCAL_REVIEW_STOP_UNKNOWN'
                or (started and error.args != ('LOCAL_REVIEW_CHILD_REJECTED',))):
            publish('unknown')
        elif isinstance(error, StartFailure):
            publish(error.args[0])
        elif str(error) == 'P4_LOCAL_TOOL_CONFIGURATION_REQUIRED':
            publish('configuration')
        else:
            publish('failed')
    else:
        publish('finished' if result == 0 else 'unknown')


def run_review_window(url):
    from sit_window import run_sit_window
    validate_native_review_link(url)
    run_sit_window(initial_review=url)
    return 0


def _packet(url):
    if url is None:
        return b'focus'
    if any(ch in url for ch in '\t\r\n'):
        raise ValueError('INVALID_ACTIVATION')
    scope = validate_native_review_link(url)
    legacy = int(url.startswith('ops-anf-employee:'))
    return f"{legacy}:{scope['brand_id']}:{scope['task_id']}".encode('ascii')


def _decode(packet):
    if packet == b'focus':
        return None
    legacy, brand, task = packet.decode('ascii').split(':')
    if legacy not in ('0', '1'):
        raise ValueError('INVALID_ACTIVATION')
    endpoint = 'ops-anf-employee://review' if legacy == '1' else 'ops-p4-review://start'
    url = endpoint + '?' + urlencode(dict(brand_id=brand, application_id='p4-anf-hco-review', task_id=task))
    if _packet(url) != packet:
        raise ValueError('INVALID_ACTIVATION')
    return url


def _session(pid):
    import ctypes as c
    session = c.c_ulong()
    if not c.windll.kernel32.ProcessIdToSessionId(pid, c.byref(session)):
        raise OSError('SESSION_UNAVAILABLE')
    return session.value


def _check_peer(handle, *, server):
    import _winapi as win
    import ctypes as c
    kernel = c.windll.kernel32
    pid = c.c_ulong()
    query = kernel.GetNamedPipeServerProcessId if server else kernel.GetNamedPipeClientProcessId
    if not query(c.c_void_p(handle), c.byref(pid)) or _session(pid.value) != _session(os.getpid()):
        raise OSError('INVALID_WINDOW_PEER')
    process = win.OpenProcess(0x1000, False, pid.value)  # PROCESS_QUERY_LIMITED_INFORMATION
    try:
        size = c.c_ulong(32768)
        image = c.create_unicode_buffer(size.value)
        if not kernel.QueryFullProcessImageNameW(c.c_void_p(process), 0, image, c.byref(size)):
            raise OSError('INVALID_WINDOW_PEER')
        if Path(image.value) != Path(sys.executable):
            raise OSError('INVALID_WINDOW_PEER')
    finally:
        win.CloseHandle(process)


class WindowChannel:
    """One local, nonblocking pipe. No URL, proof, command line or persisted queue."""
    def __init__(self, data):
        import hashlib
        key = hashlib.sha256(os.fsencode(os.path.normcase(data))).hexdigest()
        self.name = rf'\\.\pipe\OpsReview-{_session(os.getpid())}-{key}'
        self.handle = None
        self.connected = False
        self.answered = False

    def claim(self, url, background):
        import _winapi as win
        packet = _packet(url)
        try:
            self.handle = win.CreateNamedPipe(self.name, win.PIPE_ACCESS_DUPLEX | win.FILE_FLAG_FIRST_PIPE_INSTANCE,
                win.PIPE_TYPE_MESSAGE | win.PIPE_READMODE_MESSAGE | 1 | 8,  # NOWAIT, REJECT_REMOTE_CLIENTS
                1, 32, 512, 0, 0)
            return True
        except OSError as exc:
            if exc.winerror not in (5, win.ERROR_PIPE_BUSY):
                raise
        if background:
            return False
        deadline = time.monotonic() + 6
        while True:
            try:
                # SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS: no server impersonation.
                handle = win.CreateFile(self.name, win.GENERIC_READ | win.GENERIC_WRITE,
                                        0, 0, win.OPEN_EXISTING, 0x100000, 0)
                break
            except OSError as exc:
                if exc.winerror != win.ERROR_PIPE_BUSY or time.monotonic() >= deadline:
                    raise
                time.sleep(.04)
        try:
            _check_peer(handle, server=True)
            if win.WriteFile(handle, packet)[0] != len(packet):
                raise OSError('INCOMPLETE_ACTIVATION')
            while time.monotonic() < deadline:
                if win.PeekNamedPipe(handle, 0)[0]:
                    if win.ReadFile(handle, 8)[0] == b'OK':
                        return False
                    break
                time.sleep(.04)
            raise OSError('ACTIVATION_NOT_CONFIRMED')
        finally:
            win.CloseHandle(handle)

    def poll(self, accept):
        import _winapi as win
        import ctypes as c
        try:
            if not self.connected:
                try:
                    win.ConnectNamedPipe(self.handle, False)
                except OSError as exc:
                    if exc.winerror == 536:  # ERROR_PIPE_LISTENING
                        return
                    if exc.winerror != win.ERROR_PIPE_CONNECTED:
                        raise
                self.connected = True
                self.deadline = time.monotonic() + 2
                _check_peer(self.handle, server=False)
            if time.monotonic() < self.deadline:
                length = win.PeekNamedPipe(self.handle, 0)[0]
                if not length:
                    return
                if not self.answered and length <= 512:
                    packet, error = win.ReadFile(self.handle, 512)
                    if not error:
                        self.answered = True
                        accept(_decode(packet))
                        win.WriteFile(self.handle, b'OK')
                        return
        except (OSError, ValueError):
            pass
        c.windll.kernel32.DisconnectNamedPipe(c.c_void_p(self.handle))
        self.connected = self.answered = False

    def close(self):
        if self.handle is not None:
            import _winapi as win
            win.CloseHandle(self.handle)
            self.handle = None


class TaskPanel:
    def __init__(self, parent, root, buttons, background):
        import tkinter as tk
        from desktop_theme import PAGE, LINE, INK, FONT, MUTED
        from native_buttons import NativeButtons

        self.root = root
        self.scope = None
        self.dismissible = False
        self.buttons, self.background = buttons, background
        self.row = tk.Frame(parent, bg=PAGE)
        tk.Frame(self.row, bg=LINE, height=1).pack(fill='x', pady=(14, 12))
        self.heading = tk.StringVar(root)
        self.detail = tk.StringVar(root)
        self.task = tk.StringVar(root)
        actions = tk.Frame(self.row, bg=PAGE)
        actions.pack(side='right', anchor='n', padx=(14, 0))
        self.links = NativeButtons(actions, [('查看执行记录', self.history), ('升级与卸载', self.help_client),
                                            ('收起提示', self.dismiss)],
                                   daylight=True, primary_index=None, button_width=176)
        tk.Label(self.row, textvariable=self.heading, bg=PAGE, fg=INK, font=(FONT, -15, 'bold')).pack(anchor='w')
        tk.Entry(self.row, textvariable=self.task, state='readonly', readonlybackground=PAGE, relief='flat',
                 fg=MUTED, font=(FONT, -13)).pack(fill='x', pady=4)
        tk.Label(self.row, textvariable=self.detail, bg=PAGE, fg=MUTED, justify='left',
                 font=(FONT, -14), wraplength=350, height=3, anchor='nw').pack(fill='x')

    def dismiss(self):
        if not self.dismissible:
            return
        self.row.pack_forget()
        self.buttons.tab_with(self.background)
        self.buttons.focus_first()
        self.root.update_idletasks()
        height = self.root.winfo_reqheight()
        self.root.minsize(600, height)
        self.root.geometry(f'{max(600, self.root.winfo_width())}x{height}')

    def display(self, scope, stage):
        if stage == 'duplicate':
            if not self.row.winfo_manager():
                self.display(scope, 'failed')
                self.detail.set('本机已处理过这笔启动请求，未重复启动。请查看原任务的执行记录。')
            elif scope != self.scope:
                self.detail.set('刚才打开的任务已处理过，未重复启动。此处仍显示当前任务，请在工作站核对原任务。')
            return
        self.scope = scope
        self.brand = scope['brand_id']
        brand = {'e4df136a99874a164cf5910e8f8921c9': 'AF', 'ac21743329a6a4f80f7be4438c19c5ef': 'HCO',
                 'b3fcfcc319ba669fae2a92780cc62601': 'BAPE', '842552234f8c9496f6c55ba2359ae221': 'Rapido',
                 '44fb5b8cf9f4700a8ca57bd06605377e': 'Columbia',
                 '6fda585d42e1e842fcdc26a34888c3be': 'Rituals'}.get(scope['brand_id'], '员工机')
        label, hint = STATES[stage]
        self.dismissible = stage in TERMINAL and stage != 'unknown'
        self.links.set_item_enabled(2, self.dismissible)
        self.heading.set(brand + ' 复查 · ' + label)
        self.detail.set(hint)
        self.task.set('任务编号  ' + scope['task_id'])
        if not self.row.winfo_manager():
            self.row.pack(fill='x', after=self.buttons.frame)
            self.buttons.tab_with(self.links, self.background)
            self.root.update_idletasks()
            height = self.root.winfo_reqheight()
            self.root.minsize(600, height)
            self.root.geometry(f'{max(600, self.root.winfo_width())}x{height}')

    def blocked(self):
        self.detail.set('本机尚未确认空闲，未启动其他任务。请先查看执行记录。')

    def history(self):
        import webbrowser
        from tkinter import messagebox
        from review_link import PORTAL
        try:
            if webbrowser.open_new_tab(PORTAL + '/workspace/history?brand_id=' + self.brand):
                return
        except (OSError, webbrowser.Error):
            pass
        messagebox.showerror('无法打开工作站', '请检查默认浏览器，或返回原任务页面。', parent=self.root)

    def help_client(self):
        from tkinter import messagebox
        from version import VERSION
        messagebox.showinfo('客户端版本 ' + VERSION,
            '任务结束后请退出客户端，使用管理员发布的新版安装包升级。卸载请在 Windows 设置的“已安装的应用”中选择 OPS 员工机客户端。',
            parent=self.root)
