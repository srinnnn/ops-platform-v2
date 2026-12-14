"""Offline single-use dispatch, no real registration, child or HTTP."""
import io
from pathlib import Path
from threading import Event
import tempfile
import unittest
from unittest.mock import Mock, patch

import review_startup
from review_adapter import launch_review_link
from review_child import read_approval
from sit_window import BackgroundReview
from test_review_process import URL


class BackgroundTests(unittest.TestCase):
    def test_registry_owns_only_its_bound_entry(self):
        app = review_startup.Startup(Path("C:/synthetic/agent.exe"))
        with patch.object(review_startup, "winreg") as registry:
            registry.REG_SZ = 1
            registry.QueryValueEx.side_effect = [FileNotFoundError(), (app.prefix + "a"*64, 1)]
            app.enable("a"*64)
            self.assertEqual(registry.SetValueEx.call_args.args[-1], '"C:\\synthetic\\agent.exe" --background ' + "a"*64)
            registry.QueryValueEx.side_effect = [("foreign", 1), ("foreign", 1)]
            with self.assertRaises(ValueError):
                app.disable()
            with self.assertRaises(ValueError):
                app.enable("b"*64)
            registry.DeleteValue.assert_not_called()
            registry.SetValueEx.assert_called_once()
            registry.QueryValueEx.side_effect = [(app.prefix + "a"*64, 1)]*2 + [FileNotFoundError()]
            app.disable()
            registry.DeleteValue.assert_called_once()

    def test_only_enabled_online_same_binding_runs_serially_and_can_stop(self):
        startup, device, exiting = Mock(), Mock(), Event()
        review = BackgroundReview(startup, exiting)
        startup.current.return_value = None
        device.current_binding.return_value = "a"*64
        review.update(device, "tick")
        startup.current.return_value = "b"*64
        review.update(device, "tick")
        device.take_review.assert_not_called()
        startup.current.return_value = "a"*64
        device.take_review.return_value = (URL, "A"*43)
        entered = Event()

        def run(url, *, approved_verifier, stop):
            entered.set()
            stop.wait(3)

        with patch("review_adapter.launch_review_link", side_effect=run) as launch:
            review.update(device, "enable")
            self.assertTrue(entered.wait(1))
            window = Mock()
            self.assertTrue(review.minimize_if_running(window))
            window.iconify.assert_called_once()
            self.assertFalse(review.stop.is_set())
            review.update(device, "tick")
            device.take_review.assert_called_once_with("a"*64)
            review.disable()
            review.close()
            self.assertFalse(review.running())
            self.assertFalse(review.minimize_if_running(window))
            launch.assert_called_once_with(URL, approved_verifier="A"*43, stop=review.stop)
            startup.disable.assert_called_once()

    def test_installed_startup_requires_online_device_and_never_accepts_an_external_proof(self):
        startup, device = Mock(), Mock()
        review = BackgroundReview(startup, Event())
        device.current_binding.return_value = None
        self.assertIn("请先连接", review.update(device, "enable"))
        startup.enable.assert_not_called()
        device.take_review.assert_not_called()
        with self.assertRaises(ValueError):
            launch_review_link(URL + "&approved_verifier=" + "A"*43)

    def test_exit_or_binding_change_in_flight_cannot_launch(self):
        for exit_now in (False, True):
            startup, device, exiting = Mock(), Mock(), Event()
            review = BackgroundReview(startup, exiting)
            startup.current.return_value = device.current_binding.return_value = "a"*64
            def receive(binding):
                if exit_now:
                    exiting.set()
                else:
                    startup.current.return_value = "b"*64
                return URL, "A"*43
            device.take_review.side_effect = receive
            review.update(device, "tick")
            self.assertIsNone(review.thread)

    def test_approval_only_uses_pipe_not_command_environment_or_journal(self):
        with tempfile.TemporaryDirectory() as directory:
            data = Path(directory)
            child = Mock(pid=1, returncode=0)
            child.poll.return_value = 0
            child.stdout = io.StringIO('{"event":"CHILD_READY"}\n{"event":"CHILD_FINISHED"}\n')
            factory = Mock(return_value=child)
            proof = "A"*43
            with patch("review_adapter.verify_payload"), patch("private_data.ensure_private_data_dir", return_value=data):
                launch_review_link(URL, installation=data, expected_manifest="a"*64, approved_verifier=proof,
                                   environ={"LOCALAPPDATA": directory}, process_factory=factory)
            child.stdin.write.assert_called_once_with(proof + "\n")
            self.assertIn("--read-approval", factory.call_args.args[0])
            self.assertNotIn(proof, str(factory.call_args))
            self.assertNotIn(proof, next((data/"launches").glob("*.jsonl")).read_text())
            self.assertEqual(read_approval(io.StringIO(proof + "\nSTOP\n")), proof)
            for bad in ("", proof, proof + "x\n", proof + " \n", "STOP\n", "B"*43 + "\n"):
                with self.assertRaises(ValueError):
                    read_approval(io.StringIO(bad))
