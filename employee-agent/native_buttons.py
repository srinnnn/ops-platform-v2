"""Accessible native Windows buttons embedded in a Tk frame."""
import ctypes
from ctypes import wintypes
import tkinter as tk
import queue
from desktop_theme import (FONT, ACTION as PRIMARY, ACTION_HOVER as PRIMARY_HOVER, CONTROL_TEXT, CONTROL_HOVER,
                           CONTROL_BORDER, DISABLED_TEXT, SURFACE)

user32 = ctypes.WinDLL("user32", use_last_error=True)
kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
LRESULT = ctypes.c_ssize_t
WNDPROC = ctypes.WINFUNCTYPE(LRESULT, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM)
user32.CreateWindowExW.argtypes = [wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
                                   ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.HWND,
                                   wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID]
user32.CreateWindowExW.restype = wintypes.HWND
user32.SetWindowLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_ssize_t]
user32.SetWindowLongPtrW.restype = ctypes.c_ssize_t
user32.CallWindowProcW.argtypes = [ctypes.c_ssize_t, wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.CallWindowProcW.restype = LRESULT
kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
kernel32.GetModuleHandleW.restype = wintypes.HMODULE
user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.DefWindowProcW.restype = LRESULT
user32.SendMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
user32.SendMessageW.restype = LRESULT
user32.IsWindow.argtypes = [wintypes.HWND]
user32.IsWindow.restype = wintypes.BOOL
user32.IsWindowEnabled.argtypes = [wintypes.HWND]
user32.IsWindowEnabled.restype = wintypes.BOOL
user32.EnableWindow.argtypes = [wintypes.HWND, wintypes.BOOL]
user32.EnableWindow.restype = wintypes.BOOL
user32.SetFocus.argtypes = [wintypes.HWND]
user32.SetFocus.restype = wintypes.HWND
user32.SetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPCWSTR]
user32.SetWindowTextW.restype = wintypes.BOOL
user32.GetKeyState.argtypes = [ctypes.c_int]
user32.GetKeyState.restype = ctypes.c_short
user32.InvalidateRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT), wintypes.BOOL]
user32.InvalidateRect.restype = wintypes.BOOL
user32.FillRect.argtypes = [wintypes.HDC, ctypes.POINTER(wintypes.RECT), wintypes.HBRUSH]
user32.FillRect.restype = ctypes.c_int
user32.DrawTextW.argtypes = [wintypes.HDC, wintypes.LPCWSTR, ctypes.c_int, ctypes.POINTER(wintypes.RECT), wintypes.UINT]
user32.DrawTextW.restype = ctypes.c_int
user32.DrawFocusRect.argtypes = [wintypes.HDC, ctypes.POINTER(wintypes.RECT)]
user32.DrawFocusRect.restype = wintypes.BOOL


class DRAWITEMSTRUCT(ctypes.Structure):
    _fields_ = [("CtlType", wintypes.UINT), ("CtlID", wintypes.UINT), ("itemID", wintypes.UINT),
                ("itemAction", wintypes.UINT), ("itemState", wintypes.UINT), ("hwndItem", wintypes.HWND),
                ("hDC", wintypes.HDC), ("rcItem", wintypes.RECT), ("itemData", ctypes.c_size_t)]


class TRACKMOUSEEVENT(ctypes.Structure):
    _fields_ = [("cbSize", wintypes.DWORD), ("dwFlags", wintypes.DWORD),
                ("hwndTrack", wintypes.HWND), ("dwHoverTime", wintypes.DWORD)]


