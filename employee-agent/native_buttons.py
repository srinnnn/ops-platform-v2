"""Accessible native Windows buttons embedded in a Tk frame."""
import ctypes
from ctypes import wintypes
import tkinter as tk
import queue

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


class NativeButtons:
    def __init__(self, parent, items):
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
        self.frame.bind("<Destroy>", self._restore, add="+")
        try:
            for i, (label, _) in enumerate(items):
                handle = user32.CreateWindowExW(0, "BUTTON", label, 0x50010000,
                                               0, i * 38, 150, 32, self.hwnd,
                                               wintypes.HMENU(100 + i), kernel32.GetModuleHandleW(None), None)
                if not handle:
                    raise ctypes.WinError(ctypes.get_last_error())
                self.handles.append(handle)
        except BaseException:
            self._restore()
            raise
        self.frame.after(50, self._poll)

    def _dispatch(self, hwnd, message, wparam, lparam):
        if message == 0x0111 and (wparam >> 16) == 0:
            action = self.callbacks.get(wparam & 0xFFFF)
            if action is not None:
                self.pending.put(wparam & 0xFFFF)
                return 0
        return user32.CallWindowProcW(self._original, hwnd, message, wparam, lparam)

    def _poll(self):
        while not self.pending.empty():
            self.callbacks[self.pending.get_nowait()]()
        self.frame.after(50, self._poll)

    def _restore(self, event=None):
        if event is not None and event.widget is not self.frame:
            return
        if self._original:
            user32.SetWindowLongPtrW(self.hwnd, -4, self._original)
            self._original = 0
