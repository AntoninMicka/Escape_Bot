from __future__ import annotations

import math
import unicodedata
import urllib.parse
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any, Callable

from .protocol import Message, reply
from .scenario import Scenario
from .line_game import new_game, public_game, reset_game, swap
from .sokoban import (
    execute as execute_sokoban,
    new_game as new_sokoban,
    parse_commands as parse_sokoban_commands,
    public_game as public_sokoban,
    reset_level as reset_sokoban,
    undo as undo_sokoban,
)
from .mine_karel import execute as execute_karel, new_game as new_karel, public_game as public_karel, reset as reset_karel
from .triad_game import new_game as new_triad, place as place_triad, public_game as public_triad, reset as reset_triad
from .puzzle_components import component_for, declared_components
from .phase_id import PhaseId as GamePhase

def _normalize_puzzle_answer(value: Any) -> str:
    decomposed = unicodedata.normalize("NFKD", str(value).strip().upper())
    return "".join(character for character in decomposed if character.isascii() and character.isalnum())




@dataclass(slots=True)
class GameState:
    phase: str = GamePhase.BOOT.value
    unlocked_discoveries: set[str] = field(default_factory=set)
    inventory: list[str] = field(default_factory=list)
    flags: dict[str, Any] = field(default_factory=dict)
    chat_history: list[dict[str, str]] = field(default_factory=list)
    score: int = 1000
    hints_used: dict[str, int] = field(default_factory=dict)
    checkpoint_states: dict[str, dict[str, Any]] = field(default_factory=dict)
    unlocked_cipher_tools: set[str] = field(default_factory=set)
    paid_cipher_tools: set[str] = field(default_factory=set)
    puzzle_attempts: dict[str, int] = field(default_factory=dict)
    interactive_games: dict[str, dict[str, Any]] = field(default_factory=dict)
    sokoban_games: dict[str, dict[str, Any]] = field(default_factory=dict)
    karel_games: dict[str, dict[str, Any]] = field(default_factory=dict)
    last_activity_at: str = ""
    triad_games: dict[str, dict[str, Any]] = field(default_factory=dict)
    archive_games: dict[str, dict[str, Any]] = field(default_factory=dict)
    event_history: list[dict[str, Any]] = field(default_factory=list)
    game_exclusions: dict[str, list[str]] = field(default_factory=dict)
    game_results: dict[str, dict[str, dict[str, Any]]] = field(default_factory=dict)

    def snapshot(self) -> dict[str, Any]:
        return {
            "phase": str(self.phase),
            "unlocked_discoveries": sorted(self.unlocked_discoveries),
            "inventory": list(self.inventory),
            "flags": self.flags,
            "chat_history": self.chat_history,
            "score": self.score,
            "hints_used": self.hints_used,
            "checkpoint_states": self.checkpoint_states,
            "unlocked_cipher_tools": sorted(self.unlocked_cipher_tools),
            "paid_cipher_tools": sorted(self.paid_cipher_tools),
            "puzzle_attempts": self.puzzle_attempts,
            "interactive_games": self.interactive_games,
            "sokoban_games": self.sokoban_games,
            "karel_games": self.karel_games,
            "last_activity_at": self.last_activity_at,
            "triad_games": self.triad_games,
            "archive_games": self.archive_games,
            "event_history": self.event_history,
            "game_exclusions": self.game_exclusions,
            "game_results": self.game_results,
        }

    @classmethod
    def restore(cls, data: dict[str, Any], *, migrate_legacy: bool = True) -> "GameState":
        state = cls()
        state.phase = str(data.get("phase", GamePhase.BOOT.value))
        state.unlocked_discoveries = set(data.get("unlocked_discoveries", []))
        state.inventory = list(data.get("inventory", []))
        state.flags = dict(data.get("flags", {}))
        state.chat_history = list(data.get("chat_history", []))
        state.score = int(data.get("score", 1000))
        state.hints_used = dict(data.get("hints_used", {}))
        state.checkpoint_states = dict(data.get("checkpoint_states", {}))
        state.unlocked_cipher_tools = set(data.get("unlocked_cipher_tools", []))
        state.paid_cipher_tools = set(data.get("paid_cipher_tools", []))
        state.puzzle_attempts = dict(data.get("puzzle_attempts", {}))
        state.interactive_games = dict(data.get("interactive_games", {}))
        state.sokoban_games = dict(data.get("sokoban_games", {}))
        state.karel_games = dict(data.get("karel_games", {}))
        state.last_activity_at = str(data.get("last_activity_at", ""))
        state.triad_games = dict(data.get("triad_games", {}))
        state.archive_games = dict(data.get("archive_games", {}))
        state.event_history = list(data.get("event_history", []))
        state.game_exclusions = {str(key): list(value) for key, value in data.get("game_exclusions", {}).items()}
        state.game_results = dict(data.get("game_results", {}))
        return state