user32.TrackMouseEvent.argtypes = [ctypes.POINTER(TRACKMOUSEEVENT)]
user32.TrackMouseEvent.restype = wintypes.BOOL
gdi32 = ctypes.WinDLL("gdi32", use_last_error=True)
gdi32.CreateSolidBrush.argtypes = [wintypes.DWORD]
gdi32.CreateSolidBrush.restype = wintypes.HBRUSH
gdi32.CreatePen.argtypes = [ctypes.c_int, ctypes.c_int, wintypes.DWORD]
gdi32.CreatePen.restype = wintypes.HPEN
gdi32.SelectObject.argtypes = [wintypes.HDC, wintypes.HANDLE]
gdi32.SelectObject.restype = wintypes.HANDLE
gdi32.DeleteObject.argtypes = [wintypes.HANDLE]
gdi32.DeleteObject.restype = wintypes.BOOL
gdi32.RoundRect.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int]
gdi32.RoundRect.restype = wintypes.BOOL
gdi32.SetBkMode.argtypes = [wintypes.HDC, ctypes.c_int]
gdi32.SetBkMode.restype = ctypes.c_int
gdi32.SetTextColor.argtypes = [wintypes.HDC, wintypes.DWORD]
gdi32.SetTextColor.restype = wintypes.DWORD
gdi32.CreateFontW.argtypes = [ctypes.c_int] * 5 + [wintypes.DWORD] * 8 + [wintypes.LPCWSTR]
gdi32.CreateFontW.restype = wintypes.HFONT


def _color(hex_value):
    value = hex_value.lstrip("#")
    return int(value[0:2], 16) | (int(value[2:4], 16) << 8) | (int(value[4:6], 16) << 16)


