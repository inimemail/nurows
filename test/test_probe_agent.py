import importlib.util
import pathlib
import threading
import time
import unittest
from unittest import mock


MODULE_PATH = pathlib.Path(__file__).parents[1] / "probe-agent" / "nurossh_probe.py"
SPEC = importlib.util.spec_from_file_location("nurossh_probe", MODULE_PATH)
PROBE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(PROBE)


class ProbeCheckWindowTests(unittest.TestCase):
    def test_ping_command_errors_are_not_network_failure_evidence(self):
        with mock.patch.object(PROBE.subprocess, "run", return_value=mock.Mock(returncode=2)):
            with self.assertRaisesRegex(RuntimeError, "ping command error"):
                PROBE.check_address({"poolCheckId": "pool", "checkType": "ping"}, "8.8.8.8", 1)
            with self.assertRaisesRegex(RuntimeError, "ping command error"):
                PROBE.check_address({"checkType": "ping"}, "8.8.8.8", 1)

    def test_only_exhausted_network_attempts_can_be_reused_as_ip_failure(self):
        target = {"id": "target", "address": "8.8.8.8", "checkType": "ping", "checkRounds": 1, "attemptsPerRound": 2}
        with mock.patch.object(PROBE, "validate_target_address", return_value={"8.8.8.8"}), \
                mock.patch.object(PROBE, "check_attempt", return_value=(False, "ping failed", "")) as attempt:
            result = PROBE.check_target(target)
            self.assertTrue(result["networkFailure"])
            self.assertEqual(result["error"], "1 rounds x 2 attempts failed: ping failed")
            self.assertLessEqual(result["sampleStartedAt"], result["sampleFinishedAt"])
            attempt.side_effect = [(False, "ping command error (exit 2)", ""), (False, "ping failed", "")]
            self.assertFalse(PROBE.check_target(target)["networkFailure"])

    def test_pool_cancellation_stops_attempts_without_reporting_failure(self):
        cancelled = threading.Event()
        cancelled.set()
        target = {"id": "pool-ip", "poolCheckId": "pool", "address": "8.8.8.8", "_cancel_event": cancelled}
        with mock.patch.object(PROBE, "check_attempt") as attempt, mock.patch.object(PROBE, "request") as report:
            result = PROBE.check_target(target)
            self.assertEqual(result, {"targetId": "pool-ip", "cancelled": True})
            PROBE.run_due_checks({"maxConcurrency": 50}, [target], {}, 100)
            attempt.assert_not_called()
            report.assert_not_called()

    def test_pool_cancellation_between_attempts_does_not_finish_failure_rounds(self):
        cancelled = threading.Event()
        target = {**self.target, "poolCheckId": "pool", "_cancel_event": cancelled}
        def fail_once(*_args):
            cancelled.set()
            return False, "ping failed", ""
        with mock.patch.object(PROBE, "validate_target_address", return_value={"8.8.8.8"}), \
                mock.patch.object(PROBE, "check_attempt", side_effect=fail_once) as attempt:
            self.assertTrue(PROBE.check_target(target)["cancelled"])
            self.assertEqual(attempt.call_count, 1)

    def test_pool_checks_are_isolated_and_removed_config_cancels_old_work(self):
        targets = [{"id": "guard", "guardId": "g"}, {"id": "ordinary"}, {"id": "pool", "poolCheckId": "p"}]
        cancellations = {}
        PROBE.update_pool_cancellations(targets, cancellations)
        event = cancellations["pool"]
        guard, ordinary, pool = PROBE.split_due_checks(targets, cancellations)
        self.assertEqual([target["id"] for target in guard], ["guard"])
        self.assertEqual([target["id"] for target in ordinary], ["ordinary"])
        self.assertEqual([target["id"] for target in pool], ["pool"])
        self.assertIs(pool[0]["_cancel_event"], event)
        PROBE.update_pool_cancellations(targets, cancellations)
        self.assertIs(cancellations["pool"], event)
        PROBE.update_pool_cancellations(targets[:2], cancellations)
        self.assertTrue(event.is_set())
        self.assertEqual(cancellations, {})

    def test_slow_pool_batch_does_not_block_monitoring_workers(self):
        release_pool = threading.Event()
        completed = {"guard": threading.Event(), "ordinary": threading.Event()}
        def check(target):
            if target.get("poolCheckId"):
                release_pool.wait(2)
            else:
                completed[target["id"]].set()
            return {"targetId": target["id"], "ok": True}
        with mock.patch.object(PROBE, "check_target", side_effect=check), mock.patch.object(PROBE, "request"):
            pool = PROBE.start_check_batch({"maxConcurrency": 50}, [{"id": "pool", "poolCheckId": "p"}], {}, 100)
            workers = [PROBE.start_check_batch({"maxConcurrency": 1}, [target], {}, 100)
                       for target in [{"id": "guard", "guardId": "g"}, {"id": "ordinary"}]]
            try:
                self.assertTrue(all(event.wait(1) for event in completed.values()))
                self.assertTrue(pool.is_alive())
            finally:
                release_pool.set()
                pool.join(2)
                for worker in workers:
                    worker.join(2)

    def test_old_guard_ids_do_not_accumulate_or_reset_live_schedules(self):
        schedules = {f"old-{index}": index for index in range(10000)}
        schedules.update({"running": float("inf"), "regular": 12345})
        markers = {"old": "old-cycle", "running": "current", "regular": "requested"}
        targets = [{"id": "running"}, {"id": "regular"}]
        PROBE.prune_check_cache(targets, schedules, markers)
        self.assertEqual(schedules, {"running": float("inf"), "regular": 12345})
        self.assertEqual(markers, {"running": "current", "regular": "requested"})
        schedules["late-old-worker"] = 99999
        PROBE.prune_check_cache(targets, schedules, markers)
        self.assertEqual(len(schedules), 2)
        PROBE.prune_check_cache([], schedules, markers)
        self.assertEqual(schedules, {})
        self.assertEqual(markers, {})

    def setUp(self):
        self.target = {
            "id": "target-1",
            "address": "example.com",
            "checkType": "ping",
            "timeout": 5,
            "allowPrivate": False,
        }

    def test_stops_after_the_first_success_across_three_by_three_checks(self):
        results = iter([(False, "failed")] * 4 + [(True, "")])
        with mock.patch.object(PROBE, "validate_target_address", return_value={"203.0.113.10"}), \
                mock.patch.object(PROBE, "check_attempt", side_effect=lambda *_args: next(results)), \
                mock.patch.object(PROBE.time, "sleep", return_value=None):
            result = PROBE.check_target(self.target)

        self.assertTrue(result["ok"])
        self.assertEqual(result["attempts"], 5)
        self.assertEqual(result["successfulRound"], 2)
        self.assertEqual(result["successfulAttempt"], 2)

    def test_reports_failure_only_after_all_nine_attempts_fail(self):
        with mock.patch.object(PROBE, "validate_target_address", return_value={"203.0.113.10"}), \
                mock.patch.object(PROBE, "check_attempt", return_value=(False, "failed")), \
                mock.patch.object(PROBE.time, "sleep", return_value=None):
            result = PROBE.check_target(self.target)

        self.assertFalse(result["ok"])
        self.assertEqual(result["roundsCompleted"], 3)
        self.assertEqual(result["attempts"], 9)
        self.assertEqual(result["successfulRound"], 0)

    def test_uses_target_specific_round_and_attempt_counts(self):
        target = {**self.target, "checkRounds": 2, "attemptsPerRound": 2}
        with mock.patch.object(PROBE, "validate_target_address", return_value={"203.0.113.10"}), \
                mock.patch.object(PROBE, "check_attempt", return_value=(False, "failed")), \
                mock.patch.object(PROBE.time, "sleep", return_value=None):
            result = PROBE.check_target(target)

        self.assertFalse(result["ok"])
        self.assertEqual(result["rounds"], 2)
        self.assertEqual(result["attemptsPerRound"], 2)
        self.assertEqual(result["attempts"], 4)

    def test_retries_temporary_dns_resolution_failures(self):
        resolutions = [OSError("dns failed"), {"203.0.113.10"}]
        with mock.patch.object(PROBE, "validate_target_address", side_effect=resolutions) as resolver, \
                mock.patch.object(PROBE, "check_attempt", return_value=(True, "")), \
                mock.patch.object(PROBE.time, "sleep", return_value=None):
            result = PROBE.check_target(self.target)

        self.assertTrue(result["ok"])
        self.assertEqual(result["attempts"], 1)
        self.assertEqual(resolver.call_count, 2)

    def test_resolves_again_for_every_round_and_reports_the_successful_address(self):
        resolutions = [{"203.0.113.10"}, {"198.51.100.40"}]
        attempts = iter([(False, "failed", ""), (True, "", "198.51.100.40")])
        target = {**self.target, "checkRounds": 2, "attemptsPerRound": 1, "checkNowAt": "marker-1"}
        with mock.patch.object(PROBE, "validate_target_address", side_effect=resolutions) as resolver, \
                mock.patch.object(PROBE, "check_attempt", side_effect=lambda *_args: next(attempts)), \
                mock.patch.object(PROBE.time, "sleep", return_value=None):
            result = PROBE.check_target(target)

        self.assertTrue(result["ok"])
        self.assertEqual(resolver.call_count, 2)
        self.assertEqual(result["successfulAddress"], "198.51.100.40")
        self.assertEqual(result["resolvedAddresses"], ["198.51.100.40", "203.0.113.10"])
        self.assertEqual(result["checkMarker"], "marker-1")

    def test_parallel_batch_combines_results_that_finish_together(self):
        reports = []
        ready = threading.Barrier(2)
        due = [
            {"id": "first", "interval": 30},
            {"id": "second", "interval": 30},
        ]

        def check(target):
            ready.wait(1)
            return {"targetId": target["id"], "ok": True}

        def report(_config, _method, _path, payload=None):
            reports.append([result["targetId"] for result in payload["results"]])
            return {"ok": True}

        schedules = {}
        with mock.patch.object(PROBE, "check_target", side_effect=check), \
                mock.patch.object(PROBE, "request", side_effect=report):
            PROBE.run_due_checks({"maxConcurrency": 2}, due, schedules, 100)

        self.assertEqual(len(reports), 1)
        self.assertEqual(set(reports[0]), {"first", "second"})
        self.assertEqual(schedules, {"first": 130, "second": 130})

    def test_parallel_batch_reports_fast_ip_without_waiting_for_slow_ip(self):
        release_slow = threading.Event()
        fast_reported = threading.Event()
        reports = []
        due = [
            {"id": "slow", "interval": 30},
            {"id": "fast", "interval": 30},
        ]

        def check(target):
            if target["id"] == "slow":
                release_slow.wait(2)
            return {"targetId": target["id"], "ok": True}

        def report(_config, _method, _path, payload=None):
            target_ids = [result["targetId"] for result in payload["results"]]
            reports.append(target_ids)
            if "fast" in target_ids:
                fast_reported.set()
            return {"ok": True}

        schedules = {}
        with mock.patch.object(PROBE, "check_target", side_effect=check), \
                mock.patch.object(PROBE, "request", side_effect=report):
            worker = threading.Thread(target=PROBE.run_due_checks, args=({"maxConcurrency": 2}, due, schedules, 100))
            worker.start()
            self.assertTrue(fast_reported.wait(1))
            self.assertTrue(worker.is_alive())
            self.assertEqual(reports, [["fast"]])
            release_slow.set()
            worker.join(2)

        self.assertFalse(worker.is_alive())
        self.assertEqual(reports, [["fast"], ["slow"]])
        self.assertEqual(schedules, {"fast": 130, "slow": 130})

    def test_failed_report_releases_all_schedules_for_retry(self):
        due = [
            {"id": "first", "interval": 30},
            {"id": "second", "interval": 30},
        ]
        schedules = {}
        with mock.patch.object(
            PROBE, "check_target", side_effect=lambda target: {"targetId": target["id"], "ok": True}
        ), mock.patch.object(PROBE, "request", side_effect=TimeoutError("report timeout")):
            worker = PROBE.start_check_batch({"maxConcurrency": 2}, due, schedules, 100)
            worker.join(2)

        self.assertFalse(worker.is_alive())
        self.assertEqual(schedules, {"first": 0, "second": 0})

    def test_unchanged_config_keeps_the_cached_targets(self):
        targets = [{"id": "target-1"}]
        cached, version = PROBE.update_config_cache(
            {"version": "config-1", "unchanged": True}, targets, "old-config"
        )

        self.assertIs(cached, targets)
        self.assertEqual(version, "config-1")

        replaced, version = PROBE.update_config_cache(
            {"version": "config-2", "targets": [{"id": "target-2"}]}, cached, version
        )
        self.assertEqual(replaced, [{"id": "target-2"}])
        self.assertEqual(version, "config-2")

    def test_guard_checks_are_prioritized_with_a_small_worker_pool(self):
        started = []
        release_first = threading.Event()
        due = [
            {"id": "ordinary", "interval": 30},
            {"id": "guard", "guardId": "guard-1", "interval": 5},
        ]

        def check(target):
            started.append(target["id"])
            if target["id"] == "guard":
                return {"targetId": target["id"], "ok": True}
            release_first.wait(2)
            return {"targetId": target["id"], "ok": True}

        with mock.patch.object(PROBE, "check_target", side_effect=check), \
                mock.patch.object(PROBE, "request", return_value={"ok": True}):
            worker = threading.Thread(target=PROBE.run_due_checks, args=({"maxConcurrency": 1}, due, {}, 100))
            worker.start()
            for _ in range(20):
                if started:
                    break
                time.sleep(0.01)
            self.assertEqual(started[0], "guard")
            release_first.set()
            worker.join(2)

        self.assertFalse(worker.is_alive())

    def test_background_batch_does_not_block_the_polling_thread(self):
        release = threading.Event()
        reported = threading.Event()
        due = [{"id": "guard", "guardId": "guard-1", "interval": 5}]
        schedules = {}

        def check(_target):
            release.wait(2)
            return {"targetId": "guard", "ok": True}

        def report(*_args, **_kwargs):
            reported.set()
            return {"ok": True}

        with mock.patch.object(PROBE, "check_target", side_effect=check), \
                mock.patch.object(PROBE, "request", side_effect=report):
            worker = PROBE.start_check_batch({"maxConcurrency": 1}, due, schedules, 100)
            self.assertTrue(worker.is_alive())
            self.assertEqual(schedules["guard"], float("inf"))
            release.set()
            worker.join(2)

        self.assertFalse(worker.is_alive())
        self.assertTrue(reported.is_set())
        self.assertEqual(schedules["guard"], 105)

    def test_guard_batch_finishes_while_an_ordinary_batch_is_still_blocked(self):
        release_ordinary = threading.Event()
        guard_reported = threading.Event()
        schedules = {}

        def check(target):
            if not target.get("guardId"):
                release_ordinary.wait(2)
            return {"targetId": target["id"], "ok": True}

        def report(_config, _method, _path, payload=None):
            if payload["results"][0]["targetId"] == "guard":
                guard_reported.set()
            return {"ok": True}

        with mock.patch.object(PROBE, "check_target", side_effect=check), \
                mock.patch.object(PROBE, "request", side_effect=report):
            ordinary_worker = PROBE.start_check_batch(
                {"maxConcurrency": 1}, [{"id": "ordinary", "interval": 30}], schedules, 100
            )
            guard_worker = PROBE.start_check_batch(
                {"maxConcurrency": 1}, [{"id": "guard", "guardId": "guard-1", "interval": 5}], schedules, 100
            )
            self.assertTrue(guard_reported.wait(1))
            guard_worker.join(1)
            self.assertFalse(guard_worker.is_alive())
            self.assertTrue(ordinary_worker.is_alive())
            release_ordinary.set()
            ordinary_worker.join(2)

        self.assertFalse(ordinary_worker.is_alive())


if __name__ == "__main__":
    unittest.main()