class EscapeBotStateMachine:
    def __init__(self, scenario: Scenario, clock: Callable[[], datetime]) -> None:
        self.state = GameState()
        self.scenario = scenario
        self._clock = clock
        self._command_now: datetime | None = None
        self._unlock_default_cipher_tools()
        self._current_player_id = "legacy-client"
        self._participant_ids = ["legacy-client"]
        self._team_mode = "solo"
        self._participant_names: dict[str, str] = {"legacy-client": "Hráč"}

    def restore_state(self, data: dict[str, Any], *, migrate_legacy: bool = True) -> None:
        self.state = GameState.restore(data, migrate_legacy=migrate_legacy)
        phase_rules = self.scenario.data.get("phase_engine", {})
        if migrate_legacy:
            self.state.phase = phase_rules.get("restore_phase_aliases", {}).get(self.state.phase, self.state.phase)
            self.state.flags.update(phase_rules.get("restore_flags_by_phase", {}).get(self.state.phase, {}))
        self._unlock_default_cipher_tools()

    def _unlock_default_cipher_tools(self) -> None:
        for tool_id, tool in self.scenario.data.get("cipher_tools", {}).items():
            if tool.get("default_unlocked", False):
                self.state.unlocked_cipher_tools.add(tool_id)

    def _now(self) -> datetime:
        current = self._command_now or self._clock()
        return current.replace(tzinfo=UTC) if current.tzinfo is None else current.astimezone(UTC)

    async def handle(self, message: Message, *, now: datetime | None = None) -> list[Message]:
        previous = self._command_now
        current = now or self._clock()
        self._command_now = current.replace(tzinfo=UTC) if current.tzinfo is None else current.astimezone(UTC)
        try:
            return await self._handle_command(message)
        finally:
            self._command_now = previous

    async def _handle_command(self, message: Message) -> list[Message]:
        if message.type == "player.message":
            intercom = self.scenario.data.get("components", {}).get("intercom", {})
            channel_id = str(message.payload.get("channel", "general"))
            if not intercom.get("enabled") or not any(channel.get("id") == channel_id for channel in intercom.get("channels", [])):
                return [reply("command.rejected", {"reason": "Adresát interkomu není v této hře dostupný."}, message)]
        self._current_player_id = str(message.payload.get("_client_id", self._current_player_id)) or "legacy-client"
        participants = message.payload.get("_participant_ids")
        if isinstance(participants, list) and participants:
            self._participant_ids = [str(item) for item in participants if str(item)]
        self._team_mode = str(message.payload.get("_team_mode", self._team_mode))
        names = message.payload.get("_participant_names")
        if isinstance(names, dict): self._participant_names = {str(key): str(value) for key, value in names.items()}
        now = self._now().isoformat()
        self.state.last_activity_at = now
        if message.type not in {"client.hello", "camera.frame"}:
            detail_keys = {
                "player.message": ("channel",),
                "qr.detected": ("code", "value"),
                "geo.position": ("lat", "lon", "accuracy"),
                "arg.verify": ("id", "answer"),
                "room.unlock": ("room",),
                "room.hint": ("room_id",),
                "cipher_tool.unlock": ("tool_id",),
                "puzzle.submit": ("puzzle_id",),
                "puzzle.hint": ("puzzle_id",),
                "phase.hint": ("phase_id", "hint_index"),
            }
            for component in declared_components(self.scenario.data).values():
                detail_keys.update(component.event_details)
            details = {key: str(message.payload.get(key, ""))[:120] for key in detail_keys.get(message.type, ()) if message.payload.get(key) is not None and message.payload.get(key) != ""}
            self.state.event_history.append({"at": now, "type": message.type, "details": details})
            self.state.event_history = self.state.event_history[-500:]
        # Automatické uložení příchozí zprávy hráče do historie
        if message.type == "player.message":
            text = str(message.payload.get("text", "")).strip()
            channel = str(message.payload.get("channel", "general")).strip()
            if text:
                self.state.chat_history.append({"role": "player", "channel": channel, "text": text})

        if message.type == "game.deadline_choice":
            choice = message.payload.get("choice")
            if not self.state.flags.get("deadline_choice_pending") or self.state.flags.get("administratively_ended_reason") != "deadline" or choice not in {"end", "continue"}:
                return [Message("error", {"message": "Volba po vypršení času už není dostupná."}), self._state_message()]
            self.state.flags["deadline_choice_pending"] = False
            self.state.flags["deadline_choice"] = choice
            if choice == "continue":
                self.state.flags["out_of_competition"] = True
                self.state.flags["administratively_ended"] = False
            return [self._state_message()]

        if self.state.flags.get("administratively_ended") and message.type != "client.hello":
            return [Message("error", {"message": "Hra je ukončena. Po vypršení limitu můžete zvolit dohrání mimo soutěž."}), self._state_message()]

        handlers = {
            "client.hello": self._handle_hello,
            "player.message": self._handle_player_message,
            "qr.detected": self._handle_qr_detected,
            "geo.position": self._handle_geo_position,
            "arg.verify": self._handle_arg_verify,
            "camera.frame": self._handle_camera_frame,
            "room.unlock": self._handle_room_unlock,
            "room.hint": self._handle_room_hint,
            "cipher_tool.unlock": self._handle_cipher_tool_unlock,
            "puzzle.submit": self._handle_puzzle_submit,
            "puzzle.hint": self._handle_puzzle_hint,
            "phase.hint": self._handle_phase_hint,
        }
        for component in declared_components(self.scenario.data).values():
            for event, method_name in component.events.items():
                handlers[event] = getattr(self, method_name)
        handler = handlers.get(message.type, self._handle_unknown)
        responses = await handler(message)

        # Automatické uložení odpovědí bota do historie
        for resp in responses:
            if resp.type == "bot.message":
                self.state.chat_history.append({
                    "role": "bot",
                    "channel": resp.payload.get("channel", "general"),
                    "text": resp.payload.get("text", ""),
                    **({"voice_id": resp.payload["voice_id"]} if resp.payload.get("voice_id") else {}),
                    **({"audio_url": resp.payload["audio_url"]} if resp.payload.get("audio_url") else {}),
                })

        return responses

    async def _handle_geo_position(self, message: Message) -> list[Message]:
        if self.scenario.data.get("execution", {}).get("ruleset") == "checkpoints-v1":
            return self._handle_checkpoint_position(message)
        world = self.scenario.data.get("world", {})
        if world.get("mode") != "geo":
            return [reply("geo.result", {"accepted": False, "reason": "Aktuální hra nepoužívá GNSS checkpointy."}, message)]
        try:
            lat = float(message.payload.get("lat")); lon = float(message.payload.get("lon"))
            accuracy = max(0.0, float(message.payload.get("accuracy", 9999)))
        except (TypeError, ValueError):
            return [reply("geo.result", {"accepted": False, "reason": "Neplatná poloha zařízení."}, message)]
        required_accuracy = float(world.get("position_unlock", {}).get("accuracy_required_m", 35))
        if accuracy > required_accuracy:
            return [reply("geo.result", {"accepted": False, "reason": f"Poloha je příliš nepřesná (±{accuracy:.0f} m)."}, message)]
        nearest = None
        for point in world.get("checkpoints", []):
            d_lat = math.radians(float(point["lat"]) - lat)
            d_lon = math.radians(float(point["lon"]) - lon)
            a = math.sin(d_lat / 2) ** 2 + math.cos(math.radians(lat)) * math.cos(math.radians(float(point["lat"]))) * math.sin(d_lon / 2) ** 2
            distance = 6_371_000 * 2 * math.atan2(math.sqrt(a), math.sqrt(max(0, 1 - a)))
            if nearest is None or distance < nearest[0]: nearest = (distance, point)
        if nearest is None or nearest[0] > float(nearest[1].get("radius_m", 20)):
            return [reply("geo.result", {"accepted": False, "reason": "Mimo dosah checkpointu.", "nearest_m": round(nearest[0]) if nearest else None}, message)]
        node_id = str(nearest[1].get("node_id", ""))
        checkpoint = self.scenario.data.get("checkpoints", {}).get(node_id)
        if checkpoint is None:
            return [reply("geo.result", {"accepted": False, "reason": "Checkpoint nemá vazbu na herní uzel."}, message)]
        if node_id in self.state.checkpoint_states:
            return [reply("geo.result", {"accepted": True, "duplicate": True, "checkpoint_id": node_id, "distance_m": round(nearest[0], 1)}, message)]
        responses = await self._handle_qr_detected(Message("qr.detected", {"value": f"escapebot://checkpoint/{checkpoint.get('token', '')}"}))
        return [reply("geo.result", {"accepted": True, "checkpoint_id": node_id, "distance_m": round(nearest[0], 1)}, message), *responses]

    def _state_message(self, player_id: str = "") -> Message:
        player_id = player_id or self._current_player_id
        snapshot = self.state.snapshot()
        phase_id = str(self.state.phase)
        phase_hints = self.scenario.get_phase_data(phase_id).get("hints", [])
        snapshot["phase_hints"] = {
            "phase_id": phase_id,
            "count": len(phase_hints),
            "unlocked": min(self.state.hints_used.get(phase_id, 0), len(phase_hints)),
            "costs": [int(hint.get("penalty", 10)) for hint in phase_hints],
        }
        tools = self.scenario.data.get("cipher_tools", {})
        all_tools_available = self.scenario.data.get("cipher_tools_access") == "all"
        snapshot["cipher_tools"] = [
            {
                "id": tool_id,
                "label": tool.get("label", tool_id),
                "status": "unlocked" if all_tools_available or tool_id in self.state.unlocked_cipher_tools else "available_for_points",
                "unlock_cost": int(tool.get("unlock_cost", 0)),
            }
            for tool_id, tool in tools.items()
        ]
        snapshot["puzzles"] = self._puzzle_state(player_id)
        return Message("game.state", snapshot)

    def _puzzle_state(self, player_id: str = "") -> list[dict[str, Any]]:
        result = []
        for puzzle_id, puzzle in self.scenario.data.get("puzzles", {}).items():
            checkpoint_id = puzzle.get("checkpoint_id")
            checkpoint_state = self.state.checkpoint_states.get(checkpoint_id, {})
            status = checkpoint_state.get("status", "locked")
            item = {
                "id": puzzle_id,
                "title": puzzle.get("title", puzzle_id),
                "type": puzzle.get("type", "text"),
                "adapter": component_for(self.scenario.data, puzzle).adapter if component_for(self.scenario.data, puzzle) else "",
                "status": status,
                "attempts": self.state.puzzle_attempts.get(puzzle_id, 0),
                "has_hints": bool(puzzle.get("hints")),
                "hint_count": len(puzzle.get("hints", [])),
                "hints_unlocked": min(self.state.hints_used.get(f"puzzle.{puzzle_id}", 0), len(puzzle.get("hints", []))),
                "hint_costs": [int(hint.get("penalty", 10)) for hint in puzzle.get("hints", [])],
            }
            configured_terminal = puzzle.get("terminal") if isinstance(puzzle.get("terminal"), dict) else {}
            terminal_mode = str(configured_terminal.get("mode", "off"))
            if terminal_mode in {"exclusive", "mirror"}:
                item["terminal"] = {
                    "mode": terminal_mode,
                    "label": str(configured_terminal.get("label", puzzle.get("title", "Herní terminál")))[:80],
                }
            if status in {"found", "solved"}:
                item.update({
                    "found_at": checkpoint_state.get("found_at"),
                    "instructions": puzzle.get("instructions", ""),
                    "presentation": puzzle.get("presentation", {}),
                    "fragment": puzzle.get("fragment", "") if checkpoint_state.get("status") == "solved" else "",
                    "image": puzzle.get("image"),
                    "reference_book": puzzle.get("reference_book", []),
                    "categories": puzzle.get("categories", {}),
                    "clues": puzzle.get("clues", []),
                    "ciphertext": puzzle.get("ciphertext", ""),
                })
                component = component_for(self.scenario.data, puzzle)
                if component and component.presenter:
                    item.update(getattr(self, component.presenter)(puzzle_id, puzzle, player_id))
            result.append(item)
        for room_id, room in self.scenario.data.get("rooms", {}).items():
            room_available = all(
                self.state.checkpoint_states.get(str(checkpoint_id), {}).get("status") == "solved"
                for checkpoint_id in room.get("requires_checkpoints", [])
            )
            if not room_available:
                continue
            hints = room.get("hints", [])
            result.append({
                "id": f"room_{room_id}_panel",
                "room_id": str(room_id),
                "title": room.get("title", f"Přístupový panel {room_id}"),
                "type": "room_pin",
                "status": "solved" if self.state.flags.get(f"room_{room_id}_unlocked") else "found",
                "instructions": room.get("clue", ""),
                "attempts": 0,
                "has_hints": bool(hints),
                "hint_count": len(hints),
                "hints_unlocked": min(self.state.hints_used.get(f"room_{room_id}", 0), len(hints)),
                "hint_costs": [int(hint.get("penalty", 10)) for hint in hints],
            })
        return result

    def _present_line_game(self, puzzle_id: str, puzzle: dict[str, Any], player_id: str) -> dict[str, Any]:
        config = puzzle.get("game", {})
        return {"game": public_game(config, self._line_game_state(puzzle_id, config, player_id), self._now()),
                "team_progress": self._team_game_progress(puzzle_id, "line_game")}

    def _present_sokoban(self, puzzle_id: str, puzzle: dict[str, Any], _player_id: str) -> dict[str, Any]:
        return {"game": public_sokoban(puzzle.get("game", {}), self._sokoban_state(puzzle_id, puzzle.get("game", {})), self._now())}

    def _present_mine_karel(self, puzzle_id: str, puzzle: dict[str, Any], _player_id: str) -> dict[str, Any]:
        return {"game": public_karel(puzzle.get("game", {}), self._karel_state(puzzle_id, puzzle.get("game", {})), self._now())}

    def _present_triad(self, puzzle_id: str, puzzle: dict[str, Any], player_id: str) -> dict[str, Any]:
        return {"game": public_triad(puzzle.get("game", {}), self._triad_state(puzzle_id, puzzle.get("game", {}), player_id), self._now()),
                "team_progress": self._team_game_progress(puzzle_id, "triad")}

    def _present_finale(self, _puzzle_id: str, puzzle: dict[str, Any], _player_id: str) -> dict[str, Any]:
        return {"finale": {"module_labels": list(puzzle.get("module_labels", [])),
                            "countdown_seconds": int(puzzle.get("countdown_seconds", 10))}}

    def _present_archive_vector(self, puzzle_id: str, puzzle: dict[str, Any], _player_id: str) -> dict[str, Any]:
        return {"archive_game": self._public_archive_game(puzzle_id, puzzle)}

    def _apply_rewards(self, rewards: dict[str, Any]) -> None:
        for item in rewards.get("inventory", []):
            if item not in self.state.inventory:
                self.state.inventory.append(item)
        for tool_id in rewards.get("cipher_tools", []):
            if tool_id in self.scenario.data.get("cipher_tools", {}):
                self.state.unlocked_cipher_tools.add(tool_id)
        for flag in rewards.get("flags", []):
            self.state.flags[str(flag)] = True

    def _apply_checkpoint_rewards(self, checkpoint: dict[str, Any]) -> None:
        self._apply_rewards(checkpoint.get("rewards", {}))

    def _uses_component(self, puzzle: dict[str, Any] | None, adapter: str) -> bool:
        component = component_for(self.scenario.data, puzzle or {})
        return component is not None and component.adapter == adapter

    def _component_result_complete(self, puzzle: dict[str, Any], result: dict[str, Any]) -> bool:
        component = component_for(self.scenario.data, puzzle)
        return bool(component and result.get(component.completion_signal))

    def _navigation_message(self, checkpoint_id: str, message: Message) -> Message | None:
        navigation = self.scenario.data.get("checkpoints", {}).get(checkpoint_id, {}).get("navigation_message")
        return reply("bot.message", navigation, message) if navigation else None

    def admin_set_checkpoint(self, checkpoint_id: str, status: str) -> dict[str, Any]:
        """Apply an explicit Game Master override without gameplay score bonuses."""
        checkpoint = self.scenario.data.get("checkpoints", {}).get(checkpoint_id)
        if checkpoint is None:
            raise ValueError("Neznámý checkpoint.")
        if status not in {"found", "solved"}:
            raise ValueError("Neplatný cílový stav checkpointu.")

        now = self._now().isoformat()
        checkpoint_state = self.state.checkpoint_states.get(checkpoint_id)
        previous_status = checkpoint_state.get("status") if checkpoint_state else "locked"
        if previous_status == "solved":
            raise ValueError("Checkpoint už je dokončený.")
        if previous_status == "found" and status == "found":
            raise ValueError("Checkpoint už byl potvrzen jako nalezený.")

        if checkpoint_state is None:
            checkpoint_state = {"status": "found", "first_scanned_at": now}
            self.state.checkpoint_states[checkpoint_id] = checkpoint_state
            self.state.unlocked_discoveries.add(checkpoint_id)
            self._apply_rewards(checkpoint.get("found_rewards", {}))
        checkpoint_state["status"] = status
        checkpoint_state["admin_override_at"] = now
        if status == "solved":
            checkpoint_state["solved_at"] = now
            self._apply_checkpoint_rewards(checkpoint)
        self.state.last_activity_at = now
        return {"checkpoint_id": checkpoint_id, "previous_status": previous_status, "status": status}

    def admin_reset_game(self, puzzle_id: str) -> dict[str, Any]:
        puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id)
        if puzzle is None:
            raise ValueError("Neznámá minihra.")
        checkpoint_id = str(puzzle.get("checkpoint_id", ""))
        checkpoint_state = self.state.checkpoint_states.get(checkpoint_id)
        if not checkpoint_state or checkpoint_state.get("status") != "found":
            raise ValueError("Restartovat lze pouze aktivní, nedokončenou minihru.")
        game_type = str(puzzle.get("type", ""))
        component = component_for(self.scenario.data, puzzle)
        if component is None or not component.resetter:
            raise ValueError("Tato hádanka nemá restartovatelnou minihru.")
        getattr(self, component.resetter)(puzzle_id, puzzle)
        self.state.last_activity_at = self._now().isoformat()
        return {"puzzle_id": puzzle_id, "checkpoint_id": checkpoint_id, "game_type": game_type}

    def _reset_line_game_component(self, puzzle_id: str, puzzle: dict[str, Any]) -> None:
        config = puzzle.get("game", {}); container = self.state.interactive_games.get(puzzle_id, {})
        if isinstance(container, dict) and isinstance(container.get("players"), dict):
            for game in container["players"].values(): reset_game(config, game, self._now())
        else: reset_game(config, self._line_game_state(puzzle_id, config), self._now())

    def _reset_mine_karel_component(self, puzzle_id: str, puzzle: dict[str, Any]) -> None:
        reset_karel(puzzle.get("game", {}), self._karel_state(puzzle_id, puzzle.get("game", {})), self._now())

    def _reset_triad_component(self, puzzle_id: str, puzzle: dict[str, Any]) -> None:
        config = puzzle.get("game", {}); container = self.state.triad_games.get(puzzle_id, {})
        if isinstance(container, dict) and isinstance(container.get("players"), dict):
            for game in container["players"].values(): reset_triad(config, game, self._now())
        else: reset_triad(config, self._triad_state(puzzle_id, config), self._now())

    def _reset_sokoban_component(self, puzzle_id: str, puzzle: dict[str, Any]) -> None:
        reset_sokoban(puzzle.get("game", {}), self._sokoban_state(puzzle_id, puzzle.get("game", {})), self._now())

    def _provide_hint(self, phase: str, message: Message) -> list[Message]:
        p_data = self.scenario.get_phase_data(phase)
        return self._provide_hint_list(phase, p_data.get("hints", []), message)

    def _provide_hint_list(self, key: str, hints: list[dict[str, Any]], message: Message, requested_index: int | None = None) -> list[Message]:
        
        if not hints:
            return [reply("bot.message", {"text": "Systém: Pro tuto situaci nemám v databázi žádné další nápovědy.", "mood": "error", "channel": "general"}, message)]
            
        unlocked = min(self.state.hints_used.get(key, 0), len(hints))
        idx = min(unlocked, len(hints) - 1) if requested_index is None else requested_index
        if idx < 0 or idx >= len(hints):
            return [reply("error", {"message": "Neplatný stupeň nápovědy."}, message)]
        if idx > unlocked:
            return [reply("error", {"message": "Nejprve odemkněte předchozí nápovědu."}, message)]
        is_new_hint = idx == unlocked
            
        hint = hints[idx]
        responses = []
        
        if is_new_hint:
            self.state.score -= hint.get("penalty", 10)
            self.state.hints_used[key] = unlocked + 1
            responses.append(reply("score.update", {"score": self.state.score, "penalty": hint.get("penalty", 10)}, message))
            
        responses.append(reply("bot.message", {"text": f"NÁPOVĚDA SYSTÉMU: {hint.get('text', '')}", "mood": "info", "channel": "general"}, message))
        responses.append(self._state_message())
        return responses

    async def _handle_hello(self, message: Message) -> list[Message]:
        # Vygenerování avatarů pro postavy pomocí promptů ze scénáře
        avatar_msgs = []
        characters = self.scenario.data.get("characters", {})
        for channel, char_data in characters.items():
            prompt = char_data.get("avatar_prompt")
            if prompt:
                # Zástupný AI Image Generator (Pollinations.ai). 
                # Až budete mít ComfyUI, stačí tuto URL změnit na váš lokální uzel.
                encoded_prompt = urllib.parse.quote(prompt)
                url = f"https://image.pollinations.ai/prompt/{encoded_prompt}?width=128&height=128&nologo=true&seed=42"
                avatar_msgs.append(Message("avatar.update", {"channel": channel, "url": url}))

        if self.state.phase == GamePhase.BOOT.value:
            initial_phase = str(self.scenario.data.get("phase_engine", {}).get("initial_phase", next(iter(self.scenario.data.get("phases", {})), "playing")))
            self.state.phase = initial_phase
            if self.scenario.data.get("execution", {}).get("ruleset") == "checkpoints-v1":
                self.state.flags.update(self.scenario.data.get("phase_engine", {}).get("initial_flags", {}))
                self._activate_automatic_checkpoints()
            p_data = self.scenario.get_phase_data(initial_phase)
            return avatar_msgs + [
                reply("bot.message", p_data.get("enter_message", {}), message),
                self._state_message(),
            ]
        else:
            # Znovupřipojení během hry – pošleme historii a neresetujeme stav
            msg_reconnect = self.scenario.data.get("global_events", {}).get("reconnect", {})
            return avatar_msgs + [
                Message("chat.history", {"messages": self.state.chat_history}),
                reply("bot.message", msg_reconnect, message),
                self._state_message(),
            ]

    async def _handle_player_message(self, message: Message) -> list[Message]:
        text = str(message.payload.get("text", "")).strip()
        if not text:
            return [reply("error", {"message": "Text message is empty."}, message)]

        phase_id = str(self.state.phase)
        transition = self.scenario.data.get("phase_engine", {}).get("transitions", {}).get(phase_id)
        if isinstance(transition, dict) and transition.get("event", "player.message") == "player.message":
            match = str(transition.get("match", "any"))
            expected = str(transition.get("value", self.scenario.get_phase_data(str(self.state.phase)).get("success_keyword", "")))
            accepted = match == "any" or (match == "contains" and expected in text) or (match == "equals" and expected == text)
            if accepted:
                current_data = self.scenario.get_phase_data(str(self.state.phase))
                next_phase = str(transition.get("next_phase", self.state.phase))
                self.state.phase = next_phase
                for flag, value in transition.get("set_flags", {}).items():
                    self.state.flags[str(flag)] = value
                configured = transition.get("success_messages", current_data.get("success_messages", []))
                if isinstance(configured, dict): configured = [configured]
                if not configured:
                    enter = self.scenario.get_phase_data(next_phase).get("enter_message", {})
                    configured = [enter] if enter else []
                responses = [reply("bot.message", item, message) for item in configured]
                responses.append(self._state_message())
                return responses
            fail_msg = transition.get("fail_message", self.scenario.get_phase_data(str(self.state.phase)).get("fail_message", {})).copy()
            fail_msg["text"] = fail_msg.get("text", "").replace("{text}", text)
            return [reply("bot.message", fail_msg, message), self._state_message()]

        # Výchozí odpověď pro fázi NAVIGATING
        if any(channel.get("id") == str(message.payload.get("channel", "general")) and channel.get("command_adapters") for channel in self.scenario.data.get("components", {}).get("intercom", {}).get("channels", [])):
            sokoban_id = self._active_sokoban_id()
            if sokoban_id:
                try:
                    commands = parse_sokoban_commands(text)
                except ValueError as error:
                    return [
                        reply("bot.message", {"text": str(error), "mood": "error", "channel": str(message.payload.get("channel", "general"))}, message),
                        self._state_message(),
                    ]
                if commands == ["undo"]:
                    return await self._handle_sokoban_undo(Message("sokoban.undo", {"puzzle_id": sokoban_id, "_client_id": message.payload.get("_client_id")}, message.request_id))
                if commands == ["reset"]:
                    return await self._handle_sokoban_reset(Message("sokoban.reset", {"puzzle_id": sokoban_id, "_client_id": message.payload.get("_client_id")}, message.request_id))
                if commands:
                    return await self._execute_sokoban_commands(sokoban_id, commands, message)
            karel_id = self._active_karel_id()
            if karel_id:
                try:
                    commands = parse_sokoban_commands(text)
                except ValueError as error:
                    return [reply("bot.message", {"text": str(error), "mood": "error", "channel": str(message.payload.get("channel", "general"))}, message), self._state_message()]
                if commands == ["reset"]:
                    return await self._handle_karel_reset(Message("karel.reset", {"puzzle_id": karel_id}, message.request_id))
                if commands and commands != ["undo"]:
                    return await self._handle_karel_command(Message("karel.command", {"puzzle_id": karel_id, "commands": commands}, message.request_id))

        p_data = self.scenario.get_phase_data(str(self.state.phase))
        
        recipient = next((channel for channel in self.scenario.data.get("components", {}).get("intercom", {}).get("channels", []) if channel.get("id") == str(message.payload.get("channel", "general"))), {})
        def_msg = recipient.get("reply", p_data.get("default_message", {})).copy()
        if recipient.get("reply"):
            def_msg["channel"] = recipient["id"]
        def_msg["text"] = def_msg.get("text", "").replace("{text}", text)
        return [reply("bot.message", def_msg, message)]

    async def _handle_qr_detected(self, message: Message) -> list[Message]:
        if self.scenario.data.get("execution", {}).get("ruleset") == "checkpoints-v1":
            return [reply("qr.result", {"accepted": False, "reason": "Tato hra odemyká stanoviště polohou."}, message)]
        value = str(message.payload.get("value", "")).strip()
        prefix = "escapebot://checkpoint/"
        token = value.removeprefix(prefix)
        if not token or token == value:
            return [reply("qr.result", {"accepted": False, "reason": "Neznámý formát QR kódu."}, message)]

        checkpoints = self.scenario.data.get("checkpoints", {})
        match = next(((checkpoint_id, data) for checkpoint_id, data in checkpoints.items() if data.get("token") == token), None)
        if match is None:
            return [reply("qr.result", {"accepted": False, "reason": "Toto stanoviště nepatří do aktuálního scénáře."}, message)]

        checkpoint_id, checkpoint = match
        if checkpoint_id in self.state.checkpoint_states:
            return [
                reply("qr.result", {"accepted": True, "duplicate": True, "checkpoint_id": checkpoint_id}, message),
                self._state_message(),
            ]

        required_phase = checkpoint.get("requires_phase")
        if required_phase and str(self.state.phase) != required_phase:
            return [
                reply("qr.result", {
                    "accepted": False,
                    "reason": "Stanoviště není dostupné v aktuální fázi hry.",
                    "required_phase": required_phase,
                }, message),
                self._state_message(),
            ]

        missing = [
            required for required in checkpoint.get("requires", [])
            if self.state.checkpoint_states.get(required, {}).get("status") != "solved"
        ]
        if missing:
            return [
                reply("qr.result", {
                    "accepted": False,
                    "reason": "Stanoviště je mimo sekvenci. Nejprve dokončete předchozí stanoviště.",
                    "missing": missing,
                }, message),
                self._state_message(),
            ]

        now = self._now().isoformat()
        puzzle_id = checkpoint.get("puzzle_id")
        checkpoint_status = "found" if puzzle_id else "solved"
        self.state.checkpoint_states[checkpoint_id] = {"status": checkpoint_status, "first_scanned_at": now}
        if checkpoint_status == "solved":
            self.state.checkpoint_states[checkpoint_id]["solved_at"] = now
        self.state.unlocked_discoveries.add(checkpoint_id)
        self._apply_rewards(checkpoint.get("found_rewards", {}))
        if checkpoint_status == "solved":
            self._apply_checkpoint_rewards(checkpoint)

        msg_template = checkpoint.get("message", self.scenario.data.get("global_events", {}).get("qr_detected", {})).copy()
        msg_template["text"] = msg_template.get("text", "").replace("{checkpoint_id}", checkpoint_id)

        responses = [
            reply("qr.result", {
                "accepted": True,
                "duplicate": False,
                "checkpoint_id": checkpoint_id,
                "puzzle_id": puzzle_id,
                "status": checkpoint_status,
            }, message),
            reply("bot.message", msg_template, message),
        ]
        warning = checkpoint.get("warning_if_missing_flag")
        if warning and not self.state.flags.get(str(warning.get("flag", ""))):
            responses.append(reply("bot.message", warning.get("message", {}), message))
        responses.extend([Message("effect.trigger", {"effect": "glitch", "intensity": 0.35, "duration_ms": 900}), self._state_message()])
        return responses

    async def _handle_puzzle_submit(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")).strip()
        answer = _normalize_puzzle_answer(message.payload.get("answer", ""))
        puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id)
        if puzzle is None:
            return [reply("puzzle.result", {"correct": False, "reason": "Neznámá hádanka."}, message)]
        if puzzle.get("content_pending"):
            return [reply("puzzle.result", {"correct": False, "reason": "Zadání čeká na doplnění."}, message)]
        component = component_for(self.scenario.data, puzzle)
        if component is None:
            return [reply("puzzle.result", {"correct": False, "reason": "Typ této úlohy není v enginu dostupný."}, message)]
        if component.submission != "answer":
            return [reply("puzzle.result", {"correct": False, "reason": "Tato úloha se řeší přímo na herní mřížce."}, message)]

        checkpoint_id = str(puzzle.get("checkpoint_id", ""))
        if any(self.state.checkpoint_states.get(required, {}).get("status") != "solved" for required in self.scenario.data.get("checkpoints", {}).get(checkpoint_id, {}).get("requires", [])):
            return [reply("puzzle.result", {"correct": False, "reason": "Nejprve dokončete požadovaná stanoviště."}, message)]
        checkpoint_state = self.state.checkpoint_states.get(checkpoint_id)
        if checkpoint_state is None:
            return [reply("puzzle.result", {"correct": False, "reason": "Hádanka zatím nebyla nalezena."}, message)]
        if checkpoint_state.get("status") == "solved":
            return [reply("puzzle.result", {"correct": True, "puzzle_id": puzzle_id, "already_solved": True}, message), self._state_message()]
        prerequisite_error = getattr(self, component.pre_submit)(puzzle_id, puzzle) if component.pre_submit else ""
        if prerequisite_error:
            return [
                reply("puzzle.result", {"correct": False, "reason": prerequisite_error}, message),
                self._state_message(),
            ]

        self.state.puzzle_attempts[puzzle_id] = self.state.puzzle_attempts.get(puzzle_id, 0) + 1
        accepted_answers = puzzle.get("answers", [puzzle.get("answer", "")])
        normalized_answers = {
            _normalize_puzzle_answer(candidate)
            for candidate in accepted_answers
        }
        if answer not in normalized_answers:
            return [
                reply("puzzle.result", {"correct": False, "puzzle_id": puzzle_id, "attempts": self.state.puzzle_attempts[puzzle_id]}, message),
                reply("bot.message", puzzle.get("failure_message", {}), message),
                self._state_message(),
            ]

        now = self._now().isoformat()
        checkpoint_state["status"] = "solved"
        checkpoint_state["solved_at"] = now
        checkpoint = self.scenario.data.get("checkpoints", {}).get(checkpoint_id, {})
        self._apply_checkpoint_rewards(checkpoint)
        responses = [
            reply("puzzle.result", {"correct": True, "puzzle_id": puzzle_id, "attempts": self.state.puzzle_attempts[puzzle_id]}, message),
            reply("bot.message", puzzle.get("success_message", {}), message),
        ]
        if self.scenario.data.get("execution", {}).get("ruleset") == "checkpoints-v1":
            if puzzle.get("fragment"):
                self.state.inventory.append(puzzle["fragment"])
            if not puzzle.get("completes_game"):
                count = sum(
                    1 for item in self.scenario.data.get("puzzles", {}).values()
                    if not item.get("completes_game") and self.state.checkpoint_states.get(item.get("checkpoint_id"), {}).get("status") == "solved"
                )
                milestone = self.scenario.data.get("checkpoint_messages", {}).get(str(count))
                if milestone:
                    responses.append(reply("bot.message", milestone, message))
            self._activate_automatic_checkpoints()
            if puzzle.get("completes_game"):
                self.state.phase = self.scenario.data.get("phase_engine", {}).get("completion_phase", "complete")
                self.state.flags.update({"game_completed": True, "completed_at": now})
                responses.append(reply("game.complete", {"score": self.state.score, "completed_at": now}, message))
        navigation = self._navigation_message(checkpoint_id, message)
        if navigation: responses.append(navigation)
        responses.append(self._state_message())
        return responses

    def _validate_archive_submission(self, puzzle_id: str, puzzle: dict[str, Any]) -> str:
        return "" if self._archive_game_state(puzzle_id, puzzle).get("assembled") else "Nejprve správně sestavte obraz rekonstrukce."

    def _archive_game_state(self, puzzle_id: str, puzzle: dict[str, Any]) -> dict[str, Any]:
        config = puzzle.get("assembly", {})
        card_ids = [str(card.get("id")) for card in config.get("cards", [])]
        game = self.state.archive_games.get(puzzle_id)
        if not isinstance(game, dict) or set(game.get("order", [])) != set(card_ids):
            game = {
                "order": list(config.get("initial_order", card_ids)),
                "rotations": {str(key): int(value) % 360 for key, value in config.get("initial_rotations", {}).items()},
                "moves": 0,
                "assembled": False,
            }
            self.state.archive_games[puzzle_id] = game
        for card_id in card_ids:
            game.setdefault("rotations", {}).setdefault(card_id, 0)
        return game

    def _public_archive_game(self, puzzle_id: str, puzzle: dict[str, Any]) -> dict[str, Any]:
        game = self._archive_game_state(puzzle_id, puzzle)
        cards = {str(card["id"]): {"id": str(card["id"]), "label": card.get("label", card["id"]), "color": card.get("color", "cyan"), "icon": card.get("icon", "◇")} for card in puzzle.get("assembly", {}).get("cards", [])}
        for card in puzzle.get("assembly", {}).get("cards", []):
            cards[str(card["id"])]["source_index"] = int(card.get("source_index", 0))
        config = puzzle.get("assembly", {})
        return {
            "order": list(game["order"]),
            "rotations": dict(game["rotations"]),
            "moves": int(game.get("moves", 0)),
            "assembled": bool(game.get("assembled")),
            "cards": cards,
            "mode": config.get("mode", "cards"),
            "image": config.get("image", ""),
            "grid_size": int(config.get("grid_size", 3)),
            "revealed_key": puzzle.get("assembly", {}).get("revealed_key", "") if game.get("assembled") else "",
            "module_order": list(puzzle.get("assembly", {}).get("module_order", [])) if game.get("assembled") else [],
        }

    async def _handle_archive_arrange(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")).strip()
        puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id)
        checkpoint_id = str(puzzle.get("checkpoint_id", "")) if puzzle else ""
        checkpoint = self.state.checkpoint_states.get(checkpoint_id)
        if not puzzle or not self._uses_component(puzzle, "archive_vector") or not checkpoint or checkpoint.get("status") != "found":
            return [reply("archive.result", {"success": False, "reason": "Archivní skládačka nyní není aktivní."}, message)]
        game = self._archive_game_state(puzzle_id, puzzle)
        card_id = str(message.payload.get("card_id", ""))
        action = str(message.payload.get("action", ""))
        if card_id not in game["order"]:
            return [reply("archive.result", {"success": False, "reason": "Neznámá archivní karta."}, message)]
        index = game["order"].index(card_id)
        if action == "left" and index > 0:
            game["order"][index - 1], game["order"][index] = game["order"][index], game["order"][index - 1]
        elif action == "right" and index < len(game["order"]) - 1:
            game["order"][index + 1], game["order"][index] = game["order"][index], game["order"][index + 1]
        elif action == "rotate":
            game["rotations"][card_id] = (int(game["rotations"].get(card_id, 0)) + 90) % 360
        elif action == "swap":
            target_id = str(message.payload.get("target_id", ""))
            if target_id not in game["order"] or target_id == card_id:
                return [reply("archive.result", {"success": False, "reason": "Vyberte dva různé dílky."}, message), self._state_message()]
            target_index = game["order"].index(target_id)
            game["order"][index], game["order"][target_index] = game["order"][target_index], game["order"][index]
        else:
            return [reply("archive.result", {"success": False, "reason": "Kartu tímto směrem nelze posunout."}, message), self._state_message()]
        game["moves"] = int(game.get("moves", 0)) + 1
        config = puzzle.get("assembly", {})
        correct_order = [str(item) for item in config.get("correct_order", [])]
        correct_rotations = {str(key): int(value) % 360 for key, value in config.get("correct_rotations", {}).items()}
        game["assembled"] = game["order"] == correct_order and all(int(game["rotations"].get(card_id, 0)) == rotation for card_id, rotation in correct_rotations.items())
        return [
            reply("archive.result", {"success": True, "assembled": game["assembled"]}, message),
            self._state_message(),
        ]

    async def _handle_puzzle_hint(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")).strip()
        puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id)
        if puzzle is None:
            return [reply("error", {"message": "Neznámá hádanka."}, message)]
        checkpoint_id = puzzle.get("checkpoint_id")
        if self.state.checkpoint_states.get(checkpoint_id, {}).get("status") != "found":
            return [reply("error", {"message": "Pro tuto hádanku nyní nelze použít nápovědu."}, message)]

        hints = puzzle.get("hints", [])
        if not hints:
            return [reply("error", {"message": "Nejsou dostupné žádné nápovědy."}, message)]
        try:
            requested_index = int(message.payload.get("hint_index", self.state.hints_used.get(f"puzzle.{puzzle_id}", 0)))
        except (TypeError, ValueError):
            return [reply("error", {"message": "Neplatný stupeň nápovědy."}, message)]
        return self._provide_hint_list(f"puzzle.{puzzle_id}", hints, message, requested_index)

    async def _handle_phase_hint(self, message: Message) -> list[Message]:
        phase_id = str(message.payload.get("phase_id", "")).strip()
        if phase_id != str(self.state.phase):
            return [reply("error", {"message": "Tato fáze už není aktivní."}, message)]
        hints = self.scenario.get_phase_data(phase_id).get("hints", [])
        try:
            requested_index = int(message.payload.get("hint_index", self.state.hints_used.get(phase_id, 0)))
        except (TypeError, ValueError):
            return [reply("error", {"message": "Neplatný stupeň nápovědy."}, message)]
        return self._provide_hint_list(phase_id, hints, message, requested_index)

    def _active_line_game(self, puzzle_id: str) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
        puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id)
        if puzzle is None or not self._uses_component(puzzle, "line_game"):
            raise ValueError("Neznámá interaktivní úloha.")
        checkpoint_id = str(puzzle.get("checkpoint_id", ""))
        checkpoint_state = self.state.checkpoint_states.get(checkpoint_id)
        if checkpoint_state is None:
            raise ValueError("Interaktivní úloha zatím nebyla nalezena.")
        if checkpoint_state.get("status") == "solved":
            raise ValueError("Interaktivní úloha už byla dokončena.")
        config = puzzle.get("game", {})
        game = self._line_game_state(puzzle_id, config, self._current_player_id)
        return puzzle, checkpoint_state, game

    def _line_game_state(self, puzzle_id: str, config: dict[str, Any], player_id: str = "") -> dict[str, Any]:
        player_id = player_id or self._current_player_id
        container = self.state.interactive_games.get(puzzle_id)
        if self._team_mode == "solo" and len(self._participant_ids) == 1:
            if isinstance(container, dict) and isinstance(container.get("players"), dict):
                container = container["players"].get(player_id)
            game = container
            if not (isinstance(game, dict) and isinstance(game.get("progress"), dict)
                    and isinstance(game.get("board"), list) and game.get("deadline_at")):
                game = new_game(config, self._now())
                self.state.interactive_games[puzzle_id] = game
            return game
        # Migrate an older shared board to the first player who opens it.
        if isinstance(container, dict) and isinstance(container.get("board"), list):
            container = {"players": {player_id: container}}
            self.state.interactive_games[puzzle_id] = container
        if not isinstance(container, dict) or not isinstance(container.get("players"), dict):
            container = {"players": {}}
            self.state.interactive_games[puzzle_id] = container
        game = container["players"].get(player_id)
        is_current_format = (
            isinstance(game, dict)
            and isinstance(game.get("progress"), dict)
            and isinstance(game.get("board"), list)
            and bool(game.get("deadline_at"))
        )
        if not is_current_format:
            game = new_game(config, self._now())
            container["players"][player_id] = game
        return game

    def _team_conditions_complete(self, puzzle_id: str, game_type: str) -> bool:
        store = self.state.interactive_games if game_type == "line_game" else self.state.triad_games
        container = store.get(puzzle_id, {})
        if self._team_mode == "solo" and isinstance(container, dict) and container.get("status") == "complete":
            return True
        players = container.get("players", {}) if isinstance(container, dict) else {}
        excluded = set(self.state.game_exclusions.get(puzzle_id, []))
        required_players = [item for item in (self._participant_ids or [self._current_player_id]) if item not in excluded]
        if not required_players:
            return False
        if not all(players.get(player_id, {}).get("status") == "complete" for player_id in required_players):
            return False
        if self._team_mode == "solo":
            return True
        covered: set[str] = set()
        for player_id in required_players:
            game = players[player_id]
            if game_type == "line_game":
                config = self.scenario.data["puzzles"][puzzle_id].get("game", {})
                covered.update(str(length) for length, required in config.get("objectives", {}).items()
                               if game.get("progress", {}).get(str(length), 0) >= int(required))
            else:
                covered.update(game.get("completed_orientations", []))
        # Explicit GM exclusion is the recovery path for a lost/broken device;
        # once every remaining player is done it must not deadlock the team.
        return len(covered) >= 3 or bool(excluded)

    def _condition_set(self, puzzle_id: str, game_type: str, game: dict[str, Any]) -> set[str]:
        if game_type == "triad": return set(game.get("completed_orientations", []))
        config = self.scenario.data["puzzles"][puzzle_id].get("game", {})
        return {str(length) for length, required in config.get("objectives", {}).items()
                if game.get("progress", {}).get(str(length), 0) >= int(required)}

    def _team_game_progress(self, puzzle_id: str, game_type: str) -> dict[str, Any]:
        store = self.state.interactive_games if game_type == "line_game" else self.state.triad_games
        container = store.get(puzzle_id, {})
        players = container.get("players", {}) if isinstance(container, dict) and isinstance(container.get("players"), dict) else {self._current_player_id: container}
        excluded = set(self.state.game_exclusions.get(puzzle_id, []))
        all_conditions = {"3", "4", "5"} if game_type == "line_game" else {"horizontal", "vertical", "diagonal"}
        covered: set[str] = set()
        summaries = []
        results = self.state.game_results.get(puzzle_id, {})
        for player_id in self._participant_ids:
            game = players.get(player_id, {})
            conditions = self._condition_set(puzzle_id, game_type, game) if isinstance(game, dict) else set()
            if player_id not in excluded: covered.update(conditions)
            summaries.append({"id": player_id, "name": self._participant_names.get(player_id, "Hráč"),
                              "status": "excluded" if player_id in excluded else ("complete" if game.get("status") == "complete" else "playing"),
                              "conditions": sorted(conditions), "result": results.get(player_id)})
        missing = sorted(all_conditions - covered)
        return {"players": summaries, "covered_conditions": sorted(covered), "missing_conditions": missing,
                "recommendation": missing[0] if len(missing) == 1 else None,
                "team_complete": self._team_conditions_complete(puzzle_id, game_type)}

    def admin_set_game_player(self, puzzle_id: str, player_id: str, action: str) -> dict[str, Any]:
        if player_id not in self._participant_ids: raise ValueError("Hráč do týmu nepatří.")
        puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id, {})
        adapter = component_for(self.scenario.data, puzzle).adapter if component_for(self.scenario.data, puzzle) else ""
        if adapter not in {"line_game", "triad"}: raise ValueError("Tato minihra nepodporuje individuální správu.")
        checkpoint_id = str(puzzle.get("checkpoint_id", ""))
        checkpoint = self.state.checkpoint_states.get(checkpoint_id, {})
        if checkpoint.get("status") != "found": raise ValueError("Spravovat lze pouze aktivní minihru.")
        excluded = self.state.game_exclusions.setdefault(puzzle_id, [])
        if action == "exclude":
            if player_id not in excluded: excluded.append(player_id)
        elif action == "include":
            if player_id in excluded: excluded.remove(player_id)
        elif action == "reset":
            config = puzzle.get("game", {})
            game = self._line_game_state(puzzle_id, config, player_id) if adapter == "line_game" else self._triad_state(puzzle_id, config, player_id)
            (reset_game if adapter == "line_game" else reset_triad)(config, game, self._now())
            self.state.game_results.get(puzzle_id, {}).pop(player_id, None)
        else: raise ValueError("Neplatná administrační akce.")
        game_type = adapter
        team_complete = self._team_conditions_complete(puzzle_id, game_type)
        if team_complete:
            checkpoint["status"] = "solved"; checkpoint["solved_at"] = self._now().isoformat()
            self._apply_checkpoint_rewards(self.scenario.data.get("checkpoints", {}).get(checkpoint_id, {}))
            bonus = int(puzzle.get("game", {}).get("team_completion_bonus", 40 if game_type == "line_game" else 60)) if self._team_mode == "team" else 0
            self.state.score += bonus
        return {"puzzle_id": puzzle_id, "player_id": player_id, "action": action, "team_complete": team_complete,
                "team_summary": self._team_game_progress(puzzle_id, game_type) if team_complete else None}

    def transfer_player_game_identity(self, old_player_id: str, new_player_id: str) -> None:
        for store in (self.state.interactive_games, self.state.triad_games):
            for container in store.values():
                players = container.get("players", {}) if isinstance(container, dict) else {}
                if old_player_id in players: players[new_player_id] = players.pop(old_player_id)
        for excluded in self.state.game_exclusions.values():
            if old_player_id in excluded:
                excluded[excluded.index(old_player_id)] = new_player_id
        for results in self.state.game_results.values():
            if old_player_id in results: results[new_player_id] = results.pop(old_player_id)

    async def _handle_line_game_move(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")).strip()
        if self._current_player_id in self.state.game_exclusions.get(puzzle_id, []):
            return [reply("line_game.result", {"success": False, "reason": "Game Master vás z této týmové minihry dočasně vyřadil."}, message), self._state_message()]
        try:
            puzzle, checkpoint_state, game = self._active_line_game(puzzle_id)
            first = message.payload.get("first", [])
            second = message.payload.get("second", [])
            if not isinstance(first, list) or not isinstance(second, list) or len(first) != 2 or len(second) != 2:
                raise ValueError("Tah musí obsahovat dvě souřadnice.")
            result = swap(
                puzzle.get("game", {}), game,
                (int(first[0]), int(first[1])), (int(second[0]), int(second[1])),
                self._now(),
            )
        except (TypeError, ValueError) as error:
            return [reply("line_game.result", {"success": False, "reason": str(error)}, message), self._state_message()]

        result["team_complete"] = self._team_conditions_complete(puzzle_id, "line_game")
        responses = [reply("line_game.result", {"success": True, **result}, message)]
        if result["game_complete"]:
            results = self.state.game_results.setdefault(puzzle_id, {})
            if self._current_player_id not in results:
                elapsed = max(0, int((self._now() - datetime.fromisoformat(game["started_at"])).total_seconds()))
                individual_delta = int(result.get("score_delta", 0))
                results[self._current_player_id] = {"elapsed_seconds": elapsed, "score_delta": individual_delta,
                                                    "conditions": sorted(self._condition_set(puzzle_id, "line_game", game))}
                self.state.score += individual_delta
                responses.append(reply("score.update", {"score": self.state.score, "delta": individual_delta,
                    "bonus": max(0, individual_delta), "penalty": max(0, -individual_delta), "reason": "line_game_individual"}, message))
        if self._component_result_complete(puzzle, result):
            now = self._now().isoformat()
            checkpoint_state["status"] = "solved"
            checkpoint_state["solved_at"] = now
            checkpoint = self.scenario.data.get("checkpoints", {}).get(puzzle.get("checkpoint_id"), {})
            self._apply_checkpoint_rewards(checkpoint)
            score_delta = int(puzzle.get("game", {}).get("team_completion_bonus", 40)) if self._team_mode == "team" else 0
            self.state.score += score_delta
            responses.append(reply("score.update", {
                "score": self.state.score,
                "delta": score_delta,
                "bonus": max(0, score_delta),
                "penalty": max(0, -score_delta),
                "reason": "line_game_team",
            }, message))
            result["team_summary"] = self._team_game_progress(puzzle_id, "line_game")
            responses[0].payload["team_summary"] = result["team_summary"]
            responses.extend([
                reply("puzzle.result", {"correct": True, "puzzle_id": puzzle_id}, message),
                reply("bot.message", puzzle.get("success_message", {}), message),
            ])
            navigation = self._navigation_message(str(puzzle.get("checkpoint_id", "")), message)
            if navigation: responses.append(navigation)
        responses.append(self._state_message())
        return responses

    async def _handle_line_game_reset(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")).strip()
        try:
            puzzle, _, game = self._active_line_game(puzzle_id)
            reset_game(puzzle.get("game", {}), game, self._now())
        except ValueError as error:
            return [reply("line_game.result", {"success": False, "reason": str(error)}, message), self._state_message()]
        return [
            reply("line_game.result", {"success": True, "reset": True}, message),
            self._state_message(),
        ]

    def _active_karel_id(self) -> str | None:
        for puzzle_id, puzzle in self.scenario.data.get("puzzles", {}).items():
            checkpoint = self.state.checkpoint_states.get(str(puzzle.get("checkpoint_id", "")), {})
            if self._uses_component(puzzle, "mine_karel") and checkpoint.get("status") == "found": return puzzle_id
        return None

    def _karel_state(self, puzzle_id: str, config: dict[str, Any]) -> dict[str, Any]:
        game = self.state.karel_games.get(puzzle_id)
        if not isinstance(game, dict) or not game.get("deadline_at"):
            game = new_karel(config, self._now()); self.state.karel_games[puzzle_id] = game
        return game

    async def _handle_karel_command(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", ""))
        puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id, {})
        checkpoint_id = str(puzzle.get("checkpoint_id", ""))
        checkpoint_state = self.state.checkpoint_states.get(checkpoint_id)
        if not self._uses_component(puzzle, "mine_karel") or not checkpoint_state or checkpoint_state.get("status") != "found":
            return [reply("karel.result", {"success": False, "reason": "Navigační pole není aktivní."}, message)]
        try:
            result = execute_karel(self._karel_state(puzzle_id, puzzle.get("game", {})), puzzle.get("game", {}), list(message.payload.get("commands", [])), self._now())
        except ValueError as error:
            return [reply("karel.result", {"success": False, "reason": str(error)}, message), self._state_message()]
        if result["score_delta"]:
            self.state.score += result["score_delta"]
        command_names = {"up": "NAHORU", "down": "DOLŮ", "left": "VLEVO", "right": "VPRAVO"}
        understood = ", ".join(command_names.get(item, item.upper()) for item in message.payload.get("commands", []))
        responses = [
            reply("bot.message", {"text": self._feedback_text(puzzle, "command_ack", {"understood": understood}), "mood": "focused", "channel": self._feedback_channel(puzzle), "suppress_unread": True}, message),
            reply("karel.result", result, message),
        ]
        if result["hit_mine"]:
            responses.append(reply("bot.message", {"text": self._feedback_text(puzzle, "hit_mine"), "mood": "tense", "channel": self._feedback_channel(puzzle), "voice_id": puzzle.get("feedback", {}).get("voices", {}).get("hit_mine"), "suppress_unread": True}, message))
        elif result["blocked"]:
            responses.append(reply("bot.message", {"text": self._feedback_text(puzzle, "blocked"), "mood": "alert", "channel": self._feedback_channel(puzzle), "suppress_unread": True}, message))
        elif result["frames"]:
            last_frame = result["frames"][-1]
            clue = int(last_frame.get("clue") or 0)
            if last_frame.get("revisited"):
                text = self._feedback_text(puzzle, "clue_revisited", {"clue": clue})
            elif clue >= 3:
                text = self._feedback_text(puzzle, "clue_high", {"clue": clue})
            elif clue:
                text = self._feedback_text(puzzle, "clue_near", {"clue": clue})
            else:
                text = self._feedback_text(puzzle, "clue_clear")
            responses.append(reply("bot.message", {"text": text, "mood": "focused", "channel": self._feedback_channel(puzzle), "suppress_unread": True}, message))
        if self._component_result_complete(puzzle, result):
            checkpoint_state["status"] = "solved"; checkpoint_state["solved_at"] = self._now().isoformat()
            self._apply_checkpoint_rewards(self.scenario.data.get("checkpoints", {}).get(checkpoint_id, {}))
            responses.extend([reply("puzzle.result", {"correct": True, "puzzle_id": puzzle_id}, message), reply("bot.message", puzzle.get("success_message", {}), message)])
            navigation = self._navigation_message(checkpoint_id, message)
            if navigation: responses.append(navigation)
        if result["score_delta"]:
            responses.append(reply("score.update", {"score": self.state.score, "delta": result["score_delta"], "bonus": max(0, result["score_delta"]), "penalty": max(0, -result["score_delta"]), "reason": "mine_karel"}, message))
        responses.append(self._state_message())
        return responses

    async def _handle_karel_reset(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")); puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id, {})
        if not self._uses_component(puzzle, "mine_karel"): return [reply("karel.result", {"success": False, "reason": "Neznámé pole."}, message)]
        reset_karel(puzzle.get("game", {}), self._karel_state(puzzle_id, puzzle.get("game", {})), self._now())
        return [reply("karel.result", {"success": True, "reset": True}, message), self._state_message()]

    def _triad_state(self, puzzle_id: str, config: dict[str, Any], player_id: str = "") -> dict[str, Any]:
        player_id = player_id or self._current_player_id
        container = self.state.triad_games.get(puzzle_id)
        if self._team_mode == "solo" and len(self._participant_ids) == 1:
            if isinstance(container, dict) and isinstance(container.get("players"), dict):
                container = container["players"].get(player_id)
            game = container
            if not isinstance(game, dict) or not game.get("deadline_at") or int(game.get("size", 0)) != int(config.get("size", 5)):
                game = new_triad(config, self._now())
                self.state.triad_games[puzzle_id] = game
            return game
        if isinstance(container, dict) and isinstance(container.get("board"), list):
            container = {"players": {player_id: container}}
            self.state.triad_games[puzzle_id] = container
        if not isinstance(container, dict) or not isinstance(container.get("players"), dict):
            container = {"players": {}}
            self.state.triad_games[puzzle_id] = container
        game = container["players"].get(player_id)
        if not isinstance(game, dict) or not game.get("deadline_at") or int(game.get("size", 0)) != int(config.get("size", 5)):
            game = new_triad(config, self._now()); container["players"][player_id] = game
        return game

    async def _handle_triad_place(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")); puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id, {})
        if self._current_player_id in self.state.game_exclusions.get(puzzle_id, []):
            return [reply("triad.result", {"success": False, "reason": "Game Master vás z této týmové minihry dočasně vyřadil."}, message), self._state_message()]
        checkpoint_id = str(puzzle.get("checkpoint_id", "")); checkpoint = self.state.checkpoint_states.get(checkpoint_id)
        if not self._uses_component(puzzle, "triad") or not checkpoint or checkpoint.get("status") != "found": return [reply("triad.result", {"success": False, "reason": "Pole není aktivní."}, message)]
        try:
            result = place_triad(self._triad_state(puzzle_id, puzzle.get("game", {})), puzzle.get("game", {}), int(message.payload.get("row", -1)), int(message.payload.get("column", -1)), str(message.payload.get("symbol", "")), self._now())
        except (ValueError, TypeError) as error: return [reply("triad.result", {"success": False, "reason": str(error)}, message), self._state_message()]
        responses = [reply("triad.result", result, message)]
        result["team_complete"] = self._team_conditions_complete(puzzle_id, "triad")
        if result["game_complete"]:
            results = self.state.game_results.setdefault(puzzle_id, {})
            if self._current_player_id not in results:
                game = self._triad_state(puzzle_id, puzzle.get("game", {}))
                elapsed = max(0, int((self._now() - datetime.fromisoformat(game["started_at"])).total_seconds()))
                individual_delta = int(puzzle.get("game", {}).get("individual_completion_bonus", 20))
                results[self._current_player_id] = {"elapsed_seconds": elapsed, "score_delta": individual_delta,
                    "conditions": sorted(self._condition_set(puzzle_id, "triad", game))}
                self.state.score += individual_delta
                responses.append(reply("score.update", {"score": self.state.score, "delta": individual_delta,
                    "bonus": individual_delta, "penalty": 0, "reason": "triad_individual"}, message))
        if self._component_result_complete(puzzle, result):
            checkpoint["status"] = "solved"; checkpoint["solved_at"] = self._now().isoformat(); self._apply_checkpoint_rewards(self.scenario.data.get("checkpoints", {}).get(checkpoint_id, {}))
            bonus = int(puzzle.get("game", {}).get("team_completion_bonus", 60)) if self._team_mode == "team" else 0; self.state.score += bonus
            result["team_summary"] = self._team_game_progress(puzzle_id, "triad")
            responses.extend([reply("score.update", {"score": self.state.score, "delta": bonus, "bonus": bonus, "penalty": 0, "reason": "triad"}, message), reply("puzzle.result", {"correct": True, "puzzle_id": puzzle_id}, message), reply("bot.message", puzzle.get("success_message", {}), message)])
            navigation = self._navigation_message(checkpoint_id, message)
            if navigation: responses.append(navigation)
        responses.append(self._state_message()); return responses

    async def _handle_triad_reset(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")); puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id, {})
        if not self._uses_component(puzzle, "triad"): return [reply("triad.result", {"success": False, "reason": "Neznámé pole."}, message)]
        reset_triad(puzzle.get("game", {}), self._triad_state(puzzle_id, puzzle.get("game", {})), self._now())
        return [reply("triad.result", {"success": True, "reset": True}, message), self._state_message()]

    def _active_sokoban_id(self) -> str | None:
        for puzzle_id, puzzle in self.scenario.data.get("puzzles", {}).items():
            if not self._uses_component(puzzle, "sokoban"):
                continue
            checkpoint = self.state.checkpoint_states.get(str(puzzle.get("checkpoint_id", "")), {})
            if checkpoint.get("status") == "found":
                return puzzle_id
        return None

    def _sokoban_state(self, puzzle_id: str, config: dict[str, Any]) -> dict[str, Any]:
        game = self.state.sokoban_games.get(puzzle_id)
        if (
            not isinstance(game, dict)
            or not isinstance(game.get("boxes"), list)
            or not game.get("player")
            or not game.get("level_id")
            or not game.get("deadline_at")
        ):
            game = new_sokoban(config, self._now())
            self.state.sokoban_games[puzzle_id] = game
        return game

    def _active_sokoban(self, puzzle_id: str) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
        puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id)
        if puzzle is None or not self._uses_component(puzzle, "sokoban"):
            raise ValueError("Neznámá sokobanová úloha.")
        checkpoint_state = self.state.checkpoint_states.get(str(puzzle.get("checkpoint_id", "")))
        if checkpoint_state is None:
            raise ValueError("Energetická mřížka zatím nebyla nalezena.")
        if checkpoint_state.get("status") == "solved":
            raise ValueError("Energetická mřížka už byla stabilizovaná.")
        return puzzle, checkpoint_state, self._sokoban_state(puzzle_id, puzzle.get("game", {}))

    async def _handle_sokoban_command(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")).strip()
        commands = message.payload.get("commands", [])
        if not isinstance(commands, list):
            return [reply("sokoban.result", {"success": False, "reason": "Neplatná sekvence."}, message)]
        return await self._execute_sokoban_commands(puzzle_id, [str(command) for command in commands], message)

    async def _execute_sokoban_commands(self, puzzle_id: str, commands: list[str], message: Message) -> list[Message]:
        try:
            puzzle, checkpoint_state, game = self._active_sokoban(puzzle_id)
            client_id = str(message.payload.get("_client_id", "")).strip()
            existing_speakers = list(game.setdefault("level_speakers", []))
            speaker_warning = bool(client_id and existing_speakers and client_id not in existing_speakers)
            if client_id and client_id not in existing_speakers:
                game["level_speakers"].append(client_id)
            result = execute_sokoban(game, puzzle.get("game", {}), commands, now=self._now())
        except ValueError as error:
            return [reply("sokoban.result", {"success": False, "reason": str(error)}, message), self._state_message()]

        responses = [reply("sokoban.result", {"success": True, "speaker_warning": speaker_warning, **result}, message)]
        if speaker_warning:
            responses.append(reply("bot.message", {
                "text": self._feedback_text(puzzle, "speaker_warning"),
                "mood": "tense",
                "channel": self._feedback_channel(puzzle),
                "suppress_unread": True,
            }, message))
        if result["blocked"]:
            text = self._feedback_text(puzzle, "summary_blocked", result)
        else:
            text = self._feedback_text(puzzle, "summary_success", result)
        if result["level_complete"] and not result["game_complete"]:
            text += self._feedback_text(puzzle, "level_complete")
        responses.append(reply("bot.message", {"text": text, "mood": "focused", "channel": self._feedback_channel(puzzle), "suppress_unread": True}, message))
        score_delta = int(result.get("score_delta", 0))
        if score_delta:
            self.state.score += score_delta
            responses.append(reply("score.update", {
                "score": self.state.score,
                "delta": score_delta,
                "bonus": score_delta,
                "penalty": 0,
                "reason": "sokoban_level",
                "level_id": result.get("completed_level_id"),
            }, message))
        if self._component_result_complete(puzzle, result):
            now = self._now().isoformat()
            checkpoint_state["status"] = "solved"
            checkpoint_state["solved_at"] = now
            checkpoint = self.scenario.data.get("checkpoints", {}).get(puzzle.get("checkpoint_id"), {})
            self._apply_checkpoint_rewards(checkpoint)
            responses.extend([
                reply("puzzle.result", {"correct": True, "puzzle_id": puzzle_id}, message),
                reply("bot.message", puzzle.get("success_message", {}), message),
            ])
            navigation = self._navigation_message(str(puzzle.get("checkpoint_id", "")), message)
            if navigation: responses.append(navigation)
        responses.append(self._state_message())
        return responses

    async def _handle_sokoban_undo(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")).strip()
        try:
            puzzle, _, game = self._active_sokoban(puzzle_id)
            changed = undo_sokoban(game)
        except ValueError as error:
            return [reply("sokoban.result", {"success": False, "reason": str(error)}, message), self._state_message()]
        text = self._feedback_text(puzzle, "undo") if changed else self._feedback_text(puzzle, "undo_empty")
        return [
            reply("sokoban.result", {"success": changed, "undo": changed, "reason": "" if changed else text}, message),
            reply("bot.message", {"text": text, "mood": "focused", "channel": self._feedback_channel(puzzle)}, message),
            self._state_message(),
        ]

    async def _handle_sokoban_reset(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")).strip()
        try:
            puzzle, _, game = self._active_sokoban(puzzle_id)
            reset_sokoban(puzzle.get("game", {}), game, self._now())
        except ValueError as error:
            return [reply("sokoban.result", {"success": False, "reason": str(error)}, message), self._state_message()]
        return [
            reply("sokoban.result", {"success": True, "reset": True}, message),
            reply("bot.message", {"text": self._feedback_text(puzzle, "reset"), "mood": "alert", "channel": self._feedback_channel(puzzle)}, message),
            self._state_message(),
        ]

    async def _handle_cipher_tool_unlock(self, message: Message) -> list[Message]:
        tool_id = str(message.payload.get("tool_id", "")).strip()
        tool = self.scenario.data.get("cipher_tools", {}).get(tool_id)
        if tool is None:
            return [reply("cipher_tool.result", {"success": False, "reason": "Neznámá pomůcka."}, message)]

        if tool_id in self.state.unlocked_cipher_tools:
            return [reply("cipher_tool.result", {"success": True, "tool_id": tool_id, "charged": 0}, message), self._state_message()]

        cost = max(0, int(tool.get("unlock_cost", 0)))
        if self.state.score < cost:
            return [reply("cipher_tool.result", {"success": False, "reason": "Nedostatek bodů."}, message)]

        self.state.score -= cost
        self.state.unlocked_cipher_tools.add(tool_id)
        self.state.paid_cipher_tools.add(tool_id)
        return [
            reply("cipher_tool.result", {"success": True, "tool_id": tool_id, "charged": cost}, message),
            reply("score.update", {"score": self.state.score, "penalty": cost, "reason": "cipher_tool"}, message),
            self._state_message(),
        ]

    async def _handle_arg_verify(self, message: Message) -> list[Message]:
        discovery_id = str(message.payload.get("discovery_id", "")).strip()
        if discovery_id not in self.state.unlocked_discoveries:
            return [reply("arg.result", {"verified": False, "reason": "Discovery is not unlocked."}, message)]

        self.state.flags[f"verified.{discovery_id}"] = True
        
        msg_template = self.scenario.data.get("global_events", {}).get("arg_verified", {}).copy()
        msg_template["text"] = msg_template.get("text", "").replace("{discovery_id}", discovery_id)
        
        return [
            reply("arg.result", {"verified": True, "discovery_id": discovery_id}, message),
            reply("bot.message", msg_template, message),
            self._state_message(),
        ]

    async def _handle_camera_frame(self, message: Message) -> list[Message]:
        return [
            reply(
                "bot.message",
                {
                    "text": "Snimek prijat. V dalsim kroku ho posleme do vizualni analyzy.",
                    "mood": "focused",
                },
                message,
            )
        ]

    async def _handle_room_unlock(self, message: Message) -> list[Message]:
        pin = str(message.payload.get("pin", "")).strip()
        
        # Vyhledání PINu ve scénáři
        rooms_data = self.scenario.data.get("rooms", {})
        for room_id, r_data in rooms_data.items():
            if r_data.get("pin") == pin:
                missing_checkpoints = [
                    checkpoint_id
                    for checkpoint_id in r_data.get("requires_checkpoints", [])
                    if self.state.checkpoint_states.get(checkpoint_id, {}).get("status") != "solved"
                ]
                if missing_checkpoints:
                    return [
                        reply("room.unlock_result", {
                            "success": False,
                            "reason": "missing_checkpoints",
                            "missing": missing_checkpoints,
                        }, message),
                        reply("bot.message", {
                            "text": "PIN je správný, ale nejsou splněny předpoklady tohoto panelu.",
                            "mood": "error",
                            "channel": "general",
                        }, message),
                        self._state_message(),
                    ]
                self.state.flags[f"room_{room_id}_unlocked"] = True
                responses = [reply("room.unlock_result", {"success": True}, message)]
                for msg in r_data.get("success_messages", []):
                    responses.append(reply("bot.message", msg, message))
                responses.append(self._state_message())
                return responses
                
        # Pokud PIN není nalezen
        fail_msg = self.scenario.data.get("room_defaults", {}).get("fail_message", {}).copy()
        fail_msg["text"] = fail_msg.get("text", "").replace("{pin}", pin)
        
        return [
            reply("room.unlock_result", {"success": False}, message),
            reply("bot.message", fail_msg, message),
            self._state_message(),
        ]

    async def _handle_room_hint(self, message: Message) -> list[Message]:
        room_id = str(message.payload.get("room_id", "")).strip()
        room = self.scenario.get_room_data(room_id)
        if not room:
            return [reply("error", {"message": "Neznámý přístupový panel."}, message)]
        missing = [checkpoint_id for checkpoint_id in room.get("requires_checkpoints", []) if self.state.checkpoint_states.get(checkpoint_id, {}).get("status") != "solved"]
        if missing:
            return [reply("bot.message", {"text": "Nápověda k panelu je uzamčena do splnění jeho předpokladů.", "mood": "error", "channel": "general"}, message)]
        try:
            requested_index = int(message.payload.get("hint_index", self.state.hints_used.get(f"room_{room_id}", 0)))
        except (TypeError, ValueError):
            return [reply("error", {"message": "Neplatný stupeň nápovědy."}, message)]
        return self._provide_hint_list(f"room_{room_id}", room.get("hints", []), message, requested_index)

    async def _handle_finale_activate(self, message: Message) -> list[Message]:
        puzzle_id = str(message.payload.get("puzzle_id", "")).strip()
        puzzle = self.scenario.data.get("puzzles", {}).get(puzzle_id)
        if not puzzle or not self._uses_component(puzzle, "finale"):
            return [reply("finale.result", {"success": False, "reason": "Neznámý finální terminál."}, message)]
        checkpoint_id = str(puzzle.get("checkpoint_id", ""))
        checkpoint_state = self.state.checkpoint_states.get(checkpoint_id)
        if not checkpoint_state:
            return [reply("finale.result", {"success": False, "reason": "Finální terminál zatím nebyl nalezen."}, message)]
        if checkpoint_state.get("status") == "solved" or self.state.flags.get("game_completed"):
            return [reply("finale.result", {"success": True, "already_complete": True, "score": self.state.score}, message), self._state_message()]

        missing_checkpoints = [
            item for item in puzzle.get("requires_checkpoints", [])
            if self.state.checkpoint_states.get(str(item), {}).get("status") != "solved"
        ]
        missing_inventory = [item for item in puzzle.get("requires_inventory", []) if item not in self.state.inventory]
        missing_flags = [item for item in puzzle.get("requires_flags", []) if not self.state.flags.get(str(item))]
        if missing_checkpoints or missing_inventory or missing_flags:
            return [
                reply("finale.result", {
                    "success": False,
                    "reason": "Nejsou splněny podmínky finále. Chybí požadovaná stanoviště, předměty nebo potvrzení.",
                    "missing_checkpoints": missing_checkpoints,
                    "missing_inventory": missing_inventory,
                    "missing_flags": missing_flags,
                }, message),
                self._state_message(),
            ]

        def normalized(value: Any) -> str:
            return "".join(str(value).upper().split()).replace(":", "").replace("-", "")

        year = normalized(message.payload.get("year", ""))
        time_value = normalized(message.payload.get("time", ""))
        modules = message.payload.get("modules", [])
        if not isinstance(modules, list):
            modules = []
        submitted_modules = [normalized(item) for item in modules]
        expected_modules = [normalized(item) for item in puzzle.get("module_order", [])]
        self.state.puzzle_attempts[puzzle_id] = self.state.puzzle_attempts.get(puzzle_id, 0) + 1
        if year != normalized(puzzle.get("year")) or time_value != normalized(puzzle.get("time")) or submitted_modules != expected_modules:
            return [
                reply("finale.result", {"success": False, "reason": "Zadané hodnoty nebo pořadí modulů nesouhlasí.", "attempts": self.state.puzzle_attempts[puzzle_id]}, message),
                reply("bot.message", puzzle.get("failure_message", {}), message),
                self._state_message(),
            ]

        now = self._now().isoformat()
        checkpoint_state.update({"status": "solved", "solved_at": now})
        self._apply_checkpoint_rewards(self.scenario.data.get("checkpoints", {}).get(checkpoint_id, {}))
        self.state.phase = str(puzzle.get("completion_phase", self.scenario.data.get("phase_engine", {}).get("completion_phase", "complete")))
        self.state.flags.update({"game_completed": True, "completed_at": now})
        thresholds = puzzle.get("rating_thresholds", {})
        rating = next((label for minimum, label in sorted(((int(score), label) for score, label in thresholds.items()), reverse=True) if self.state.score >= minimum), "STABILIZOVÁNO")
        self.state.flags["final_rating"] = rating
        responses = [reply("finale.result", {
            "success": True,
            "score": self.state.score,
            "rating": rating,
            "countdown_seconds": int(puzzle.get("countdown_seconds", 10)),
        }, message)]
        responses.extend(reply("bot.message", item, message) for item in puzzle.get("success_messages", []))
        responses.extend([
            Message("effect.trigger", {"effect": "finale", "intensity": 1, "duration_ms": int(puzzle.get("countdown_seconds", 10)) * 1000}),
            reply("game.complete", {"score": self.state.score, "rating": rating, "completed_at": now}, message),
            self._state_message(),
        ])
        return responses

    async def _handle_unknown(self, message: Message) -> list[Message]:
        return [reply("error", {"message": f"Unsupported message type: {message.type}"}, message)]


    def _activate_automatic_checkpoints(self) -> None:
        for node_id, checkpoint in self.scenario.data.get("checkpoints", {}).items():
            if checkpoint.get("activation") == "automatic" and node_id not in self.state.checkpoint_states and all(self.state.checkpoint_states.get(required, {}).get("status") == "solved" for required in checkpoint.get("requires", [])):
                self.state.checkpoint_states[node_id] = {"status": "found", "found_at": self._now().isoformat()}

    def _handle_checkpoint_position(self, message: Message) -> list[Message]:
        world = self.scenario.data.get("world", {})
        presence = self.state.flags.setdefault("_geo_presence", {})
        now = self._now().timestamp() * 1000
        lat, lon, accuracy = (message.payload.get(key) for key in ("lat", "lon", "accuracy"))
        timestamp = message.payload.get("timestamp", now)
        rules = world.get("position_unlock", {})
        valid = all(isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value) for value in (lat, lon, accuracy, timestamp))
        if not valid or abs(lat) > 90 or abs(lon) > 180 or accuracy < 0 or accuracy > rules.get("accuracy_required_m", 35) or timestamp <= self.state.flags.get("_geo_last_timestamp", 0) or timestamp > now + 1000 or now - timestamp > 15000:
            presence.clear()
            return [reply("geo.result", {"accepted": False, "reason": "Poloha je nepřesná, neplatná nebo zastaralá."}, message)]
        self.state.flags["_geo_last_timestamp"] = timestamp
        if self.scenario.data.get("publication_status") == "draft":
            return [reply("geo.result", {"accepted": False, "reason": "Hra zatím není publikovaná."}, message)]
        responses = []
        for point in world.get("checkpoints", []):
            node_id = point["node_id"]
            checkpoint = self.scenario.data["checkpoints"].get(node_id, {})
            if checkpoint.get("activation") != "position" or node_id in self.state.checkpoint_states:
                continue
            a = math.sin(math.radians(point["lat"] - lat) / 2) ** 2 + math.cos(math.radians(lat)) * math.cos(math.radians(point["lat"])) * math.sin(math.radians(point["lon"] - lon) / 2) ** 2
            distance = 6371000 * 2 * math.asin(math.sqrt(min(1, a)))
            if distance > point["radius_m"] or any(self.state.checkpoint_states.get(required, {}).get("status") != "solved" for required in checkpoint.get("requires", [])):
                presence.pop(node_id, None)
                continue
            old = presence.get(node_id)
            first = old["first"] if old and timestamp - old["last"] <= 15000 else timestamp
            presence[node_id] = {"first": first, "last": timestamp}
            if timestamp - first < rules.get("dwell_seconds", 0) * 1000:
                continue
            self.state.checkpoint_states[node_id] = {"status": "found", "found_at": self._now().isoformat()}
            presence.pop(node_id, None)
            responses.append(reply("geo.result", {"accepted": True, "checkpoint_id": node_id}, message))
        if not responses:
            responses.append(reply("geo.result", {"accepted": False, "reason": "Přibliž se ke stanovišti a vyčkej na potvrzení polohy."}, message))
        responses.append(self._state_message())
        return responses


    @staticmethod
    def _feedback_channel(puzzle: dict[str, Any]) -> str:
        return str(puzzle.get("feedback", {}).get("channel", "general"))

    @staticmethod
    def _feedback_text(puzzle: dict[str, Any], key: str, values: dict[str, Any] | None = None) -> str:
        text = str(puzzle.get("feedback", {}).get("messages", {}).get(key, ""))
        for name, value in (values or {}).items():
            text = text.replace("{" + name + "}", str(value))
        return text
