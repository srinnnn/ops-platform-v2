"""Read-only progress view for the isolated AF/HCO client."""
import json
from queue import SimpleQueue
import subprocess
from threading import Thread
import webbrowser

from review_link import PORTAL, validate_native_review_link
from version import VERSION

STATES = {
    'checking': ('正在检查客户端', '正在核对本机配置和复查组件，请稍候。'),
    'started': ('正在启动复查工具', '请留意浏览器中的授权页面。运行时关闭窗口只会最小化。'),
    'ready': ('复查工具运行中', '请在浏览器中确认授权，按提示登录商家后台。授权后请等待执行结束。运行时关闭窗口只会最小化。'),
    'finishing': ('正在收尾', '已收到本机结束回执，正在等待复查工具退出。'),
    'finished': ('本机运行已结束', '复查结论请以工作站的任务详情为准。若结果还未显示，请稍后查看原任务。'),
    'invalid': ('无法识别任务', '请从工作站的原任务重新打开复查。'),
    'configuration': ('缺少本机配置', '请联系管理员核对这台电脑的复查配置。'),
    'failed': ('本机运行未确认完成', '请先查看原任务状态，不要重复启动。如仍无法确认，请联系管理员核对本机配置和运行记录。'),
    'unknown': ('无法确认复查工具已停止', '请勿重新启动任务。请联系管理员确认本机浏览器和原任务的状态。'),
}
TERMINAL = {'finished', 'invalid', 'configuration', 'failed', 'unknown'}


def execute(url, publish):
    from review_adapter import launch_review_link

    stop_unknown = False

    def start(*args, **kwargs):
        process = subprocess.Popen(*args, **kwargs)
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
        result = launch_review_link(url, process_factory=start)
    except Exception as error:
        if stop_unknown or str(error) == 'LOCAL_REVIEW_STOP_UNKNOWN':
            publish('unknown')
        elif str(error) == 'P4_LOCAL_TOOL_CONFIGURATION_REQUIRED':
            publish('configuration')
        else:
            publish('failed')
    else:
        publish('finished' if result == 0 else 'failed')


def run_review_window(url):
    import tkinter as tk
    from tkinter import messagebox
    from desktop_theme import window_body, StatusSurface, PAGE, INK, FONT, MUTED
    from native_buttons import NativeButtons

    try:
        scope = validate_native_review_link(url)
    except ValueError:
        scope = None
    root = tk.Tk()
    title = 'AF / HCO 活动复查'
    if scope:
        title = ('AF' if scope['brand_id'] == 'e4df136a99874a164cf5910e8f8921c9' else 'HCO') + ' 活动复查'
    body = window_body(root, title, 'OPS 员工机客户端   ·   版本 ' + VERSION)
    heading = tk.StringVar(root)
    detail = tk.StringVar(root)
    tk.Label(body, textvariable=heading, background=PAGE, foreground=INK,
             font=(FONT, -24, 'bold')).pack(anchor='w')
    tk.Label(body, text='在工作站的“执行记录”中打开原任务，查看进度和结果。', background=PAGE,
             foreground=MUTED).pack(anchor='w', pady=(8, 12))
    surface = StatusSurface(body, detail, title='运行提示')
    actions = tk.Frame(body, background=PAGE)
    actions.pack(anchor='w')
    if scope:
        task = tk.StringVar(root, value=scope['task_id'])
        row = tk.Frame(body, background=PAGE)
        row.pack(fill='x', pady=(18, 0))
        tk.Label(row, text='任务编号', background=PAGE, foreground=MUTED).pack(side='left')
        tk.Entry(row, textvariable=task, state='readonly', readonlybackground=PAGE, relief='flat',
                 foreground=MUTED).pack(side='left', fill='x', expand=True, padx=8)

    updates = SimpleQueue()
    status = 'checking'
    controls = None

    def close():
        if status in TERMINAL:
            root.destroy()
        else:
            root.iconify()

    def workspace():
        try:
            if webbrowser.open(PORTAL + ('/workspace/history?brand_id=' + scope['brand_id'] if scope else '/workspace')):
                return
        except (OSError, webbrowser.Error):
            pass
        messagebox.showerror('无法打开工作站', '请检查默认浏览器，或返回原任务页面。', parent=root)

    def help_client():
        messagebox.showinfo('客户端版本 ' + VERSION,
            '请等所有任务结束后退出客户端。\n\n升级时，请使用管理员发布的新版安装包，点击“安装或升级”，无需先卸载。\n\n卸载时，请在 Windows 设置 → 应用 → 已安装的应用中找到“OPS 员工机客户端”，选择卸载。', parent=root)

    def display(state):
        nonlocal status, controls
        status = state
        label, hint = STATES[state]
        root.title(title + ' · ' + label)
        heading.set(label)
        detail.set(hint)
        if controls is None or status in TERMINAL:
            if controls:
                controls.frame.destroy()
            controls = NativeButtons(actions, [('查看执行记录', workspace), ('升级与卸载', help_client),
                ('退出' if status in TERMINAL else '最小化', close)], daylight=True, horizontal=True)

    def poll():
        while not updates.empty():
            display(updates.get_nowait())
            if status in TERMINAL:
                return
        root.after(100, poll)

    root.protocol('WM_DELETE_WINDOW', close)
    display('checking' if scope else 'invalid')
    if scope:
        worker = Thread(target=execute, args=(url, updates.put), name='review-launch')
        root.after_idle(worker.start)
        root.after(100, poll)
    root.mainloop()
    if status != 'finished':
        raise ValueError('REVIEW_NOT_CONFIRMED')
    return 0
