"""The existing Portal daylight palette, applied to the native Windows shell."""
from pathlib import Path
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


def window_body(root, title, subtitle, *, compact=False):
    root.configure(background=PAGE)
    root.geometry("540x420" if compact else "640x460")
    root.minsize(*(480, 400) if compact else (600, 460))
    root.option_add("*Font", (FONT, -14))
    header = tk.Frame(root, background=SURFACE, padx=22 if compact else 24, pady=12 if compact else 18)
    header.pack(fill="x")
    original = tk.PhotoImage(master=root, file=str(LOGO))
    logo = original.subsample(max(1, (max(original.width(), original.height()) + 39)//40))
    root._ops_logo = logo
    root.iconphoto(True, logo)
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
