"""Native HWND tests operate only the synthetic windows created by this file.

ComputerUse initialization is unavailable in this task; these tests exercise
the existing project Win32/Tk path, not a successful ComputerUse session.
"""
import ctypes
from ctypes import wintypes
import gc
import time
import tkinter as tk
import unittest

from native_buttons import NativeButtons, user32, kernel32, gdi32, _color
from desktop_theme import ACTION, ACTION_HOVER, MUTED, CONTROL_TEXT, INK, PAGE, SURFACE

user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowTextW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
user32.GetWindowRect.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.RECT)]
user32.GetFocus.argtypes = []
user32.GetFocus.restype = wintypes.HWND
user32.GetWindowLongPtrW.argtypes = [wintypes.HWND, ctypes.c_int]
user32.GetWindowLongPtrW.restype = ctypes.c_ssize_t
user32.GetDC.argtypes = [wintypes.HWND]
user32.GetDC.restype = wintypes.HDC
user32.ReleaseDC.argtypes = [wintypes.HWND, wintypes.HDC]
user32.ReleaseDC.restype = ctypes.c_int
user32.UpdateWindow.argtypes = [wintypes.HWND]
user32.UpdateWindow.restype = wintypes.BOOL
user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
user32.SetCursorPos.argtypes = [ctypes.c_int, ctypes.c_int]
user32.SetCursorPos.restype = wintypes.BOOL
user32.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
user32.GetAncestor.restype = wintypes.HWND
user32.SetForegroundWindow.argtypes = [wintypes.HWND]
user32.SetForegroundWindow.restype = wintypes.BOOL
user32.GetForegroundWindow.argtypes = []
user32.GetForegroundWindow.restype = wintypes.HWND
gdi32.GetPixel.argtypes = [wintypes.HDC, ctypes.c_int, ctypes.c_int]
gdi32.GetPixel.restype = wintypes.DWORD
gdi32.GetObjectW.argtypes = [wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID]
gdi32.GetObjectW.restype = ctypes.c_int
kernel32.GetCurrentProcess.argtypes = []
kernel32.GetCurrentProcess.restype = wintypes.HANDLE
user32.GetGuiResources.argtypes = [wintypes.HANDLE, wintypes.DWORD]
user32.GetGuiResources.restype = wintypes.DWORD


class LOGFONT(ctypes.Structure):
    _fields_ = [("height", wintypes.LONG), ("width", wintypes.LONG), ("escape", wintypes.LONG),
                ("orientation", wintypes.LONG), ("weight", wintypes.LONG),
                ("italic", wintypes.BYTE), ("underline", wintypes.BYTE), ("strikeout", wintypes.BYTE),
                ("charset", wintypes.BYTE), ("out", wintypes.BYTE), ("clip", wintypes.BYTE),
                ("quality", wintypes.BYTE), ("pitch", wintypes.BYTE), ("face", wintypes.WCHAR * 32)]


class KEYBDINPUT(ctypes.Structure):
    _fields_ = [("vk", wintypes.WORD), ("scan", wintypes.WORD), ("flags", wintypes.DWORD),
                ("time", wintypes.DWORD), ("extra", ctypes.c_size_t)]


class MOUSEINPUT(ctypes.Structure):
    _fields_ = [("dx", wintypes.LONG), ("dy", wintypes.LONG), ("data", wintypes.DWORD),
                ("flags", wintypes.DWORD), ("time", wintypes.DWORD), ("extra", ctypes.c_size_t)]


class INPUTVALUE(ctypes.Union):
    _fields_ = [("keyboard", KEYBDINPUT), ("mouse", MOUSEINPUT)]


class INPUT(ctypes.Structure):
    _fields_ = [("type", wintypes.DWORD), ("value", INPUTVALUE)]


user32.SendInput.argtypes = [wintypes.UINT, ctypes.POINTER(INPUT), ctypes.c_int]
user32.SendInput.restype = wintypes.UINT