class NativeButtons:
    def __init__(self, parent, items, *, daylight=False, horizontal=False, primary_index=0, button_width=156):
        items = list(items)
        self._daylight = daylight
        self._enabled = True
        self._disabled_items = set()
        self._hovered = set()
        self._font = None
        self._timer = None
        self._child_original = {}
        self._tab_bindings = []
        self._primary_index = primary_index
        self._tab_handles = None
        self._labels = [label for label, _ in items]
        if daylight:
            width = max(0, len(items) * (button_width + 12) - 12) if horizontal else button_width
            height = 40 if horizontal else max(0, len(items) * 52 - 12)
            background = parent.cget("background")
            self.frame = tk.Frame(parent, width=width, height=height, background=background, takefocus=1)
            self._background = sum((value // 256) << (8 * i) for i, value in enumerate(self.frame.winfo_rgb(background)))
        else:
            self.frame = tk.Frame(parent, width=160, height=38 * len(items))
        self.frame.pack(anchor="w")
        self.frame.pack_propagate(False)
        self.frame.update_idletasks()
        self.hwnd = self.frame.winfo_id()
        self.callbacks = {100 + i: action for i, (_, action) in enumerate(items)}
        self.pending = queue.SimpleQueue()
        self._proc = WNDPROC(self._dispatch)
        self._original = user32.SetWindowLongPtrW(self.hwnd, -4, ctypes.cast(self._proc, ctypes.c_void_p).value)
        if not self._original:
            raise ctypes.WinError(ctypes.get_last_error())
        self.handles = []
        self._child_proc = WNDPROC(self._button_dispatch)
        self.frame.bind("<Destroy>", self._restore, add="+")
        try:
            if daylight:
                self._font = gdi32.CreateFontW(-14, 0, 0, 0, 500, 0, 0, 0, 1, 0, 0, 5, 0, FONT)
                if not self._font:
                    raise ctypes.WinError(ctypes.get_last_error())
            for i, (label, _) in enumerate(items):
                x = i * (button_width + 12) if daylight and horizontal else 0
                y = 0 if daylight and horizontal else i * (52 if daylight else 38)
                handle = user32.CreateWindowExW(0, "BUTTON", label, 0x50010000 | (0xB if daylight else 0),
                                               x, y, button_width if daylight else 150, 40 if daylight else 32, self.hwnd,
                                               wintypes.HMENU(100 + i), kernel32.GetModuleHandleW(None), None)
                if not handle:
                    raise ctypes.WinError(ctypes.get_last_error())
                self.handles.append(handle)
                if daylight:
                    user32.SendMessageW(handle, 0x30, self._font, 1)  # WM_SETFONT
                    original = user32.SetWindowLongPtrW(handle, -4, ctypes.cast(self._child_proc, ctypes.c_void_p).value)
                    if not original:
                        raise ctypes.WinError(ctypes.get_last_error())
                    self._child_original[handle] = original
            if daylight:
                self.frame.bind("<FocusIn>", lambda event: self.focus_first() if event.widget is self.frame else None)
                top = self.frame.winfo_toplevel()
                for sequence in ("<Tab>", "<Shift-Tab>"):
                    binding = top.bind(sequence, self._enter_group, add="+")
                    self._tab_bindings.append((top, sequence, binding))
        except BaseException:
            self._restore()
            self.frame.destroy()
            raise
        self._timer = self.frame.after(50, self._poll)

    def _dispatch(self, hwnd, message, wparam, lparam):
        if self._daylight and message == 0x002B and lparam:  # WM_DRAWITEM
            item = ctypes.cast(lparam, ctypes.POINTER(DRAWITEMSTRUCT)).contents
            if item.CtlType == 4 and item.hwndItem in self.handles:
                self._draw(item)
                return 1
        if message == 0x0111 and (wparam >> 16) == 0:
            action = self.callbacks.get(wparam & 0xFFFF)
            if action is not None and self._enabled and (wparam & 0xFFFF) - 100 not in self._disabled_items:
                self.pending.put(wparam & 0xFFFF)
                return 0
        return self._forward(self._original, hwnd, message, wparam, lparam)

    @staticmethod
    def _forward(original, hwnd, message, wparam, lparam):
        if original:
            return user32.CallWindowProcW(original, hwnd, message, wparam, lparam)
        return user32.DefWindowProcW(hwnd, message, wparam, lparam)

    def _button_dispatch(self, hwnd, message, wparam, lparam):
        original = self._child_original.get(hwnd)
        if message == 0x200 and hwnd not in self._hovered:  # WM_MOUSEMOVE
            self._hovered.add(hwnd)
            tracking = TRACKMOUSEEVENT(ctypes.sizeof(TRACKMOUSEEVENT), 2, hwnd, 0)
            user32.TrackMouseEvent(ctypes.byref(tracking))
            user32.InvalidateRect(hwnd, None, False)
        elif message == 0x2A3:  # WM_MOUSELEAVE
            self._hovered.discard(hwnd)
            user32.InvalidateRect(hwnd, None, False)
        elif message == 0x100 and wparam in (9, 13, 37, 38, 39, 40):
            if wparam == 13 and self._enabled:
                user32.SendMessageW(hwnd, 0xF5, 0, 0)
            else:
                step = -1 if wparam in (37, 38) or (wparam == 9 and user32.GetKeyState(16) < 0) else 1
                handles = self._tab_handles if wparam == 9 and self._tab_handles else self.handles
                index = handles.index(hwnd)
                for offset in range(1, len(handles) + 1):
                    candidate = handles[(index + step * offset) % len(handles)]
                    if user32.IsWindowEnabled(candidate):
                        user32.SetFocus(candidate)
                        break
            return 0
        result = self._forward(original, hwnd, message, wparam, lparam)
        if message in (7, 8):  # Focus changes must redraw the owner-drawn ring.
            user32.InvalidateRect(hwnd, None, False)
        return result

    def _draw(self, item):
        index = self.handles.index(item.hwndItem)
        disabled = bool(item.itemState & 4) or not self._enabled
        pressed = bool(item.itemState & 1)
        hovered = item.hwndItem in self._hovered
        primary = index == self._primary_index
        if disabled:
            fill, border, text = CONTROL_HOVER, CONTROL_BORDER, DISABLED_TEXT
        elif primary:
            fill = PRIMARY_HOVER if hovered or pressed else PRIMARY
            border, text = fill, SURFACE
        else:
            fill, border, text = CONTROL_HOVER if hovered or pressed else SURFACE, CONTROL_BORDER, CONTROL_TEXT
        brush = gdi32.CreateSolidBrush(_color(fill))
        pen = gdi32.CreatePen(0, 1, _color(border))
        background = gdi32.CreateSolidBrush(self._background)
        old_brush = old_pen = old_font = None
        try:
            user32.FillRect(item.hDC, ctypes.byref(item.rcItem), background)
            old_brush = gdi32.SelectObject(item.hDC, brush)
            old_pen = gdi32.SelectObject(item.hDC, pen)
            old_font = gdi32.SelectObject(item.hDC, self._font)
            rect = item.rcItem
            gdi32.RoundRect(item.hDC, rect.left, rect.top, rect.right, rect.bottom, 16, 16)
            gdi32.SetBkMode(item.hDC, 1)
            gdi32.SetTextColor(item.hDC, _color(text))
            text_rect = wintypes.RECT(rect.left + int(pressed), rect.top + int(pressed), rect.right, rect.bottom)
            user32.DrawTextW(item.hDC, self._labels[index], -1, ctypes.byref(text_rect), 0x25)  # CENTER|VCENTER|SINGLELINE
            if item.itemState & 0x10 and not disabled:
                focus = wintypes.RECT(rect.left + 4, rect.top + 4, rect.right - 4, rect.bottom - 4)
                user32.DrawFocusRect(item.hDC, ctypes.byref(focus))
        finally:
            if old_font:
                gdi32.SelectObject(item.hDC, old_font)
            if old_pen:
                gdi32.SelectObject(item.hDC, old_pen)
            if old_brush:
                gdi32.SelectObject(item.hDC, old_brush)
            for resource in (brush, pen, background):
                if resource:
                    gdi32.DeleteObject(resource)

    def tab_with(self, *others):
        groups = (self, *others)
        handles = [handle for group in groups for handle in group.handles]
        for group in groups:
            group._tab_handles = handles

    def set_primary(self, index):
        if self._primary_index != index:
            self._primary_index = index
            for handle in self.handles:
                user32.InvalidateRect(handle, None, False)

    def set_label(self, index, label):
        if self._labels[index] != label:
            handle = self.handles[index]
            if not user32.SetWindowTextW(handle, label):
                raise ctypes.WinError(ctypes.get_last_error())
            self._labels[index] = label
            user32.InvalidateRect(handle, None, False)

    def set_item_enabled(self, index, enabled):
        if enabled:
            self._disabled_items.discard(index)
        else:
            self._disabled_items.add(index)
        handle = self.handles[index]
        user32.EnableWindow(handle, self._enabled and enabled)
        user32.InvalidateRect(handle, None, False)

    def set_enabled(self, enabled):
        self._enabled = bool(enabled)
        if not self._enabled:
            while not self.pending.empty():
                self.pending.get_nowait()
        for index, handle in enumerate(self.handles):
            if user32.IsWindow(handle):
                user32.EnableWindow(handle, self._enabled and index not in self._disabled_items)
                user32.InvalidateRect(handle, None, True)

    def focus_first(self):
        """Focus a real native button on explicit entry, never from polling."""
        if self._enabled:
            handles = self.handles
            if self._primary_index is not None:
                handles = handles[self._primary_index:] + handles[:self._primary_index]
            for handle in handles:
                if user32.IsWindow(handle) and user32.IsWindowEnabled(handle):
                    user32.SetFocus(handle)
                    return True
        return False

    def _enter_group(self, event):
        if event.widget is self.frame.winfo_toplevel() and self.focus_first():
            if event.state & 1:
                for handle in reversed(self._tab_handles or self.handles):
                    if user32.IsWindowEnabled(handle):
                        user32.SetFocus(handle)
                        break
            return "break"

    def _poll(self):
        while not self.pending.empty():
            identifier = self.pending.get_nowait()
            if self._enabled and identifier - 100 not in self._disabled_items:
                self.callbacks[identifier]()
        if self._original:
            self._timer = self.frame.after(50, self._poll)

    def _restore(self, event=None):
        if event is not None and event.widget is not self.frame:
            return
        self._enabled = False
        while not self.pending.empty():
            self.pending.get_nowait()
        if self._timer is not None:
            try:
                self.frame.after_cancel(self._timer)
            except tk.TclError:
                pass
            self._timer = None
        for top, sequence, binding in self._tab_bindings:
            try:
                top.unbind(sequence, binding)
            except tk.TclError:
                pass
        self._tab_bindings.clear()
        for handle, original in self._child_original.items():
            if user32.IsWindow(handle):
                user32.SetWindowLongPtrW(handle, -4, original)
        self._child_original.clear()
        if self._original:
            if user32.IsWindow(self.hwnd):
                user32.SetWindowLongPtrW(self.hwnd, -4, self._original)
            self._original = 0
        if self._font:
            gdi32.DeleteObject(self._font)
            self._font = None
