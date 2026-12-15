"""Offline single-use dispatch, no real registration, child or HTTP."""
import io
import os
import subprocess
import sys
from pathlib import Path
from threading import Event, Thread
import tempfile
import unittest
from unittest.mock import Mock, patch

import review_startup
from review_adapter import launch_review_link
from review_child import read_approval
from sit_window import BackgroundReview
from test_review_process import URL


class BackgroundTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        local = patch.dict(os.environ, LOCALAPPDATA=folder.name)
        local.start()
        self.addCleanup(local.stop)
        self.profiles = Path(folder.name)/'OpsPlatformAgent/p4-review'
        self.profiles.mkdir(parents=True)

    def dispatch(self, folder, offers):
        from sit_connection import Connection
        connection = Connection.__new__(Connection)
        connection._directory = Path(folder)
        connection._lock_file = object()
        connection._identity = object()
        connection._client = Mock()
        connection._client.take_review.side_effect = offers
        connection.current_binding = Mock(return_value="a"*64)
        startup = Mock()
        startup.current.return_value = "a"*64
        return BackgroundReview(startup, Event()), connection

    @staticmethod
    def offer(index):
        return URL + str(index), "A"*43, "execution-" + str(index)

    def test_ten_approved_reviews_continue_serially(self):
        offers = [self.offer(i) for i in range(10)]
        with tempfile.TemporaryDirectory() as folder, patch("review_adapter.launch_review_link", return_value=0) as launch:
            review, connection = self.dispatch(folder, offers + [None])
            for index in range(10):
                message = review.update(connection, "tick")
                self.assertIn("接续" if index else "启动", message)
                self.assertTrue(review.finished.wait(2))
                review.thread.join(2)
                self.assertFalse(review.running())
                review.finished.clear()
            self.assertIn("等待下一项", review.update(connection, "tick"))
            self.assertEqual([call.args[0] for call in launch.call_args_list], [row[0] for row in offers])

    def test_failed_child_next_execution_and_restart_do_not_replay(self):
        first, second = self.offer(1), self.offer(2)
        with tempfile.TemporaryDirectory() as folder, patch("review_adapter.launch_review_link",
                side_effect=[ValueError("LOCAL_REVIEW_CHILD_REJECTED"), 0]) as launch:
            review, connection = self.dispatch(folder, [first, first, second])
            review.update(connection, "tick")
            review.thread.join(2)
            self.assertIn("待确认", review.result)
            self.assertIn("不会重跑", review.update(connection, "tick"))
            self.assertIn("接续", review.update(connection, "tick"))
            review.thread.join(2)
            restarted, same = self.dispatch(folder, [first])
            self.assertIn("不会重跑", restarted.update(same, "tick"))
            self.assertEqual([call.args[0] for call in launch.call_args_list], [first[0],second[0]])
            for entry in (Path(folder)/"review-starts").iterdir():
                self.assertRegex(entry.name, "^[a-f0-9]{64}$")
                self.assertEqual(entry.read_bytes(), b"1")

    def test_abnormal_stop_waits_for_reconciliation(self):
        with tempfile.TemporaryDirectory() as folder, patch("review_adapter.launch_review_link",
                side_effect=ValueError("LOCAL_REVIEW_STOP_UNKNOWN")) as launch:
            review, connection = self.dispatch(folder, [self.offer(1), self.offer(2)])
            review.update(connection, "tick")
            review.thread.join(2)
            self.assertIn("暂停接续", review.update(connection, "tick"))
            self.assertIn("暂停接续", review.update(connection, "enable"))
            launch.assert_called_once()
            connection._client.take_review.assert_called_once()

    def test_same_execution_new_authorized_challenge_recovers_only_once(self):
        old = self.offer(1)
        recovered = old[0], "B"*42+"A", old[2]
        with tempfile.TemporaryDirectory() as folder, patch("review_adapter.launch_review_link",return_value=0) as launch:
            for offer, allowed in ((old,True),(old,False),(recovered,True),(recovered,False)):
                review, connection = self.dispatch(folder,[offer])
                review.update(connection,"tick")
                self.assertEqual(review.thread is not None,allowed)
                if allowed:
                    review.thread.join(2)
            self.assertEqual([call.kwargs['approved_verifier'] for call in launch.call_args_list],
                             [old[1],recovered[1]])

    def test_both_quarantines_block_poll_after_restart(self):
        from review_link import BRANDS
        for brand in BRANDS:
            marker = self.profiles/brand/'.review-stop-unknown'
            marker.parent.mkdir(exist_ok=True)
            marker.touch()
            review, connection = self.dispatch(self.profiles,[self.offer(1)])
            self.assertIn("暂停领取",review.update(connection,"tick"))
            connection._client.take_review.assert_not_called()
            marker.unlink()

    def test_manual_process_or_live_profile_prevents_pickup_then_releases(self):
        from review_link import BRANDS
        for path in [self.profiles/'launches/review.lock'] + [
                self.profiles/brand/'.review-employee.lock' for brand in BRANDS]:
            path.parent.mkdir(exist_ok=True)
            with subprocess.Popen([sys.executable, '-I','-B','-c',
                    'import sys,msvcrt; f=open(sys.argv[1],"a+b"); f.seek(0); '
                    'msvcrt.locking(f.fileno(),msvcrt.LK_NBLCK,1); print("ready",flush=True); sys.stdin.readline()',
                    str(path)],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True,
                    creationflags=subprocess.CREATE_NO_WINDOW) as holder:
                try:
                    self.assertEqual(holder.stdout.readline().strip(),'ready')
                    review, connection = self.dispatch(path.parent,[self.offer(1)])
                    self.assertIn("等待空闲",review.update(connection,"tick"))
                    connection._client.take_review.assert_not_called()
                finally:
                    holder.stdin.close()
                    holder.wait(5)
            with patch("review_adapter.launch_review_link",return_value=0) as launch:
                review.update(connection,"tick")
                review.thread.join(2)
                launch.assert_called_once()

    def test_close_before_poll_and_after_response_allows_new_challenge(self):
        with tempfile.TemporaryDirectory() as folder, patch("review_adapter.launch_review_link",return_value=0) as launch:
            review, connection = self.dispatch(folder,[self.offer(1)])
            review.closing.set()
            review.update(connection,'tick')
            connection._client.take_review.assert_not_called()
            review, connection = self.dispatch(folder,[])
            def receive(identity):
                review.closing.set()
                return self.offer(1)
            connection._client.take_review.side_effect=receive
            review.update(connection,'tick')
            launch.assert_not_called()
            old=self.offer(1)
            restarted, same=self.dispatch(folder,[(old[0],"B"*42+"A",old[2])])
            restarted.update(same,'tick')
            restarted.thread.join(2)
            launch.assert_called_once()

    def test_network_reconnect_checks_binding_before_pickup(self):
        with tempfile.TemporaryDirectory() as folder, patch("review_adapter.launch_review_link", return_value=0) as launch:
            review, connection = self.dispatch(folder, [TimeoutError("secret"), self.offer(1)])
            self.assertIn("领取结果待确认", review.update(connection, "tick"))
            connection.current_binding.return_value = None
            self.assertIn("暂停", review.update(connection, "tick"))
            launch.assert_not_called()
            connection.current_binding.return_value = "a"*64
            review.update(connection, "tick")
            review.thread.join(2)
            launch.assert_called_once()

    def test_simultaneous_ticks_do_not_start_two_children(self):
        with tempfile.TemporaryDirectory() as folder, patch("review_adapter.launch_review_link", return_value=0) as launch:
            review, connection = self.dispatch(folder, [])
            entered, release = Event(), Event()
            def receive(identity):
                entered.set()
                release.wait(2)
                return self.offer(1)
            connection._client.take_review.side_effect = receive
            first = Thread(target=review.update, args=(connection, "tick"))
            first.start()
            self.assertTrue(entered.wait(1))
            try:
                self.assertIn("核对", review.update(connection, "tick"))
            finally:
                release.set()
                first.join(2)
            review.thread.join(2)
            launch.assert_called_once()
            connection._client.take_review.assert_called_once()

    def test_manual_and_auto_parents_share_nonblocking_lock(self):
        from review_adapter import _dispatch_owner
        with tempfile.TemporaryDirectory() as folder:
            with _dispatch_owner(Path(folder)):
                with self.assertRaisesRegex(RuntimeError, "LOCAL_REVIEW_IN_PROGRESS"):
                    with _dispatch_owner(Path(folder)):
                        self.fail("second launch")
            with _dispatch_owner(Path(folder)):
                pass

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

        def run(url, *, approved_verifier, stop, reservation):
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
            self.assertTrue(launch.call_args.kwargs["reservation"].closed)
            launch.assert_called_once_with(URL, approved_verifier="A"*43, stop=review.stop,
                                           reservation=launch.call_args.kwargs["reservation"])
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
