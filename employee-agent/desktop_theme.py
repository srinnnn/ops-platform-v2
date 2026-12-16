"""The existing Portal daylight palette, applied to the native Windows shell."""
import ctypes
from ctypes import wintypes
from pathlib import Path
import sys
import tkinter as tk

PAGE = "#F7F8FA"
SURFACE = "#FFFFFF"
INK = "#17191D"
MUTED = "#5B6472"
LINE = "#E7EAF0"
PRIMARY = "#3478F6"
ACTION = "#245FCC"
ACTION_HOVER = "#194FAE"
CONTROL_TEXT = "#3C424D"
CONTROL_HOVER = "#F2F4F7"
CONTROL_BORDER = "#D8DDE6"
DISABLED_TEXT = "#777F8C"
SUCCESS = "#16A36A"
FONT = "Microsoft YaHei UI"
LOGO = Path(__file__).resolve().parent / "assets" / "baozun-rsc.png"


def _work_area(root):
    # Keep the same logical coordinates as Tk, including Windows DPI virtualization.
    if sys.platform == "win32":
        rect = wintypes.RECT()
        if ctypes.windll.user32.SystemParametersInfoW(0x30, 0, ctypes.byref(rect), 0):
            return rect.left, rect.top, rect.right - rect.left, rect.bottom - rect.top
    return 0, 0, root.winfo_screenwidth(), root.winfo_screenheight()


def _compact_host(root):
    left, top, width, height = _work_area(root)
    # Leave space for the caption, resize borders and shadow outside the client area.
    w, h = min(540, max(1, width - 32)), min(420, max(1, height - 64))
    root.geometry(f"{w}x{h}+{left + (width-w-32)//2}+{top + (height-h-64)//2}")
    root.minsize(min(480, w), min(400, h))
    if w >= 480 and h >= 400:
        return root

    canvas = tk.Canvas(root, bg=SURFACE, highlightthickness=0, bd=0)
    host = tk.Frame(canvas, bg=SURFACE)
    item = canvas.create_window(0, 0, anchor="nw", window=host)
    vertical = tk.Scrollbar(root, command=canvas.yview)
    horizontal = tk.Scrollbar(root, orient="horizontal", command=canvas.xview)
    canvas.configure(yscrollcommand=vertical.set, xscrollcommand=horizontal.set)
    root.grid_rowconfigure(0, weight=1)
    root.grid_columnconfigure(0, weight=1)
    canvas.grid(row=0, column=0, sticky="nsew")

    def scrollbars(event):
        if event.widget is not root:
            return
        need_y = event.height < 400
        need_x = event.width < 480 + (vertical.winfo_reqwidth() if need_y else 0)
        if need_y or (need_x and event.height < 400 + horizontal.winfo_reqheight()):
            vertical.grid(row=0, column=1, sticky="ns")
        else:
            vertical.grid_remove()
        if need_x:
            horizontal.grid(row=1, column=0, sticky="ew")
        else:
            horizontal.grid_remove()

    root.bind("<Configure>", scrollbars, add="+")

    def resize(event):
        cw, ch = max(480, event.width), max(400, event.height)
        canvas.itemconfigure(item, width=cw, height=ch)
        canvas.configure(scrollregion=(0, 0, cw, ch))

    canvas.bind("<Configure>", resize)
    root.bind("<MouseWheel>", lambda e: canvas.yview_scroll(-1 if e.delta > 0 else 1, "units"), add="+")
    return host


def window_body(root, title, subtitle, *, compact=False):
    root.configure(background=PAGE)
    root.option_add("*Font", (FONT, -14))
    window = root
    if compact:
        root = _compact_host(window)
    else:
        root.geometry("640x460")
        root.minsize(600, 460)
    header = tk.Frame(root, background=SURFACE, padx=22 if compact else 24, pady=12 if compact else 18)
    header.pack(fill="x")
    original = tk.PhotoImage(master=root, file=str(LOGO))
    logo = original.subsample(max(1, (max(original.width(), original.height()) + 39)//40))
    window._ops_logo = logo
    window.iconphoto(True, logo)
    tk.Label(header, image=logo, background=SURFACE).pack(side="left", padx=(0, 12))
    titles = tk.Frame(header, background=SURFACE)
    titles.pack(side="left")
    tk.Label(titles, text=title, background=SURFACE, foreground=INK,
             font=(FONT, -18, "bold")).pack(anchor="w")
    if compact:
        tk.Label(header, textvariable=subtitle, background=SURFACE, foreground=MUTED,
                 font=(FONT, -14)).pack(side="right")
    else:
        tk.Label(titles, text=subtitle, background=SURFACE, foreground=MUTED,
                 font=(FONT, -12)).pack(anchor="w", pady=(4, 0))
    tk.Frame(root, background=LINE, height=1).pack(fill="x")
    body = tk.Frame(root, background=SURFACE if compact else PAGE,
                    padx=20 if compact else 24, pady=12 if compact else 24)
    body.pack(fill="both", expand=True)
    return body


def heading(parent, title, description):
    tk.Label(parent, text=title, background=PAGE, foreground=INK,
             font=(FONT, -24, "bold")).pack(anchor="w")
    label = tk.Label(parent, text=description, background=PAGE, foreground=MUTED,
                     justify="left", wraplength=560, font=(FONT, -14))
    label.pack(anchor="w", pady=(8, 20))
    parent.bind("<Configure>", lambda e: label.configure(wraplength=max(1, e.width-48)), add="+")


class StatusSurface(tk.Canvas):
    """One compact status surface, with the same border and spacing as Portal."""
    def __init__(self, parent, text, title="连接状态"):
        super().__init__(parent, background=PAGE, height=120, highlightthickness=0, bd=0)
        self.pack(fill="x", pady=(0, 20))
        self.content = tk.Frame(self, background=SURFACE)
        self._window = self.create_window(16, 16, anchor="nw", window=self.content)
        self._shape = self.create_polygon(0, 0, 1, 1, smooth=True, fill=SURFACE, outline=LINE)
        self.tag_lower(self._shape)
        tk.Label(self.content, text=title, background=SURFACE, foreground=INK,
                 font=(FONT, -14, "bold")).pack(anchor="w")
        row = tk.Frame(self.content, background=SURFACE)
        row.pack(fill="x", pady=(12, 0))
        self.dot = tk.Canvas(row, width=10, height=20, background=SURFACE, highlightthickness=0)
        self.dot.pack(side="left", anchor="n", padx=(0, 10))
        self._dot = self.dot.create_oval(1, 6, 9, 14, fill=PRIMARY, outline="")
        self.label = tk.Label(row, textvariable=text, background=SURFACE, foreground=MUTED,
                              font=(FONT, -14), justify="left", anchor="w", wraplength=500)
        self.label.pack(side="left", fill="both", expand=True)
        self.bind("<Configure>", self._resize)

    def _resize(self, event):
        w, h, r = event.width-1, event.height-1, 12
        self.coords(self._shape, r,1,w-r,1,w,1,w,r,w,h-r,w,h,w-r,h,r,h,1,h,1,h-r,1,r,1,1)
        self.itemconfigure(self._window, width=max(1, w-32), height=max(1, h-32))
        self.label.configure(wraplength=max(1, w-52))

    def connected(self, value):
        self.dot.itemconfigure(self._dot, fill=SUCCESS if value else PRIMARY)


def version_label(parent, version):
    tk.Label(parent, text="版本 " + version, background=PAGE, foreground=MUTED,
             font=(FONT, -12)).pack(anchor="w", pady=(20, 0))