class NativeDaylightButtonTests(unittest.TestCase):
    def test_enabled_text_contrast_meets_ui_standard(self):
        def luminance(color):
            channels = [int(color[i:i + 2], 16) / 255 for i in (1, 3, 5)]
            linear = [c / 12.92 if c <= .04045 else ((c + .055) / 1.055) ** 2.4 for c in channels]
            return sum(c * weight for c, weight in zip(linear, (.2126, .7152, .0722)))
        for text, background in [(SURFACE, ACTION), (SURFACE, ACTION_HOVER),
                                  (MUTED, PAGE), (MUTED, SURFACE),
                                  (CONTROL_TEXT, SURFACE), (INK, PAGE)]:
            values = sorted((luminance(text), luminance(background)))
            self.assertGreaterEqual((values[1] + .05) / (values[0] + .05), 4.5,
                                    (text, background))

    def setUp(self):
        self.root = tk.Tk()
        self.root.title("合成原生按钮验收")
        self.root.configure(background="#F7F8FA")
        self.root.geometry("600x240+60+60")
        self.root.update()
        self.addCleanup(self.root.destroy)
        self.actions = []
        self.cursor = wintypes.POINT()
        user32.GetCursorPos(ctypes.byref(self.cursor))
        self.addCleanup(lambda: user32.SetCursorPos(self.cursor.x, self.cursor.y))

    def make(self, **options):
        result = NativeButtons(self.root, [("连接上海 SIT", lambda: self.actions.append("connect")),
                                           ("重新绑定", lambda: self.actions.append("reset")),
                                           ("打开工作站", lambda: self.actions.append("workspace"))], **options)
        self.root.update()
        return result

    def pump(self, predicate=lambda: False, timeout=.15):
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            self.root.update()
            if predicate():
                return True
            time.sleep(.005)
        return bool(predicate())

    def rectangle(self, handle):
        rect = wintypes.RECT()
        self.assertTrue(user32.GetWindowRect(handle, ctypes.byref(rect)))
        return rect

    def pixel(self, handle, x=10, y=20):
        user32.InvalidateRect(handle, None, True)
        user32.UpdateWindow(handle)
        self.root.update()
        dc = user32.GetDC(handle)
        try:
            return gdi32.GetPixel(dc, x, y)
        finally:
            user32.ReleaseDC(handle, dc)

    def key(self, code, *, shift=False):
        # Fail before injection if the foreground was not our synthetic window.
        own = user32.GetAncestor(self.root.winfo_id(), 2)
        self.assertEqual(user32.GetForegroundWindow(), own)
        values = [(16, 0)] if shift else []
        values += [(code, 0), (code, 2)]
        if shift:
            values.append((16, 2))
        inputs = (INPUT * len(values))(*(INPUT(1, INPUTVALUE(keyboard=KEYBDINPUT(vk, 0, flags, 0, 0))) for vk, flags in values))
        self.assertEqual(user32.SendInput(len(inputs), inputs, ctypes.sizeof(INPUT)), len(inputs))
        self.pump()

    def test_default_keeps_native_buttons_labels_and_old_dimensions(self):
        buttons = self.make()
        for index, handle in enumerate(buttons.handles):
            value = ctypes.create_unicode_buffer(100)
            user32.GetClassNameW(handle, value, len(value))
            self.assertEqual(value.value, "Button")
            user32.GetWindowTextW(handle, value, len(value))
            self.assertEqual(value.value, ["连接上海 SIT", "重新绑定", "打开工作站"][index])
            rect = self.rectangle(handle)
            self.assertEqual((rect.right - rect.left, rect.bottom - rect.top), (150, 32))
        self.assertEqual(self.rectangle(buttons.handles[1]).top - self.rectangle(buttons.handles[0]).top, 38)
        user32.SendMessageW(buttons.handles[0], 0xF5, 0, 0)
        self.assertTrue(self.pump(lambda: self.actions == ["connect"]))

    def test_daylight_horizontal_metrics_font_and_real_accessible_buttons(self):
        buttons = self.make(daylight=True, horizontal=True)
        self.assertEqual(buttons.frame.winfo_width(), 492)
        self.assertEqual(buttons.frame.winfo_height(), 40)
        for index, handle in enumerate(buttons.handles):
            rect = self.rectangle(handle)
            self.assertEqual((rect.right - rect.left, rect.bottom - rect.top), (156, 40))
            self.assertEqual(rect.left - self.rectangle(buttons.handles[0]).left, index * 168)
            value = ctypes.create_unicode_buffer(100)
            user32.GetClassNameW(handle, value, len(value))
            self.assertEqual(value.value, "Button")
            user32.GetWindowTextW(handle, value, len(value))
            self.assertTrue(value.value)
        font = LOGFONT()
        self.assertTrue(gdi32.GetObjectW(buttons._font, ctypes.sizeof(font), ctypes.byref(font)))
        self.assertEqual(font.height, -14)
        self.assertEqual(font.face, "Microsoft YaHei UI")

    def test_daylight_native_paint_hover_pressed_disabled_and_corner(self):
        buttons = self.make(daylight=True, horizontal=True)
        primary, normal, _ = buttons.handles
        self.assertEqual(self.pixel(primary), _color("#245FCC"))
        self.assertEqual(self.pixel(normal), _color("#FFFFFF"))
        self.assertEqual(self.pixel(primary, 0, 0), _color("#F7F8FA"))
        rect = self.rectangle(primary)
        self.assertTrue(user32.SetCursorPos(rect.left + 10, rect.top + 20))
        self.pump()
        self.assertEqual(self.pixel(primary), _color("#194FAE"))
        normal_rect = self.rectangle(normal)
        user32.SetCursorPos(normal_rect.left + 10, normal_rect.top + 20)
        self.pump()
        self.assertEqual(self.pixel(primary), _color("#245FCC"))
        user32.SendMessageW(primary, 0xF3, 1, 0)  # BM_SETSTATE
        self.assertEqual(self.pixel(primary), _color("#194FAE"))
        user32.SendMessageW(primary, 0xF3, 0, 0)
        user32.SendMessageW(normal, 0x200, 0, 10 | (20 << 16))
        self.assertEqual(self.pixel(normal), _color("#F2F4F7"))
        buttons.set_enabled(False)
        self.assertEqual(self.pixel(primary), _color("#F2F4F7"))
        self.assertFalse(user32.IsWindowEnabled(primary))
        self.assertEqual(self.actions, [])

    def test_native_focus_space_enter_and_tab_work_without_canvas_targets(self):
        buttons = self.make(daylight=True, horizontal=True)
        first, second, _ = buttons.handles
        self.root.focus_force()
        user32.SetForegroundWindow(user32.GetAncestor(self.root.winfo_id(), 2))
        self.root.update()
        self.key(9)
        self.assertEqual(user32.GetFocus(), first)
        user32.SetFocus(first)
        self.root.update()
        self.assertEqual(user32.GetFocus(), first)
        # Compare the actual focus rectangle pixel with the unfocused button.
        focused = self.pixel(first, 5, 4)
        user32.SetFocus(second)
        self.assertNotEqual(focused, self.pixel(first, 5, 4))
        self.key(13)
        self.assertTrue(self.pump(lambda: self.actions == ["reset"]))
        user32.SetFocus(first)
        self.key(32)
        self.assertTrue(self.pump(lambda: self.actions == ["reset", "connect"]))
        self.key(9)
        self.assertEqual(user32.GetFocus(), second)
        self.key(9, shift=True)
        self.assertEqual(user32.GetFocus(), first)

    def test_disabled_blocks_pending_and_future_callbacks_without_emitting_any(self):
        buttons = self.make(daylight=True)
        user32.SendMessageW(buttons.handles[0], 0xF5, 0, 0)
        buttons.set_enabled(False)
        user32.SendMessageW(buttons.handles[1], 0xF5, 0, 0)
        self.pump()
        self.assertEqual(self.actions, [])
        buttons.set_enabled(True)
        self.pump()
        self.assertEqual(self.actions, [])
        user32.SendMessageW(buttons.handles[0], 0xF5, 0, 0)
        buttons.set_enabled(False)
        buttons.set_enabled(True)
        self.pump()
        self.assertEqual(self.actions, [])
        user32.SendMessageW(buttons.handles[2], 0xF5, 0, 0)
        self.assertTrue(self.pump(lambda: self.actions == ["workspace"]))

    def test_wndprocs_restore_and_destroy_does_not_leak_gdi(self):
        warmup = self.make(daylight=True)
        warmup.frame.destroy()
        self.root.update()
        process = kernel32.GetCurrentProcess()
        initial = user32.GetGuiResources(process, 0)
        for _ in range(16):
            buttons = self.make(daylight=True, horizontal=True)
            originals = dict(buttons._child_original)
            parent_original = buttons._original
            buttons._restore()
            for handle, original in originals.items():
                self.assertEqual(user32.GetWindowLongPtrW(handle, -4), original)
            self.assertEqual(user32.GetWindowLongPtrW(buttons.hwnd, -4), parent_original)
            self.assertIsNone(buttons._font)
            buttons.frame.destroy()
            self.root.update()
        gc.collect()
        self.assertLessEqual(user32.GetGuiResources(process, 0), initial + 2)

    def test_destroy_during_first_callback_never_runs_second_queued_callback(self):
        holder = []
        buttons = NativeButtons(self.root, [("关闭合成窗口", lambda: holder[0].frame.destroy()),
                                           ("不得触发", lambda: self.actions.append("unexpected"))], daylight=True)
        holder.append(buttons)
        self.root.update()
        for handle in buttons.handles:
            user32.SendMessageW(handle, 0xF5, 0, 0)
        self.pump()
        self.assertEqual(self.actions, [])
        self.assertEqual(buttons._original, 0)
        self.assertIsNone(buttons._font)


if __name__ == "__main__":
    unittest.main()
