"""Exercise Tk using logical Windows work areas, without changing display settings."""
import tkinter as tk
import unittest
from unittest.mock import Mock, patch

import desktop_theme
import sit_window


class CompactScaleTests(unittest.TestCase):
    def test_small_work_areas(self):
        for scale, pixels in ((125, 1280), (150, 1280), (200, 1280), (200, 960)):
            with self.subTest(scale=scale, pixels=pixels):
                root = tk.Tk()
                try:
                    width, height = pixels * 100 // scale, 680 * 100 // scale
                    with patch.object(desktop_theme, "_work_area", return_value=(0, 0, width, height)):
                        view = sit_window.CompactWindow(root, tk.StringVar(root, "test"), Mock())
                    view.idle.pack(fill="both", expand=True)
                    root.update()
                    self.assertLessEqual(root.winfo_rooty() + root.winfo_height(), height)
                    self.assertLessEqual(root.winfo_rootx() + root.winfo_width(), width)
                    if scale == 125:
                        self.assertEqual((root.winfo_width(), root.winfo_height()), (540, 420))
                        continue
                    canvas = view.frame.master.master
                    self.assertIsInstance(canvas, tk.Canvas)
                    self.assertLess(canvas.yview()[1], 1)
                    if pixels == 960:
                        self.assertLess(canvas.xview()[1], 1)
                        canvas.xview_moveto(1)
                    else:
                        self.assertEqual(canvas.xview(), (0, 1))
                    root.event_generate("<MouseWheel>", delta=-120)
                    root.update()
                    self.assertGreater(canvas.yview()[0], 0)
                    canvas.yview_moveto(1)
                    root.update()
                    footer = view.version.frame
                    self.assertLessEqual(footer.winfo_rootx() + footer.winfo_width(),
                                         canvas.winfo_rootx() + canvas.winfo_width())
                    self.assertLessEqual(footer.winfo_rooty() + footer.winfo_height(),
                                         canvas.winfo_rooty() + canvas.winfo_height())
                    self.assertGreaterEqual(footer.winfo_rooty(), canvas.winfo_rooty())
                finally:
                    root.destroy()
