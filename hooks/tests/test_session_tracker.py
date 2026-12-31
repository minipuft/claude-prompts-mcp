"""
Session iteration tracking, persistence and chain reminder parameter guidance.
"""

import sys
from pathlib import Path

import pytest

HOOKS_LIB = Path(__file__).parent.parent / "lib"
sys.path.insert(0, str(HOOKS_LIB))


class TestSessionTracker:
    def test_creates_session_directory(self, patch_workspace):
        from session_tracker import SessionTracker

        tracker = SessionTracker("test-session-001")
        assert tracker.sessions_dir.exists()
        assert tracker.state_file.name == "test-session-001.json"

    def test_initial_state(self, patch_workspace):
        from session_tracker import SessionTracker

        tracker = SessionTracker("test-session-003")
        assert tracker.state["session_id"] == "test-session-003"
        assert tracker.state["original_goal"] == ""
        assert tracker.state["iterations"] == []

    def test_set_goal(self, patch_workspace):
        from session_tracker import SessionTracker

        tracker = SessionTracker("test-goal")
        tracker.set_goal(
            goal="Fix authentication bug",
            verification_command="npm test",
            working_directory="/home/user/project",
        )
        assert tracker.state["original_goal"] == "Fix authentication bug"
        assert tracker.state["verification_command"] == "npm test"
        assert tracker.state["working_directory"] == "/home/user/project"

    def test_record_iteration(self, patch_workspace):
        from session_tracker import SessionTracker

        tracker = SessionTracker("test-iter")
        tracker.record_iteration(
            approach="Tried fixing the import",
            result="FAIL - module not found",
            lesson="Need to update package.json first",
        )
        assert len(tracker.state["iterations"]) == 1
        it = tracker.state["iterations"][0]
        assert it["number"] == 1
        assert it["approach"] == "Tried fixing the import"
        assert it["result"] == "FAIL - module not found"

    def test_record_multiple_iterations(self, patch_workspace):
        from session_tracker import SessionTracker

        tracker = SessionTracker("test-multi-iter")
        tracker.record_iteration("First try", "FAIL", "Wrong approach")
        tracker.record_iteration("Second try", "FAIL", "Getting closer")
        tracker.record_iteration("Third try", "PASS", "Fixed it")
        assert len(tracker.state["iterations"]) == 3
        assert tracker.state["iterations"][2]["number"] == 3

    def test_generate_story_no_iterations(self, patch_workspace):
        from session_tracker import SessionTracker

        tracker = SessionTracker("test-story-empty")
        story = tracker.generate_story()
        assert "No iterations" in story

    def test_generate_story_with_iterations(self, patch_workspace):
        from session_tracker import SessionTracker

        tracker = SessionTracker("test-story")
        tracker.set_goal("Fix the bug", "npm test")
        tracker.record_iteration("First try", "FAIL", "Wrong approach")
        tracker.record_iteration("Second try", "PASS", "Correct fix")
        story = tracker.generate_story()
        assert "Fix the bug" in story
        assert "First try" in story
        assert "Second try" in story
        assert "Iteration 1" in story
        assert "Iteration 2" in story

    def test_get_iteration_count(self, patch_workspace):
        from session_tracker import SessionTracker

        tracker = SessionTracker("test-count")
        assert tracker.get_iteration_count() == 0
        tracker.record_iteration("Try 1", "FAIL", "Lesson 1")
        assert tracker.get_iteration_count() == 1
        tracker.record_iteration("Try 2", "PASS", "Lesson 2")
        assert tracker.get_iteration_count() == 2

    def test_clear_session(self, patch_workspace):
        from session_tracker import SessionTracker

        tracker = SessionTracker("test-clear")
        tracker.set_goal("Test goal", "npm test")
        tracker.record_iteration("Try", "FAIL", "Lesson")
        tracker.clear()

        # State should be cleared from SQLite
        from hook_state_store import TABLE_RALPH_SESSION_STATE, load_state

        state = load_state(TABLE_RALPH_SESSION_STATE, "test-clear")
        assert state is None

    def test_state_persistence_across_instances(self, patch_workspace):
        from session_tracker import SessionTracker

        # First instance creates state
        tracker1 = SessionTracker("test-persist")
        tracker1.set_goal("Fix auth", "npm test")
        tracker1.record_iteration("First try", "FAIL", "Wrong approach")

        # Second instance loads same state
        tracker2 = SessionTracker("test-persist")
        assert tracker2.state["original_goal"] == "Fix auth"
        assert len(tracker2.state["iterations"]) == 1


class TestGetSessionTracker:
    def test_factory_function(self, patch_workspace):
        from session_tracker import get_session_tracker

        tracker = get_session_tracker("factory-test")
        assert isinstance(tracker, object)
        assert tracker.session_id == "factory-test"


class TestClearRalphSession:
    def test_clears_session(self, patch_workspace):
        from session_tracker import SessionTracker, clear_ralph_session

        tracker = SessionTracker("clear-test")
        tracker.set_goal("Test", "echo test")
        clear_ralph_session("clear-test")

        from hook_state_store import TABLE_RALPH_SESSION_STATE, load_state

        assert load_state(TABLE_RALPH_SESSION_STATE, "clear-test") is None


class TestVerdictParameterGuidance:
    @pytest.mark.parametrize("mode", ["full", "inline"])
    def test_reminder_requests_an_object_verdict(self, mode):
        from session_state import format_chain_reminder

        message = format_chain_reminder(
            {
                "chain_id": "chain-demo#1",
                "current_step": 1,
                "total_steps": 2,
                "pending_gate": "code-quality",
            },
            mode,
        )
        assert 'gate_verdict={"overall":"PASS|FAIL","rationale":"<reason>"}' in message
        assert "Use FAIL" in message
        assert "returned server template for per_gate, reminders and semantic evaluation" in message
        assert "GATE_REVIEW" not in message

    @pytest.mark.parametrize("mode", ["full", "inline"])
    def test_reminder_counts_against_the_checks_own_limit(self, mode):
        from session_state import format_chain_reminder

        state = {"chain_id": "c#1", "current_step": 1, "total_steps": 2, "pending_shell_verify": "npm test"}
        message = format_chain_reminder({**state, "shell_verify_attempts": 0, "shell_verify_max_attempts": 1}, mode)
        assert "0/1" in message
        assert "/5" not in message

    @pytest.mark.parametrize("mode", ["full", "inline"])
    def test_pause_replaces_the_verdict_request_and_resume_restores_it(self, mode):
        from session_state import format_chain_reminder, format_pause_directive

        identity = {"run_id": "r", "chain_id": "chain-demo#1", "organization_id": None, "workspace_id": None}
        resumed = {"chain_id": "chain-demo#1", "current_step": 1, "total_steps": 2, "pending_gate": "code-quality"}
        paused = {**resumed, "run_identity": {**identity, "continuity_scope_id": "w"}, "pause_custody": "owned"}
        paused["conversation_pause"] = {"kind": "conversation", "node_id": "n1", "paused_at": 1}
        message = format_chain_reminder(paused, mode)
        assert message == format_pause_directive(paused)
        assert 'gate_action:"resume"' in message and "gate_verdict" not in message
        assert format_pause_directive(resumed) is None
        assert "gate_verdict=" in format_chain_reminder(resumed, mode)
