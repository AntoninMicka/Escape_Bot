import { DurableObject } from "cloudflare:workers";
import QRCode from "qrcode";
import { isolatedFanout } from "./isolated-fanout";
export { EventCoordinator } from "./event-coordinator";
import {
  EVENT_ID_PATTERN,
  eventStartAvailability,
  type EventCoordinator,
  type EventSnapshot,
} from "./event-coordinator";
import {
  applyAdminCheckpointTransition,
  applyAdminGameReset,
  applyAdminGamePlayerAction,
  applyScenarioCommand,
  buildScenarioProgress,
  finalizeCompletedScore,
  presentGameState,
  startScenario,
  transferPlayerIdentity,
  type GameStateDocument,
  type RuntimeActor,
  type ScenarioDocument,
} from "./scenario-runtime";

interface Env {
  APP_ENV: string;
  ADMIN_TOKEN?: string;
  GAME_DURATION_MINUTES?: string;
  DEADLINE_PENALTY?: string;
  ASSETS: Fetcher;
  GAME_SESSIONS: DurableObjectNamespace<GameSession>;
  EVENTS: DurableObjectNamespace<EventCoordinator>;
}

const ADMIN_CAPABILITIES = {
  actions: [
    "managed_team_create",
    "managed_start",
    "managed_start_override",
    "event_runtime",
    "leaderboard_finalize",
    "event_settings",
    "score_adjustment",
    "session_extend",
    "session_end",
    "support_message",
    "checkpoint",
    "scenario_play_modes",
    "scenario_availability",
    "terminal_catalog",
    "terminal_reservation",
    "terminal_release",
    "spectate",
    "game_reset",
    "game_player",
    "team_finalize",
    "player_recovery",
    "team_delete",
  ],
  http_actions: [
    "managed_team_create",
    "managed_start",
    "managed_start_override",
    "event_runtime",
    "leaderboard_finalize",
    "event_settings",
    "score_adjustment",
    "session_extend",
    "session_end",
    "support_message",
    "checkpoint",
    "scenario_play_modes",
    "scenario_availability",
    "terminal_catalog",
    "terminal_reservation",
    "terminal_release",
    "spectate",
    "game_reset",
    "game_player",
    "team_finalize",
    "player_recovery",
    "team_delete",
  ],
  checkpoint_states: ["found", "solved"],
  game_reset_adapters: ["line_game", "mine_karel", "triad", "sokoban"],
  game_player_actions: ["exclude", "include", "reset"],
  terminal_reservation: true,
  scenario_play_modes: true,
  scenario_availability: true,
  terminal_catalog: true,
  terminal_assignment: false,
  terminal_release: true,
} as const;

const ADMIN_RESOLUTION_PRESETS = {
  technical: { label: "Technická chyba / uznat bez postihu", penalty: 0 },
  minor_help: { label: "Drobná pomoc Game Mastera", penalty: 20 },
  minigame_skip: { label: "Přeskočení minihry", penalty: 50 },
  cipher_solved: { label: "Šifra vyřešená Game Masterem", penalty: 75 },
} as const;

interface SocketAttachment {
  clientId: string;
  connectedAt: string;
  role: "bootstrap" | "session" | "terminal_waiting" | "terminal";
  terminalId?: string;
  terminalLabel?: string;
}

interface ProtocolMessage {
  type: string;
  payload?: Record<string, unknown>;
  request_id?: string;
  operation_id?: string;
}

interface LobbyPlayer {
  id: string;
  name: string;
  joinedAt: string;
  recoveredAt?: string;
  leftAt?: string;
}

interface LobbySnapshot {
  mode: "solo" | "team";
  creatorId: string;
  teamName: string;
  joinCode: string | null;
  started: boolean;
  lobbyType: string;
  scenarioId: string;
  eventId: string;
  players: Record<string, LobbyPlayer>;
  maxPlayers: number;
  appliedScoreAdjustment: number;
}

interface SessionSnapshot {
  schemaVersion: 4;
  sessionId: string;
  revision: number;
  lobby: LobbySnapshot;
  chatHistory: Array<Record<string, unknown>>;
  gameState: GameStateDocument;
  scenarioProgress: Record<string, unknown>;
  operationReceipts: Record<string, ProtocolMessage[]>;
  identityRecoveryReceipts: Record<string, Record<string, unknown>>;
  deadlineAt: number | null;
  deadlineKind: "game" | "spike" | null;
  terminalReleaseAt: number | null;
  updatedAt: string;
}

interface RecoveryTokenRecord {
  sessionId: string;
  playerId: string;
  expiresAt: number;
}

interface TerminalDeviceRecord {
  id: string;
  label: string;
  status: "free" | "routing" | "attached";
  puzzleId: string;
  scenarioId: string;
  sessionId: string;
  controllerId: string;
  online: boolean;
  updatedAt: string;
}

interface TerminalPairingRecord {
  terminalId: string;
  expiresAt: number;
}

interface TerminalRouteRecord {
  terminalId: string;
  sessionId: string;
  controllerId: string;
  puzzleId: string;
  scenarioId: string;
  expiresAt: number;
}

interface StartClaimRecord {
  gameId: string;
  claimedAt: string;
  expiresAt: string;
}

interface StartQueueRecord {
  sessionId: string;
  gameId: string;
  teamName: string;
  queuedAt: string;
}

interface DirectorySnapshot {
  schemaVersion: 8;
  activeEventId: string;
  joinCodes: Record<string, string>;
  teamKeys: Record<string, string>;
  creatorKeys: Record<string, string>;
  recoveryTokens: Record<string, RecoveryTokenRecord>;
  terminalDevices: Record<string, TerminalDeviceRecord>;
  terminalPairings: Record<string, TerminalPairingRecord>;
  terminalRoutes: Record<string, TerminalRouteRecord>;
  startClaims: Record<string, StartClaimRecord>;
  lastGameStarts: Record<string, string>;
  startQueue: Record<string, StartQueueRecord>;
  puzzlePlayModes: Record<string, "phones" | "supplemental" | "exclusive">;
  disabledGameIds: string[];
  adminOperationReceipts: Record<string, Record<string, unknown>>;
  adminAudit: Array<Record<string, unknown>>;
}

interface RuntimeGame {
  id: string;
  title: string;
  template_id: string;
  template_version: string;
  realization_version: string;
  modes: string[];
  lobby_types: string[];
  presentation?: Record<string, any>;
  components?: Record<string, any>;
  offline_engine?: "disabled" | "optional" | "required";
}

const SNAPSHOT_KEY = "session-snapshot";
const DIRECTORY_KEY = "lobby-directory";
const DIRECTORY_OBJECT_NAME = "__escape_bot_lobby_directory__";
const SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
const CLIENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const JOIN_CODE_PATTERN = /^[A-F0-9]{8}$/;
const TERMINAL_CODE_PATTERN = /^[A-F0-9]{16}$/;

function json(data: unknown, status = 200): Response {
  const response = Response.json(data, { status });
  response.headers.set("Cache-Control", "no-store");
  response.headers.set("Permissions-Policy", "camera=(self), geolocation=(self), microphone=()");
  response.headers.set("Referrer-Policy", "same-origin");
  response.headers.set("X-Content-Type-Options", "nosniff");
  return response;
}

function protocolMessage(
  type: string,
  payload: Record<string, unknown>,
  requestId?: string,
  operationId?: string,
): string {
  return JSON.stringify({
    type,
    payload,
    ...(requestId ? { request_id: requestId } : {}),
    ...(operationId ? { operation_id: operationId } : {}),
  });
}

function defaultSnapshot(sessionId = ""): SessionSnapshot {
  return {
    schemaVersion: 4,
    sessionId,
    revision: 0,
    lobby: {
      mode: "team",
      creatorId: "",
      teamName: "",
      joinCode: null,
      started: false,
      lobbyType: "on_site_qr",
      scenarioId: "",
      eventId: "",
      players: {},
      maxPlayers: 0,
      appliedScoreAdjustment: 0,
    },
    chatHistory: [],
    gameState: { phase: "lobby", score: 0, flags: {} },
    scenarioProgress: { completed: [], available: [] },
    operationReceipts: {},
    identityRecoveryReceipts: {},
    deadlineAt: null,
    deadlineKind: null,
    terminalReleaseAt: null,
    updatedAt: new Date(0).toISOString(),
  };
}

function normalizeSnapshot(
  stored: SessionSnapshot | (Omit<SessionSnapshot, "schemaVersion" | "lobby"> & {
    schemaVersion?: number;
    lobby?: Partial<LobbySnapshot>;
  }) | undefined,
): SessionSnapshot {
  const fallback = defaultSnapshot(stored?.sessionId ?? "");
  if (!stored) return fallback;
  return {
    ...fallback,
    ...stored,
    schemaVersion: 4,
    lobby: { ...fallback.lobby, ...stored.lobby },
    gameState: { ...fallback.gameState, ...stored.gameState },
    scenarioProgress: { ...fallback.scenarioProgress, ...stored.scenarioProgress },
  };
}

function defaultDirectory(): DirectorySnapshot {
  return {
    schemaVersion: 8,
    activeEventId: "",
    joinCodes: {},
    teamKeys: {},
    creatorKeys: {},
    recoveryTokens: {},
    terminalDevices: {},
    terminalPairings: {},
    terminalRoutes: {},
    startClaims: {},
    lastGameStarts: {},
    startQueue: {},
    puzzlePlayModes: {},
    disabledGameIds: [],
    adminOperationReceipts: {},
    adminAudit: [],
  };
}

function normalizeDirectory(stored: Partial<DirectorySnapshot> | undefined): DirectorySnapshot {
  const fallback = defaultDirectory();
  if (!stored) return fallback;
  const merged = { ...fallback, ...stored, schemaVersion: 8 } as DirectorySnapshot;
  merged.terminalDevices = Object.fromEntries(Object.entries(merged.terminalDevices).map(([id, device]) => [id, {
    ...device,
    scenarioId: String(device.scenarioId || ""),
  }]));
  return merged;
}

function cleanText(value: unknown, maximum: number): string {
  return String(value ?? "").trim().replace(/\s+/g, " ").slice(0, maximum);
}

function objectRecord(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, any>
    : {};
}

function scenarioPuzzleKey(scenarioId: string, puzzleId: string): string {
  return `${scenarioId}::${puzzleId}`;
}

function normalizedTeamKey(lobbyType: string, scenarioId: string, teamName: string): string {
  return `${lobbyType}\u0000${scenarioId}\u0000${teamName.normalize("NFKC").toLocaleLowerCase("cs-CZ")}`;
}

function teamSizeAdjustment(mode: "solo" | "team", maximumPlayers: number): number {
  if (mode === "solo") return 20;
  if (maximumPlayers < 3) return (3 - maximumPlayers) * 10;
  if (maximumPlayers > 3) return -(maximumPlayers - 3) * 30;
  return 0;
}

function boundedInteger(value: unknown, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : fallback;
}

async function equalSecret(left: string, right: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [leftHash, rightHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(left)),
    crypto.subtle.digest("SHA-256", encoder.encode(right)),
  ]);
  const leftBytes = new Uint8Array(leftHash);
  const rightBytes = new Uint8Array(rightHash);
  let difference = leftBytes.length ^ rightBytes.length;
  for (let index = 0; index < leftBytes.length; index += 1) {
    difference |= leftBytes[index] ^ (rightBytes[index] ?? 0);
  }
  return difference === 0;
}

async function secretDigest(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function randomRecoveryToken(): string {
  return [...crypto.getRandomValues(new Uint8Array(8))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
}

function terminalPuzzleAvailable(
  scenario: ScenarioDocument,
  state: GameStateDocument,
  puzzleId: string,
): boolean {
  const flags = objectRecord(state.flags);
  if (flags.game_completed || flags.administratively_ended) return false;
  const puzzle = objectRecord(objectRecord(scenario.puzzles)[puzzleId]);
  const terminal = objectRecord(puzzle.terminal);
  const checkpointId = String(puzzle.checkpoint_id || "");
  const checkpoint = objectRecord(objectRecord(scenario.checkpoints)[checkpointId]);
  const checkpointState = objectRecord(objectRecord(state.checkpoint_states)[checkpointId]);
  if (!checkpointId || !Object.keys(checkpoint).length || String(terminal.mode || "phones") === "phones") return false;
  if (checkpointState.status === "solved") return false;
  if (checkpointState.status === "found") return true;
  if (checkpoint.requires_phase && String(state.phase || "") !== String(checkpoint.requires_phase)) return false;
  return (Array.isArray(checkpoint.requires) ? checkpoint.requires : []).every(
    (required) => objectRecord(objectRecord(state.checkpoint_states)[String(required)]).status === "solved",
  );
}

async function authorizeAdmin(request: Request, env: Env): Promise<Response | null> {
  const configured = String(env.ADMIN_TOKEN || "");
  if (!configured) return json({ error: "admin_disabled" }, 503);
  const authorization = request.headers.get("Authorization") || "";
  const supplied = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!supplied || !(await equalSecret(supplied, configured))) {
    return json({ error: "unauthorized" }, 401);
  }
  return null;
}

function randomJoinCode(): string {
  const values = crypto.getRandomValues(new Uint8Array(4));
  return [...values].map((value) => value.toString(16).padStart(2, "0")).join("").toUpperCase();
}

const PRODUCTION_CANONICAL_HOST = "escape.proofofidea.cz";
const PRODUCTION_ALIAS_HOSTS = new Set(["escape.antoninmicka.cz", "escape.tonymicka.cz"]);

export function productionCanonicalRedirect(request: Request, appEnvironment: string): Response | null {
  const url = new URL(request.url);
  if (appEnvironment !== "production" || !PRODUCTION_ALIAS_HOSTS.has(url.hostname)) return null;
  url.hostname = PRODUCTION_CANONICAL_HOST;
  url.protocol = "https:";
  url.port = "";
  return Response.redirect(url.toString(), 308);
}

export class GameSession extends DurableObject<Env> {
  private snapshot: SessionSnapshot = defaultSnapshot();
  private readonly runtimeEnv: Env;
  private directoryQueue: Promise<void> = Promise.resolve();
  private stateQueue: Promise<void> = Promise.resolve();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.runtimeEnv = env;
    ctx.blockConcurrencyWhile(async () => {
      this.snapshot = normalizeSnapshot(await ctx.storage.get<SessionSnapshot>(SNAPSHOT_KEY));
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/internal/admin/overview" && request.method === "GET") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      return this.adminOverview();
    }
    if (url.pathname === "/internal/admin/snapshot" && request.method === "GET") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      return this.adminSessionSnapshot();
    }
    if (url.pathname === "/internal/admin/active-event" && new Set(["GET", "PUT", "DELETE"]).has(request.method)) {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      if (request.method === "GET") {
        try {
          const event = await this.loadActiveEvent(true);
          return json({ active_event_id: event?.id ?? "", event: event ?? {} });
        } catch {
          return json({ error: "active_event_unavailable" }, 503);
        }
      }
      const payload = request.method === "PUT"
        ? await request.json<Record<string, unknown>>()
        : {};
      return this.serializeDirectory(() => this.setActiveEvent(
        request.method === "DELETE" ? "" : cleanText(payload.event_id, 64),
      ));
    }
    if (url.pathname === "/internal/admin/event-runtime" && request.method === "PATCH") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.updateActiveEventRuntime(payload));
    }
    if (url.pathname === "/internal/admin/scenario-play-modes" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.updateScenarioPlayModes(payload));
    }
    if (url.pathname === "/internal/admin/terminal-catalog" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.updateTerminalCatalog(payload));
    }
    if (url.pathname === "/internal/runtime/scenario-play-modes" && request.method === "GET") {
      if (request.headers.get("X-EscapeBot-Internal-Directory") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
      return json({ modes: directory.puzzlePlayModes });
    }
    if (url.pathname === "/internal/admin/managed-start" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.startManagedSession(payload));
    }
    if (url.pathname === "/internal/admin/managed-create" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.createManagedSession(payload));
    }
    if (url.pathname === "/internal/admin/team-delete" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.deleteManagedSession(payload));
    }
    if (url.pathname === "/internal/event/start-claim" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Session") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.claimEventStart(payload));
    }
    if (url.pathname === "/internal/event/start-release" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Session") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.releaseEventStart(payload));
    }
    if (url.pathname === "/internal/event/start-queue" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Session") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.updateEventStartQueue(payload));
    }
    if (url.pathname === "/internal/lobby/member-left" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Session") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.recordDirectoryMemberLeft(payload));
    }
    if (url.pathname === "/internal/event/runtime-settings" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Directory") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      const incomingEvent = objectRecord(payload.event);
      const incomingEventId = cleanText(incomingEvent.id, 64);
      const flags = objectRecord(this.snapshot.gameState.flags);
      if (!this.snapshot.lobby.eventId && EVENT_ID_PATTERN.test(incomingEventId) && !flags.result_score_finalized_at) {
        this.snapshot.lobby.eventId = incomingEventId;
        this.snapshot.updatedAt = new Date().toISOString();
        await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
      }
      this.broadcast("runtime.settings", payload);
      if (payload.puzzle_play_modes && this.snapshot.lobby.started) {
        const scenario = await this.loadScenario(this.snapshot.lobby.scenarioId);
        await this.broadcastGameState(scenario);
      }
      return json({ success: true });
    }
    if (url.pathname === "/internal/lobby/auto-start" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Directory") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.autoStartLobby(payload));
    }
    if (url.pathname === "/internal/admin/player-recovery" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.createPlayerRecovery(payload));
    }
    if (url.pathname === "/internal/admin/player-recovery/validate" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.validatePlayerRecovery(payload);
    }
    if (url.pathname === "/internal/admin/terminal-reserve" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.reserveTerminal(payload));
    }
    if (url.pathname === "/internal/admin/terminal-release" && request.method === "POST") {
      const payload = await request.json<Record<string, unknown>>();
      if (request.headers.get("X-EscapeBot-Internal-Terminal") === "1") {
        await this.serializeState(() => this.releaseTerminalById(
          cleanText(payload.terminal_id, 128),
          "Terminál odpojil Game Master.",
          false,
        ));
        return json({ success: true });
      }
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") return json({ error: "not_found" }, 404);
      return this.serializeDirectory(() => this.releaseAdminTerminal(payload));
    }
    if (url.pathname === "/internal/admin/scenario-availability" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") return json({ error: "not_found" }, 404);
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.updateScenarioAvailability(payload));
    }
    if (url.pathname === "/internal/terminal/claim" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Terminal") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.claimTerminal(payload));
    }
    if (url.pathname === "/internal/terminal/consume-route" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Terminal") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.consumeTerminalRoute(payload));
    }
    if (url.pathname === "/internal/terminal/dispatch-route" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Terminal") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.dispatchTerminalRoute(payload));
    }
    if (url.pathname === "/internal/terminal/released" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Terminal") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeDirectory(() => this.markTerminalReleased(payload));
    }
    if (url.pathname === "/internal/terminal/release" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Terminal") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      await this.serializeState(() => this.releaseTerminalById(
        cleanText(payload.terminal_id, 128),
        "Terminál byl znovu zaregistrován.",
        false,
      ));
      return json({ success: true });
    }
    if (url.pathname === "/internal/terminal/available" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Terminal") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      if (!this.snapshot.lobby.started || objectRecord(this.snapshot.gameState.flags).game_completed) {
        return json({ available: false });
      }
      if (cleanText(payload.scenario_id, 64) !== this.snapshot.lobby.scenarioId) return json({ available: false });
      const scenario = await this.loadScenario(this.snapshot.lobby.scenarioId);
      return json({ available: terminalPuzzleAvailable(scenario, this.snapshot.gameState, cleanText(payload.puzzle_id, 128)) });
    }
    if (url.pathname === "/internal/lobby/recover" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Recovery") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.recoverLobbyPlayer(payload));
    }
    if (url.pathname === "/internal/admin/game-player" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.changeGamePlayer(payload));
    }
    if (url.pathname === "/internal/admin/checkpoint" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.changeAdminCheckpoint(payload));
    }
    if (url.pathname === "/internal/admin/game-reset" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.resetAdminGame(payload));
    }
    if (url.pathname === "/internal/admin/support" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.sendAdminSupportMessage(payload));
    }
    if (url.pathname === "/internal/admin/extend" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") return json({ error: "not_found" }, 404);
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.extendAdminSession(payload));
    }
    if (url.pathname === "/internal/admin/end" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") return json({ error: "not_found" }, 404);
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.endAdminSession(payload));
    }
    if (url.pathname === "/internal/admin/score-adjustment" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") return json({ error: "not_found" }, 404);
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.adjustAdminScore(payload));
    }
    if (url.pathname === "/internal/admin/spectate" && request.method === "GET") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      return this.adminSpectatorSnapshot(cleanText(url.searchParams.get("player_id"), 128));
    }
    if (url.pathname === "/internal/admin/operations" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.stopSessionOperations(payload));
    }
    if (url.pathname === "/internal/admin/finalize" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.finalizeSessionResult(payload));
    }
    if (url.pathname === "/internal/admin/delete" && request.method === "POST") {
      if (request.headers.get("X-EscapeBot-Internal-Admin") !== "1") {
        return json({ error: "not_found" }, 404);
      }
      return this.serializeState(() => this.deleteAdminSession());
    }
    if (url.pathname === "/internal/lobby/initialize" && request.method === "POST") {
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.initializeLobby(payload));
    }
    if (url.pathname === "/internal/lobby/join" && request.method === "POST") {
      const payload = await request.json<Record<string, unknown>>();
      return this.serializeState(() => this.joinLobby(payload));
    }
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "websocket_upgrade_required" }, 426);
    }

    let clientId = url.searchParams.get("client_id") ?? "";
    const bootstrap = request.headers.get("X-EscapeBot-Bootstrap") === "1";
    const sessionId = request.headers.get("X-EscapeBot-Session-Id") ?? "";
    const terminalId = cleanText(url.searchParams.get("terminal_id"), 128);
    const terminalToken = cleanText(url.searchParams.get("terminal_token"), 64).toUpperCase();
    let terminalRoute: Record<string, unknown> | null = null;
    if (!bootstrap && terminalId && terminalToken) {
      const response = await this.runtimeEnv.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/terminal/consume-route",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Terminal": "1" },
          body: JSON.stringify({ terminal_id: terminalId, session_id: sessionId, token: terminalToken }),
        },
      );
      terminalRoute = await response.json<Record<string, unknown>>();
      if (!response.ok) return json(terminalRoute, response.status);
      clientId = String(terminalRoute.controller_id || "");
    }
    if (!CLIENT_ID_PATTERN.test(clientId) || (!bootstrap && !SESSION_ID_PATTERN.test(sessionId))) {
      return json({ error: "invalid_session_or_client_id" }, 400);
    }
    if (!bootstrap && this.snapshot.sessionId && this.snapshot.sessionId !== sessionId) {
      return json({ error: "session_routing_mismatch" }, 409);
    }
    if (!bootstrap && !this.snapshot.sessionId) {
      this.snapshot = { ...this.snapshot, sessionId, updatedAt: new Date().toISOString() };
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    }

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    const attachment: SocketAttachment = {
      clientId,
      connectedAt: new Date().toISOString(),
      role: terminalRoute ? "terminal" : bootstrap ? "bootstrap" : "session",
      ...(terminalRoute ? {
        terminalId,
        terminalLabel: String(terminalRoute.terminal_label || terminalId),
      } : {}),
    };
    server.serializeAttachment(attachment);
    this.ctx.acceptWebSocket(server);
    server.send(
      protocolMessage("session.connected", {
        session_id: sessionId,
        client_id: clientId,
        revision: this.snapshot.revision,
        bootstrap,
      }),
    );
    if (bootstrap) await this.sendRuntimeSettings(server);
    if (terminalRoute) {
      await this.attachTerminal(server, attachment, String(terminalRoute.puzzle_id || ""));
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(socket: WebSocket, rawMessage: string | ArrayBuffer): Promise<void> {
    const attachment = socket.deserializeAttachment() as SocketAttachment | null;
    if (!attachment) {
      socket.close(1011, "Missing connection metadata");
      return;
    }

    let message: ProtocolMessage;
    try {
      const rawText =
        typeof rawMessage === "string" ? rawMessage : new TextDecoder().decode(rawMessage);
      message = JSON.parse(rawText) as ProtocolMessage;
      if (!message || typeof message.type !== "string") throw new Error("invalid message");
    } catch {
      this.send(socket, "error", { message: "Neplatná JSON zpráva." });
      return;
    }

    if (attachment.role === "bootstrap") {
      await this.handleBootstrapMessage(socket, attachment, message);
      return;
    }

    if (attachment.role === "terminal_waiting") {
      if (message.type === "terminal.register") {
        await this.registerTerminal(socket, attachment, message.payload ?? {});
      } else if (message.type === "terminal.status") {
        await this.sendTerminalStatus(socket, attachment);
      }
      return;
    }

    if (message.type === "qr.detected" && String(message.payload?.value || "").toLowerCase().startsWith("escapebot://terminal/")) {
      if (attachment.role !== "session") {
        this.send(socket, "terminal.attach_result", { success: false, reason: "Terminál může odemknout pouze hráč." });
        return;
      }
      await this.handleTerminalClaim(socket, attachment, message.payload ?? {});
      return;
    }

    switch (message.type) {
      case "leaderboard.get":
        await this.sendLeaderboard(socket, this.snapshot.lobby.eventId);
        return;
      case "lobby.resume":
        await this.resumeLobby(socket, attachment, message.payload ?? {});
        return;
      case "lobby.leave":
        await this.leaveLobby(socket, attachment, message);
        return;
      case "lobby.start":
        await this.startLobby(socket, attachment);
        return;
      case "lobby.queue":
      case "lobby.dequeue":
        await this.updateOwnStartQueue(socket, attachment, message.type === "lobby.queue");
        return;
      case "player.message":
      case "phase.hint":
      case "qr.detected":
      case "offline.event":
      case "geo.position":
      case "puzzle.submit":
      case "puzzle.hint":
      case "line_game.move":
      case "line_game.reset":
      case "karel.command":
      case "karel.reset":
      case "sokoban.command":
      case "sokoban.undo":
      case "sokoban.reset":
      case "archive.arrange":
      case "finale.activate":
      case "game.deadline_choice":
      case "team_game.player.restore":
      case "triad.place":
      case "triad.reset":
        await this.handleGameCommand(socket, attachment, message);
        return;
      case "spike.broadcast": {
        const text = String(message.payload?.text ?? "").trim();
        if (!text) {
          this.send(socket, "error", { message: "Prázdný broadcast." });
          return;
        }
        this.broadcast("spike.broadcast", { client_id: attachment.clientId, text });
        return;
      }
      case "spike.state.patch":
        await this.applyStatePatch(socket, message.payload ?? {});
        return;
      case "spike.deadline.schedule":
        await this.scheduleDeadline(socket, message.payload ?? {});
        return;
      default:
        if (message.operation_id) {
          await this.handleGameCommand(socket, attachment, message);
        } else {
          this.send(socket, "error", { message: `Neznámý typ zprávy: ${message.type}` });
        }
    }
  }

  private async handleBootstrapMessage(
    socket: WebSocket,
    attachment: SocketAttachment,
    message: ProtocolMessage,
  ): Promise<void> {
    if (message.type === "terminal.register") {
      await this.serializeDirectory(() => this.registerTerminal(socket, attachment, message.payload ?? {}));
      return;
    }
    if (message.type === "terminal.status" && attachment.role === "terminal_waiting") {
      await this.sendTerminalStatus(socket, attachment);
      return;
    }
    if (message.type === "leaderboard.get") {
      const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
      await this.sendLeaderboard(socket, directory.activeEventId);
      return;
    }
    if (!new Set(["lobby.solo", "lobby.create", "lobby.join", "lobby.recover"]).has(message.type)) {
      this.send(socket, "lobby.error", { message: "Nejprve založte tým nebo se k němu připojte." });
      return;
    }

    const payload = message.payload ?? {};
    const requestedClientId = cleanText(payload.client_id, 128);
    if (requestedClientId !== attachment.clientId) {
      this.send(socket, "lobby.error", { message: "Identifikátor zařízení neodpovídá spojení." });
      return;
    }
    if (new Set(["lobby.solo", "lobby.create"]).has(message.type)) {
      try {
        const event = await this.loadActiveEvent(true);
        if (event && (!event.runtime.gameplay_enabled || event.runtime.launch_mode === "managed")) {
          this.send(socket, "lobby.error", {
            message: !event.runtime.gameplay_enabled
              ? "Herní provoz je zastaven správcem."
              : "Event je v řízeném režimu; nový tým zakládá Game Master.",
          });
          return;
        }
      } catch {
        this.send(socket, "lobby.error", { message: "Nastavení eventu není dostupné. Založení týmu je dočasně zablokováno." });
        return;
      }
    }

    try {
      await this.serializeDirectory(async () => {
        if (message.type === "lobby.recover") {
          await this.routeLobbyRecovery(socket, attachment.clientId, payload);
        } else if (message.type === "lobby.join") {
          await this.routeLobbyJoin(socket, attachment.clientId, payload);
        } else {
          await this.routeLobbyCreation(
            socket,
            attachment.clientId,
            message.type === "lobby.solo" ? "solo" : "team",
            payload,
          );
        }
      });
    } catch (error) {
      this.send(socket, "lobby.error", {
        message: error instanceof Error ? error.message : "Týmovou relaci nelze otevřít.",
      });
    }
  }

  private async routeLobbyCreation(
    socket: WebSocket,
    clientId: string,
    mode: "solo" | "team",
    payload: Record<string, unknown>,
  ): Promise<void> {
    const name = cleanText(payload.name, 24);
    const teamName = cleanText(payload.team_name, 32);
    const lobbyType = cleanText(payload.lobby_type || "on_site_qr", 32);
    const scenarioId = cleanText(payload.scenario_id, 64);
    if (!name) throw new Error("Jméno hráče je povinné.");
    if (!teamName) throw new Error("Název týmu je povinný.");
    if (!new Set(["online_doom", "on_site_qr", "geo"]).has(lobbyType)) {
      throw new Error("Neznámý typ herní lobby.");
    }

    const games = await this.loadRuntimeGames();
    const game = games.find((candidate) => candidate.id === scenarioId);

    if (!game || !game.lobby_types.includes(lobbyType)) {
      throw new Error("Vybraná hra není pro tento typ lobby dostupná.");
    }

    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    if (directory.disabledGameIds.includes(scenarioId)) {
      throw new Error("Tento scénář je správcem zakázaný.");
    }
    const activeEvent = await this.loadActiveEvent(true);
    if (activeEvent && !activeEvent.games.some((configuration) => configuration.game_id === scenarioId)) {
      throw new Error("Tato hra není součástí aktivního eventu.");
    }
    const teamKey = `${activeEvent?.id || "no-event"}\u0000${normalizedTeamKey(lobbyType, scenarioId, teamName)}`;
    const creatorKey = `${clientId}\u0000${mode}\u0000${teamKey}`;
    const existingForCreator = directory.creatorKeys[creatorKey];
    if (existingForCreator) {
      const existingJoinCode = Object.entries(directory.joinCodes).find(
        ([, sessionId]) => sessionId === existingForCreator,
      )?.[0] ?? null;
      this.send(socket, "lobby.route", {
        session_id: existingForCreator,
        client_id: clientId,
        mode,
        join_code: existingJoinCode,
      });
      return;
    }
    if (directory.teamKeys[teamKey]) {
      throw new Error("Tým s tímto názvem už existuje. Zvolte jiný název.");
    }

    const sessionId = crypto.randomUUID().replaceAll("-", "");
    if (activeEvent && mode === "solo") {
      const availability = await this.eventGameAvailability(
        activeEvent,
        directory,
        scenarioId,
        boundedInteger(this.runtimeEnv.GAME_DURATION_MINUTES, 165, 15, 720),
        sessionId,
      );
      if (!availability.start_allowed) throw new Error(String(availability.reason || "Start nyní není možný."));
      const claimedAt = new Date();
      const nominalExpiry = claimedAt.valueOf() + boundedInteger(this.runtimeEnv.GAME_DURATION_MINUTES, 165, 15, 720) * 60_000;
      directory.startClaims[sessionId] = {
        gameId: scenarioId,
        claimedAt: claimedAt.toISOString(),
        expiresAt: new Date(Math.min(nominalExpiry, Date.parse(String(availability.closing_at)))).toISOString(),
      };
      directory.lastGameStarts[scenarioId] = claimedAt.toISOString();
    }
    let joinCode: string | null = null;
    if (mode === "team") {
      do joinCode = randomJoinCode(); while (directory.joinCodes[joinCode]);
    }
    const initialized = await this.runtimeEnv.GAME_SESSIONS.getByName(sessionId).fetch(
      "https://internal/internal/lobby/initialize",
      {
        method: "POST",
        body: JSON.stringify({
          session_id: sessionId,
          mode,
          creator_id: clientId,
          team_name: teamName,
          join_code: joinCode,
          lobby_type: lobbyType,
          scenario_id: scenarioId,
          event_id: activeEvent?.id || "",
          player_name: name,
        }),
      },
    );
    const initializationResult = await initialized.json<{ error?: string }>();
    if (!initialized.ok) {
      throw new Error(initializationResult.error || "Cloudovou týmovou relaci se nepodařilo vytvořit.");
    }

    directory.teamKeys[teamKey] = sessionId;
    directory.creatorKeys[creatorKey] = sessionId;
    if (joinCode) directory.joinCodes[joinCode] = sessionId;
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    this.send(socket, "lobby.route", {
      session_id: sessionId,
      client_id: clientId,
      mode,
      join_code: joinCode,
    });
  }

  private async routeLobbyJoin(
    socket: WebSocket,
    clientId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const name = cleanText(payload.name, 24);
    const joinCode = cleanText(payload.join_code, 32).toUpperCase().replace("ESCAPEBOT://TEAM/", "");
    if (!name) throw new Error("Jméno hráče je povinné.");
    if (!JOIN_CODE_PATTERN.test(joinCode)) throw new Error("Připojovací kód není platný.");
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const sessionId = directory.joinCodes[joinCode];
    if (!sessionId) throw new Error("Připojovací kód není platný nebo relace už neexistuje.");

    const joined = await this.runtimeEnv.GAME_SESSIONS.getByName(sessionId).fetch(
      "https://internal/internal/lobby/join",
      {
        method: "POST",
        body: JSON.stringify({ client_id: clientId, player_name: name }),
      },
    );
    const joinResult = await joined.json<{ error?: string }>();
    if (!joined.ok) {
      throw new Error(joinResult.error || "K týmu se nepodařilo připojit.");
    }
    this.send(socket, "lobby.route", {
      session_id: sessionId,
      client_id: clientId,
      mode: "team",
      join_code: joinCode,
    });
  }

  private async routeLobbyRecovery(
    socket: WebSocket,
    clientId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const token = cleanText(payload.recovery_token, 64)
      .toUpperCase()
      .replace("ESCAPEBOT://RECOVER/", "");
    if (!/^[A-F0-9]{16}$/.test(token)) {
      throw new Error("Návratový kód není platný, už byl použit nebo vypršel.");
    }
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const now = Date.now();
    for (const [digest, recovery] of Object.entries(directory.recoveryTokens)) {
      if (recovery.expiresAt <= now) delete directory.recoveryTokens[digest];
    }
    const digest = await secretDigest(token);
    const recovery = directory.recoveryTokens[digest];
    if (!recovery || recovery.expiresAt <= now) {
      await this.ctx.storage.put(DIRECTORY_KEY, directory);
      throw new Error("Návratový kód není platný, už byl použit nebo vypršel.");
    }
    const recovered = await this.runtimeEnv.GAME_SESSIONS.getByName(recovery.sessionId).fetch(
      "https://internal/internal/lobby/recover",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EscapeBot-Internal-Recovery": "1",
        },
        body: JSON.stringify({
          old_client_id: recovery.playerId,
          new_client_id: clientId,
          recovery_id: digest,
        }),
      },
    );
    const result = await recovered.json<Record<string, any>>();
    if (!recovered.ok) throw new Error(String(result.error || "Identitu hráče se nepodařilo obnovit."));
    delete directory.recoveryTokens[digest];
    if (result.creator_transferred) {
      for (const [creatorKey, sessionId] of Object.entries(directory.creatorKeys)) {
        if (sessionId !== recovery.sessionId || !creatorKey.startsWith(`${recovery.playerId}\u0000`)) continue;
        const replacement = `${clientId}${creatorKey.slice(recovery.playerId.length)}`;
        directory.creatorKeys[replacement] = sessionId;
        delete directory.creatorKeys[creatorKey];
      }
    }
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    this.send(socket, "lobby.recovered", {
      player_name: String(result.player_name || ""),
      team_name: String(result.team_name || ""),
    });
    this.send(socket, "lobby.route", {
      session_id: recovery.sessionId,
      client_id: clientId,
      mode: String(result.mode || "team"),
      join_code: result.join_code ?? null,
    });
  }

  private async registerTerminal(
    socket: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const terminalId = cleanText(payload.terminal_id, 128);
    const terminalLabel = cleanText(payload.terminal_label || `Terminál ${terminalId.slice(-4)}`, 64);
    if (!CLIENT_ID_PATTERN.test(terminalId)) {
      this.send(socket, "terminal.status", { reserved: false, reason: "Neplatné ID terminálu." });
      return;
    }
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const previous = directory.terminalDevices[terminalId];
    if (previous?.sessionId && SESSION_ID_PATTERN.test(previous.sessionId)) {
      await this.runtimeEnv.GAME_SESSIONS.getByName(previous.sessionId).fetch(
        "https://internal/internal/terminal/release",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Terminal": "1" },
          body: JSON.stringify({ terminal_id: terminalId }),
        },
      );
    }
    for (const candidate of this.ctx.getWebSockets()) {
      if (candidate === socket) continue;
      const existing = candidate.deserializeAttachment() as SocketAttachment | null;
      if (existing?.terminalId === terminalId) candidate.close(4003, "Terminal registered elsewhere");
    }
    for (const [digest, pairing] of Object.entries(directory.terminalPairings)) {
      if (pairing.terminalId === terminalId || pairing.expiresAt <= Date.now()) delete directory.terminalPairings[digest];
    }
    for (const [digest, route] of Object.entries(directory.terminalRoutes)) {
      if (route.terminalId === terminalId || route.expiresAt <= Date.now()) delete directory.terminalRoutes[digest];
    }
    const code = randomRecoveryToken();
    const expiresAt = Date.now() + 10 * 60_000;
    directory.terminalPairings[await secretDigest(code)] = { terminalId, expiresAt };
    directory.terminalDevices[terminalId] = {
      id: terminalId,
      label: terminalLabel,
      status: "free",
      puzzleId: previous?.puzzleId || "",
      scenarioId: previous?.scenarioId || "",
      sessionId: "",
      controllerId: "",
      online: true,
      updatedAt: new Date().toISOString(),
    };
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    const nextAttachment: SocketAttachment = {
      ...attachment,
      role: "terminal_waiting",
      terminalId,
      terminalLabel,
    };
    socket.serializeAttachment(nextAttachment);
    const status = await this.terminalStatus(directory, terminalId);
    this.send(socket, "terminal.ready", {
      code,
      value: `escapebot://terminal/${code}`,
      expires_in: 600,
      ...status,
    });
  }

  private async sendTerminalStatus(socket: WebSocket, attachment: SocketAttachment): Promise<void> {
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    this.send(socket, "terminal.status", await this.terminalStatus(directory, attachment.terminalId || ""));
  }

  private async terminalStatus(directory: DirectorySnapshot, terminalId: string): Promise<Record<string, unknown>> {
    const device = directory.terminalDevices[terminalId];
    const puzzleId = device?.puzzleId || "";
    const scenarioId = device?.scenarioId || "";
    let puzzleTitle = puzzleId;
    let scenarioTitle = scenarioId;
    let eligibleTeamCount = 0;
    if (puzzleId) {
      const game = (await this.loadRuntimeGames()).find((candidate) => candidate.id === scenarioId);
      if (game) {
        scenarioTitle = game.title;
        const scenario = await this.loadScenario(game.id);
        const puzzle = objectRecord(objectRecord(scenario.puzzles)[puzzleId]);
        if (puzzle.title) puzzleTitle = String(puzzle.title);
      }
      const sessionIds = [...new Set([...Object.values(directory.teamKeys), ...Object.values(directory.creatorKeys)])];
      const availability = await Promise.all(sessionIds.filter((id) => SESSION_ID_PATTERN.test(id)).map(async (sessionId) => {
        try {
          const response = await this.runtimeEnv.GAME_SESSIONS.getByName(sessionId).fetch(
            "https://internal/internal/terminal/available",
            {
              method: "POST",
              headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Terminal": "1" },
              body: JSON.stringify({ scenario_id: scenarioId, puzzle_id: puzzleId }),
            },
          );
          return response.ok && Boolean((await response.json<Record<string, unknown>>()).available);
        } catch {
          return false;
        }
      }));
      eligibleTeamCount = availability.filter(Boolean).length;
    }
    return { reserved: Boolean(puzzleId && scenarioId), scenario_id: scenarioId, scenario_title: scenarioTitle,
      puzzle_id: puzzleId, puzzle_title: puzzleTitle, eligible_team_count: eligibleTeamCount };
  }

  private async reserveTerminal(payload: Record<string, unknown>): Promise<Response> {
    const terminalId = cleanText(payload.terminal_id, 128);
    const scenarioId = cleanText(payload.scenario_id, 64);
    const puzzleId = cleanText(payload.puzzle_id, 128);
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const device = directory.terminalDevices[terminalId];
    if (!device) return json({ error: "terminal_not_found" }, 404);
    if (device.status !== "free") return json({ error: "terminal_attached" }, 409);
    const catalog = await this.terminalCatalog();
    if (puzzleId && !catalog.some((puzzle) => puzzle.id === puzzleId && puzzle.scenario_id === scenarioId)) {
      return json({ error: "invalid_puzzle_id" }, 400);
    }
    device.puzzleId = puzzleId;
    device.scenarioId = puzzleId ? scenarioId : "";
    device.updatedAt = new Date().toISOString();
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    for (const socket of this.ctx.getWebSockets()) {
      const attachment = socket.deserializeAttachment() as SocketAttachment | null;
      if (attachment?.role === "terminal_waiting" && attachment.terminalId === terminalId && socket.readyState === WebSocket.OPEN) {
        this.send(socket, "terminal.status", await this.terminalStatus(directory, terminalId));
      }
    }
    return json({ success: true, terminal_id: terminalId, scenario_id: device.scenarioId, puzzle_id: puzzleId });
  }

  private async releaseAdminTerminal(payload: Record<string, unknown>): Promise<Response> {
    const terminalId = cleanText(payload.terminal_id, 128);
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const device = directory.terminalDevices[terminalId];
    if (!device) return json({ error: "terminal_not_found" }, 404);
    if (device.status === "free" || !device.sessionId) return json({ error: "terminal_not_attached" }, 409);
    const response = await this.runtimeEnv.GAME_SESSIONS.getByName(device.sessionId).fetch(
      "https://internal/internal/admin/terminal-release",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Terminal": "1" },
        body: JSON.stringify({ terminal_id: terminalId }),
      },
    );
    await response.text();
    if (!response.ok) return json({ error: "terminal_release_failed" }, 502);
    device.status = "free";
    device.sessionId = "";
    device.controllerId = "";
    device.updatedAt = new Date().toISOString();
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    return json({ success: true, terminal_id: terminalId });
  }

  private async updateScenarioAvailability(payload: Record<string, unknown>): Promise<Response> {
    const operationId = cleanText(payload.operation_id, 128);
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) return json({ error: "invalid_operation_id" }, 400);
    if (!Array.isArray(payload.enabled_scenario_ids)) {
      return json({ error: "invalid_enabled_scenarios", message: "Seznam povolených scénářů nemá platný formát." }, 400);
    }
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const receiptKey = `scenario-availability:${operationId}`;
    const previousReceipt = directory.adminOperationReceipts[receiptKey];
    if (previousReceipt) return json({ ...previousReceipt, changed: false });
    const games = await this.loadRuntimeGames();
    const known = new Set(games.map((game) => game.id));
    const enabled = new Set(payload.enabled_scenario_ids.map((value) => cleanText(value, 64)));
    if (!enabled.size || [...enabled].some((gameId) => !known.has(gameId))) {
      return json({ error: "invalid_enabled_scenarios", message: "Musí zůstat povolený alespoň jeden platný scénář." }, 400);
    }
    const disabled = [...known].filter((gameId) => !enabled.has(gameId)).sort();
    const changed = JSON.stringify([...directory.disabledGameIds].sort()) !== JSON.stringify(disabled);
    directory.disabledGameIds = disabled;
    const result = { success: true, changed, enabled_scenario_ids: [...enabled].sort(), disabled_scenario_ids: disabled };
    directory.adminOperationReceipts[receiptKey] = result;
    directory.adminAudit = [...directory.adminAudit, {
      at: new Date().toISOString(), type: "admin.scenario_availability",
      label: "Game Master změnil dostupnost scénářů.", disabled_scenario_ids: disabled,
    }].slice(-500);
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    if (changed) await this.broadcastRuntimeSettings(await this.runtimeSettingsPayload(), directory);
    return json(result);
  }

  private async puzzleCatalog(): Promise<Array<Record<string, string>>> {
    const catalog = new Map<string, Record<string, string>>();
    for (const game of await this.loadRuntimeGames()) {
      if (!game.lobby_types.some((type) => type === "on_site_qr" || type === "geo")) continue;
      const scenario = await this.loadScenario(game.id);
      for (const [id, value] of Object.entries(objectRecord(scenario.puzzles))) {
        const puzzle = objectRecord(value);
        const terminal = objectRecord(puzzle.terminal);
        const mode = String(terminal.mode || "phones");
        const playMode = mode === "mirror" ? "supplemental" : mode === "exclusive" ? "exclusive" : "phones";
        const key = scenarioPuzzleKey(game.id, id);
        catalog.set(key, {
          key,
          id,
          scenario_id: game.id,
          scenario_title: game.title,
          title: String(puzzle.title || id),
          type: String(puzzle.type || "unknown"),
          checkpoint_id: String(puzzle.checkpoint_id || ""),
          instructions: String(puzzle.instructions || ""),
          play_mode: playMode,
        });
      }
    }
    return [...catalog.values()].sort((left, right) =>
      left.scenario_title.localeCompare(right.scenario_title, "cs") || left.title.localeCompare(right.title, "cs"));
  }

  private async terminalCatalog(): Promise<Array<Record<string, string>>> {
    return (await this.puzzleCatalog())
      .filter((puzzle) => puzzle.play_mode !== "phones")
      .map((puzzle) => ({ key: puzzle.key, id: puzzle.id, title: puzzle.title, scenario_id: puzzle.scenario_id,
        scenario_title: puzzle.scenario_title, play_mode: puzzle.play_mode }));
  }

  private async updateScenarioPlayModes(payload: Record<string, unknown>): Promise<Response> {
    const operationId = cleanText(payload.operation_id, 128);
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) {
      return json({ error: "invalid_operation_id" }, 400);
    }
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const receiptKey = `scenario-play-modes:${operationId}`;
    const previousReceipt = directory.adminOperationReceipts[receiptKey];
    if (previousReceipt) return json({ ...previousReceipt, changed: false });

    const requested = objectRecord(payload.modes);
    const catalog = await this.puzzleCatalog();
    const knownIds = catalog.map((puzzle) => puzzle.key).sort();
    const requestedIds = Object.keys(requested).sort();
    if (!knownIds.length || JSON.stringify(requestedIds) !== JSON.stringify(knownIds)) {
      return json({
        error: "invalid_scenario_play_modes",
        message: "Nastavení musí obsahovat všechny hádanky dostupných scénářů.",
      }, 400);
    }
    const allowedModes = new Set(["phones", "supplemental", "exclusive"]);
    const modes = Object.fromEntries(
      requestedIds.map((puzzleId) => [puzzleId, cleanText(requested[puzzleId], 16)]),
    ) as Record<string, "phones" | "supplemental" | "exclusive">;
    if (Object.values(modes).some((mode) => !allowedModes.has(mode))) {
      return json({ error: "invalid_scenario_play_mode", message: "Neplatný způsob hraní hádanky." }, 400);
    }

    const before = Object.fromEntries(catalog.map((puzzle) => [puzzle.key, puzzle.play_mode]));
    const changed = knownIds.some((puzzleId) => before[puzzleId] !== modes[puzzleId]);
    const now = new Date().toISOString();
    if (changed) {
      directory.puzzlePlayModes = modes;
      for (const device of Object.values(directory.terminalDevices)) {
        if (device.status === "free" && device.puzzleId && modes[scenarioPuzzleKey(device.scenarioId || "", device.puzzleId)] === "phones") {
          device.puzzleId = "";
          device.scenarioId = "";
          device.updatedAt = now;
        }
      }
      directory.adminAudit = [
        ...directory.adminAudit,
        { at: now, type: "admin.scenario_play_modes", label: "Game Master změnil způsob hraní hádanek.", before, after: modes },
      ].slice(-500);
    }
    const result = { success: true, changed, modes, updated_at: now };
    directory.adminOperationReceipts[receiptKey] = result;
    while (Object.keys(directory.adminOperationReceipts).length > 200) {
      delete directory.adminOperationReceipts[Object.keys(directory.adminOperationReceipts)[0]];
    }
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    if (changed) {
      const settings = await this.runtimeSettingsPayload();
      await this.broadcastRuntimeSettings(settings, directory);
    }
    return json(result);
  }

  private async updateTerminalCatalog(payload: Record<string, unknown>): Promise<Response> {
    const operationId = cleanText(payload.operation_id, 128);
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) {
      return json({ error: "invalid_operation_id" }, 400);
    }
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const receiptKey = `terminal-catalog:${operationId}`;
    const previousReceipt = directory.adminOperationReceipts[receiptKey];
    if (previousReceipt) return json({ ...previousReceipt, changed: false });

    if (!Array.isArray(payload.puzzle_ids)) {
      return json({ error: "invalid_terminal_catalog", message: "Katalog terminálu musí být seznam hádanek." }, 400);
    }
    const catalog = await this.puzzleCatalog();
    const knownIds = catalog.map((puzzle) => puzzle.key).sort();
    const puzzleIds = [...new Set(payload.puzzle_ids.map((value) => cleanText(value, 128)))].sort();
    if (!puzzleIds.length || puzzleIds.some((puzzleId) => !knownIds.includes(puzzleId))) {
      return json({ error: "invalid_terminal_catalog", message: "Vyberte alespoň jednu platnou hádanku pro terminál." }, 400);
    }

    const selected = new Set(puzzleIds);
    const beforeModes = Object.fromEntries(catalog.map((puzzle) => [puzzle.key, puzzle.play_mode])) as Record<string, "phones" | "supplemental" | "exclusive">;
    const before = knownIds.filter((puzzleId) => beforeModes[puzzleId] !== "phones");
    const modes = Object.fromEntries(knownIds.map((puzzleId) => [
      puzzleId,
      selected.has(puzzleId)
        ? (beforeModes[puzzleId] === "phones" ? "supplemental" : beforeModes[puzzleId])
        : "phones",
    ])) as Record<string, "phones" | "supplemental" | "exclusive">;
    const changed = JSON.stringify(before) !== JSON.stringify(puzzleIds);
    const now = new Date().toISOString();
    if (changed) {
      directory.puzzlePlayModes = modes;
      for (const device of Object.values(directory.terminalDevices)) {
        if (device.status === "free" && device.puzzleId && !selected.has(scenarioPuzzleKey(device.scenarioId || "", device.puzzleId))) {
          device.puzzleId = "";
          device.scenarioId = "";
          device.updatedAt = now;
        }
      }
      directory.adminAudit = [
        ...directory.adminAudit,
        { at: now, type: "admin.terminal_catalog", label: "Game Master změnil globální katalog terminálů.", before, after: puzzleIds },
      ].slice(-500);
    }
    const result = { success: true, changed, puzzle_ids: puzzleIds, modes, updated_at: now };
    directory.adminOperationReceipts[receiptKey] = result;
    while (Object.keys(directory.adminOperationReceipts).length > 200) {
      delete directory.adminOperationReceipts[Object.keys(directory.adminOperationReceipts)[0]];
    }
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    if (changed) {
      const settings = await this.runtimeSettingsPayload();
      await this.broadcastRuntimeSettings(settings, directory);
    }
    return json(result);
  }

  private async claimTerminal(payload: Record<string, unknown>): Promise<Response> {
    const code = cleanText(payload.code, 64).toUpperCase();
    const sessionId = cleanText(payload.session_id, 128);
    const controllerId = cleanText(payload.controller_id, 128);
    const scenarioId = cleanText(payload.scenario_id, 64);
    const eligible = new Set(Array.isArray(payload.eligible_puzzle_ids) ? payload.eligible_puzzle_ids.map(String) : []);
    if (!TERMINAL_CODE_PATTERN.test(code) || !SESSION_ID_PATTERN.test(sessionId) || !CLIENT_ID_PATTERN.test(controllerId)) {
      return json({ error: "invalid_terminal_pairing" }, 400);
    }
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const now = Date.now();
    for (const [digest, pairing] of Object.entries(directory.terminalPairings)) {
      if (pairing.expiresAt <= now) delete directory.terminalPairings[digest];
    }
    const digest = await secretDigest(code);
    const pairing = directory.terminalPairings[digest];
    const device = pairing ? directory.terminalDevices[pairing.terminalId] : null;
    if (!pairing || !device || pairing.expiresAt <= now || device.status !== "free") {
      await this.ctx.storage.put(DIRECTORY_KEY, directory);
      return json({ error: "expired", reason: "Párovací QR terminálu už není platný. Na tabletu vytvořte nový." }, 410);
    }
    if (!device.puzzleId || device.scenarioId !== scenarioId || !eligible.has(device.puzzleId)) {
      return json({ error: "puzzle_unavailable", reason: "Tento terminál je vyhrazen jiné hádance, než má váš tým právě dostupnou." }, 409);
    }
    const token = randomRecoveryToken();
    directory.terminalRoutes[await secretDigest(token)] = {
      terminalId: device.id,
      sessionId,
      controllerId,
      puzzleId: device.puzzleId,
      scenarioId: device.scenarioId,
      expiresAt: now + 60_000,
    };
    delete directory.terminalPairings[digest];
    device.status = "routing";
    device.online = true;
    device.sessionId = sessionId;
    device.controllerId = controllerId;
    device.updatedAt = new Date().toISOString();
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    return json({
      success: true,
      terminal_id: device.id,
      puzzle_id: device.puzzleId,
      scenario_id: device.scenarioId,
      terminal_label: device.label,
      attach_token: token,
    });
  }

  private async dispatchTerminalRoute(payload: Record<string, unknown>): Promise<Response> {
    const token = cleanText(payload.token, 64).toUpperCase();
    const sessionId = cleanText(payload.session_id, 128);
    if (!TERMINAL_CODE_PATTERN.test(token) || !SESSION_ID_PATTERN.test(sessionId)) {
      return json({ error: "invalid_terminal_route" }, 400);
    }
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const route = directory.terminalRoutes[await secretDigest(token)];
    const device = route ? directory.terminalDevices[route.terminalId] : null;
    if (!route || !device || route.expiresAt <= Date.now() || route.sessionId !== sessionId) {
      return json({ error: "invalid_terminal_route" }, 410);
    }
    const socket = this.ctx.getWebSockets().find((candidate) => {
      const attachment = candidate.deserializeAttachment() as SocketAttachment | null;
      return attachment?.role === "terminal_waiting" && attachment.terminalId === device.id && candidate.readyState === WebSocket.OPEN;
    });
    if (!socket) {
      delete directory.terminalRoutes[await secretDigest(token)];
      device.status = "free";
      device.sessionId = "";
      device.controllerId = "";
      device.online = false;
      await this.ctx.storage.put(DIRECTORY_KEY, directory);
      return json({ error: "terminal_offline" }, 410);
    }
    this.send(socket, "terminal.route", { session_id: sessionId, terminal_id: device.id, attach_token: token });
    return json({ success: true });
  }

  private async consumeTerminalRoute(payload: Record<string, unknown>): Promise<Response> {
    const terminalId = cleanText(payload.terminal_id, 128);
    const sessionId = cleanText(payload.session_id, 128);
    const token = cleanText(payload.token, 64).toUpperCase();
    if (!TERMINAL_CODE_PATTERN.test(token)) return json({ error: "invalid_terminal_route" }, 400);
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const digest = await secretDigest(token);
    const route = directory.terminalRoutes[digest];
    const device = directory.terminalDevices[terminalId];
    if (!route || !device || route.expiresAt <= Date.now() || route.terminalId !== terminalId || route.sessionId !== sessionId) {
      delete directory.terminalRoutes[digest];
      await this.ctx.storage.put(DIRECTORY_KEY, directory);
      return json({ error: "invalid_terminal_route" }, 410);
    }
    delete directory.terminalRoutes[digest];
    device.status = "attached";
    device.online = true;
    device.updatedAt = new Date().toISOString();
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    return json({
      controller_id: route.controllerId,
      puzzle_id: route.puzzleId,
      terminal_label: device.label,
    });
  }

  private async markTerminalReleased(payload: Record<string, unknown>): Promise<Response> {
    const terminalId = cleanText(payload.terminal_id, 128);
    const sessionId = cleanText(payload.session_id, 128);
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const device = directory.terminalDevices[terminalId];
    if (device && (!sessionId || device.sessionId === sessionId)) {
      device.status = "free";
      device.sessionId = "";
      device.controllerId = "";
      device.online = false;
      device.updatedAt = new Date().toISOString();
      await this.ctx.storage.put(DIRECTORY_KEY, directory);
    }
    return json({ success: true });
  }

  private async initializeLobby(payload: Record<string, unknown>): Promise<Response> {
    const sessionId = cleanText(payload.session_id, 128);
    const clientId = cleanText(payload.creator_id, 128);
    const name = cleanText(payload.player_name, 24);
    const teamName = cleanText(payload.team_name, 32);
    const mode = payload.mode === "solo" ? "solo" : "team";
    const managedEmpty = payload.managed_empty === true && mode === "team";
    if (!SESSION_ID_PATTERN.test(sessionId) || !CLIENT_ID_PATTERN.test(clientId) || (!managedEmpty && !name) || !teamName) {
      return json({ error: "invalid_lobby" }, 400);
    }
    if (this.snapshot.lobby.creatorId) {
      const sameLobby =
        this.snapshot.sessionId === sessionId &&
        this.snapshot.lobby.creatorId === clientId &&
        this.snapshot.lobby.teamName === teamName;
      return sameLobby ? json({ status: "exists" }) : json({ error: "lobby_already_initialized" }, 409);
    }

    const now = new Date().toISOString();
    const started = mode === "solo";
    const adjustment = started ? teamSizeAdjustment(mode, 1) : 0;
    const scenario = started ? await this.loadScenario(cleanText(payload.scenario_id, 64)) : null;
    const startedScenario = scenario ? startScenario(scenario, adjustment, now) : null;
    const deadlineAt = started
      ? Date.parse(now) + boundedInteger(this.runtimeEnv.GAME_DURATION_MINUTES, 165, 15, 720) * 60_000
      : null;
    if (startedScenario && deadlineAt !== null) {
      startedScenario.state.flags.game_deadline_at = new Date(deadlineAt).toISOString();
    }
    const chatHistory = (startedScenario?.messages ?? [])
      .filter((message) => message.type === "bot.message")
      .map((message) => ({ role: "bot", ...message.payload }));
    this.snapshot = {
      ...defaultSnapshot(sessionId),
      revision: 1,
      lobby: {
        mode,
        creatorId: clientId,
        teamName,
        joinCode: payload.join_code ? cleanText(payload.join_code, 8) : null,
        started,
        lobbyType: cleanText(payload.lobby_type || "on_site_qr", 32),
        scenarioId: cleanText(payload.scenario_id, 64),
        eventId: cleanText(payload.event_id, 64),
        players: managedEmpty ? {} : { [clientId]: { id: clientId, name, joinedAt: now } },
        maxPlayers: managedEmpty ? 0 : 1,
        appliedScoreAdjustment: adjustment,
      },
      chatHistory,
      gameState: startedScenario?.state ?? {
        phase: "lobby",
        score: 1000,
        flags: {},
      },
      scenarioProgress: startedScenario && scenario
        ? buildScenarioProgress(scenario, startedScenario.state)
        : { completed: [], available: [] },
      deadlineAt,
      deadlineKind: started ? "game" : null,
      updatedAt: now,
    };
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    if (deadlineAt !== null) await this.ctx.storage.setAlarm(deadlineAt);
    return json({ status: "created", session_id: sessionId });
  }

  private async joinLobby(payload: Record<string, unknown>): Promise<Response> {
    const clientId = cleanText(payload.client_id, 128);
    const name = cleanText(payload.player_name, 24);
    if (!this.snapshot.lobby.creatorId) return json({ error: "Týmová relace neexistuje." }, 404);
    if (!CLIENT_ID_PATTERN.test(clientId) || !name) return json({ error: "Jméno hráče je povinné." }, 400);
    const previousAdjustment = this.snapshot.lobby.appliedScoreAdjustment;
    if (!this.snapshot.lobby.players[clientId]) {
      this.snapshot.lobby.players[clientId] = {
        id: clientId,
        name,
        joinedAt: new Date().toISOString(),
      };
      if (!this.activeLobbyPlayerIds().some((playerId) => playerId !== clientId)) {
        this.snapshot.lobby.creatorId = clientId;
      }
    } else if (this.snapshot.lobby.players[clientId].leftAt) {
      return json({ error: "Tento hráč už hru trvale opustil." }, 409);
    } else {
      this.snapshot.lobby.players[clientId].name = name;
    }
    this.snapshot.lobby.maxPlayers = Math.max(
      this.snapshot.lobby.maxPlayers,
      this.activeLobbyPlayerIds().length,
    );
    const desiredAdjustment = this.snapshot.lobby.started
      ? teamSizeAdjustment(this.snapshot.lobby.mode, this.snapshot.lobby.maxPlayers)
      : previousAdjustment;
    const scoreDelta = desiredAdjustment - previousAdjustment;
    this.snapshot.lobby.appliedScoreAdjustment = desiredAdjustment;
    this.snapshot.gameState.score += scoreDelta;
    if (this.snapshot.lobby.started) {
      const scenario = await this.loadScenario(this.snapshot.lobby.scenarioId);
      this.snapshot.gameState = presentGameState(
        scenario,
        this.snapshot.gameState,
        this.runtimeActor(clientId),
        new Date().toISOString(),
      );
      this.snapshot.scenarioProgress = buildScenarioProgress(scenario, this.snapshot.gameState);
    }
    this.snapshot.revision += 1;
    this.snapshot.updatedAt = new Date().toISOString();
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    this.broadcastLobbyState();
    if (scoreDelta) {
      this.broadcast("score.update", {
        score: this.snapshot.gameState.score,
        delta: scoreDelta,
        reason: "team_size",
      });
      await this.broadcastGameState();
    }
    return json({ status: "joined", session_id: this.snapshot.sessionId });
  }

  private async changeGamePlayer(payload: Record<string, unknown>): Promise<Response> {
    if (!this.snapshot.lobby.creatorId) return json({ error: "session_not_found" }, 404);
    if (!this.snapshot.lobby.started) return json({ error: "game_not_started" }, 409);
    const operation = this.adminOperation(payload, "game-player");
    if (!operation) return json({ error: "invalid_operation_id" }, 400);
    const previous = this.snapshot.operationReceipts[operation.receiptKey]?.[0];
    if (previous) {
      return json({ ...objectRecord(previous.payload), changed: false, session_id: this.snapshot.sessionId, revision: this.snapshot.revision });
    }
    const action = cleanText(payload.action, 16);
    if (!new Set(["exclude", "include", "reset"]).has(action)) return json({ error: "unsupported_admin_action" }, 400);
    const puzzleId = cleanText(payload.puzzle_id, 64);
    const playerId = cleanText(payload.player_id, 128);
    if (!puzzleId || !CLIENT_ID_PATTERN.test(playerId)) {
      return json({ error: "invalid_admin_game_player_request" }, 400);
    }
    try {
      const scenario = await this.loadScenario(this.snapshot.lobby.scenarioId);
      const now = new Date().toISOString();
      const result = applyAdminGamePlayerAction(
        scenario,
        this.snapshot.gameState,
        puzzleId,
        playerId,
        action as "exclude" | "include" | "reset",
        now,
        this.runtimeActor(this.snapshot.lobby.creatorId),
      );
      if (result.result.changed === false) {
        return json({ ...result.result, session_id: this.snapshot.sessionId, revision: this.snapshot.revision });
      }
      for (const message of result.messages) {
        if (message.type === "bot.message") {
          this.snapshot.chatHistory.push({ role: "bot", ...message.payload });
        }
      }
      this.snapshot.gameState = result.state;
      this.snapshot.scenarioProgress = buildScenarioProgress(scenario, result.state);
      this.snapshot.revision += 1;
      this.snapshot.updatedAt = now;
      this.snapshot.operationReceipts[operation.receiptKey] = [{ type: "admin.game_player", payload: result.result }];
      while (Object.keys(this.snapshot.operationReceipts).length > 500) {
        delete this.snapshot.operationReceipts[Object.keys(this.snapshot.operationReceipts)[0]];
      }
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);

      for (const message of result.messages) {
        if (message.type !== "admin.game_player") this.broadcastProtocol(message);
      }
      await this.broadcastGameState(scenario, undefined, now);
      this.broadcast("scenario.progress", this.snapshot.scenarioProgress);
      return json({ ...result.result, session_id: this.snapshot.sessionId, revision: this.snapshot.revision });
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "Stav hráče se nepodařilo změnit." }, 400);
    }
  }

  private async createPlayerRecovery(payload: Record<string, unknown>): Promise<Response> {
    const sessionId = cleanText(payload.session_id, 128);
    const playerId = cleanText(payload.player_id, 128);
    if (!SESSION_ID_PATTERN.test(sessionId) || !CLIENT_ID_PATTERN.test(playerId)) {
      return json({ error: "invalid_player_recovery_request" }, 400);
    }
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const knownSessions = new Set([
      ...Object.values(directory.teamKeys),
      ...Object.values(directory.creatorKeys),
      ...Object.values(directory.joinCodes),
    ]);
    if (!knownSessions.has(sessionId)) return json({ error: "session_not_found" }, 404);
    const validation = await this.runtimeEnv.GAME_SESSIONS.getByName(sessionId).fetch(
      "https://internal/internal/admin/player-recovery/validate",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EscapeBot-Internal-Admin": "1",
        },
        body: JSON.stringify({ player_id: playerId }),
      },
    );
    const player = await validation.json<Record<string, unknown>>();
    if (!validation.ok) return json(player, validation.status);

    const now = Date.now();
    for (const [digest, recovery] of Object.entries(directory.recoveryTokens)) {
      if (recovery.expiresAt <= now || (recovery.sessionId === sessionId && recovery.playerId === playerId)) {
        delete directory.recoveryTokens[digest];
      }
    }
    let token = randomRecoveryToken();
    let digest = await secretDigest(token);
    while (directory.recoveryTokens[digest]) {
      token = randomRecoveryToken();
      digest = await secretDigest(token);
    }
    directory.recoveryTokens[digest] = { sessionId, playerId, expiresAt: now + 600_000 };
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    return json({
      token,
      player_name: String(player.player_name || ""),
      team_name: String(player.team_name || ""),
      expires_in_seconds: 600,
    });
  }

  private validatePlayerRecovery(payload: Record<string, unknown>): Response {
    const playerId = cleanText(payload.player_id, 128);
    const player = this.snapshot.lobby.players[playerId];
    if (!player) return json({ error: "Hráč v této relaci neexistuje." }, 404);
    if (player.leftAt) return json({ error: "Hráč už hru trvale opustil." }, 409);
    return json({ player_name: player.name, team_name: this.snapshot.lobby.teamName });
  }

  private async recoverLobbyPlayer(payload: Record<string, unknown>): Promise<Response> {
    const oldClientId = cleanText(payload.old_client_id, 128);
    const newClientId = cleanText(payload.new_client_id, 128);
    const recoveryId = cleanText(payload.recovery_id, 64).toLowerCase();
    if (!CLIENT_ID_PATTERN.test(oldClientId) || !CLIENT_ID_PATTERN.test(newClientId) || !/^[a-f0-9]{64}$/.test(recoveryId)) {
      return json({ error: "Chybí identifikátor nového zařízení." }, 400);
    }
    const previous = this.snapshot.identityRecoveryReceipts[recoveryId];
    if (previous) {
      if (previous.old_client_id !== oldClientId || previous.new_client_id !== newClientId) {
        return json({ error: "Návratový kód neodpovídá požadovanému přenosu." }, 409);
      }
      return json(previous);
    }
    const player = this.snapshot.lobby.players[oldClientId];
    if (!player) return json({ error: "Původní hráč v týmu neexistuje." }, 404);
    if (player.leftAt) return json({ error: "Hráč už hru trvale opustil." }, 409);
    if (newClientId !== oldClientId && this.snapshot.lobby.players[newClientId]) {
      return json({ error: "Nové zařízení už v tomto týmu patří jinému hráči." }, 409);
    }
    const now = new Date().toISOString();
    const creatorTransferred = this.snapshot.lobby.creatorId === oldClientId;
    if (newClientId !== oldClientId) {
      delete this.snapshot.lobby.players[oldClientId];
      this.snapshot.lobby.players[newClientId] = {
        ...player,
        id: newClientId,
        recoveredAt: now,
      };
      if (creatorTransferred) this.snapshot.lobby.creatorId = newClientId;
      this.snapshot.gameState = transferPlayerIdentity(this.snapshot.gameState, oldClientId, newClientId);
      const receipts: Record<string, ProtocolMessage[]> = {};
      for (const [key, messages] of Object.entries(this.snapshot.operationReceipts)) {
        const targetKey = key.startsWith(`${oldClientId}:`)
          ? `${newClientId}:${key.slice(oldClientId.length + 1)}`
          : key;
        receipts[targetKey] = messages;
      }
      this.snapshot.operationReceipts = receipts;
    } else {
      player.recoveredAt = now;
    }
    const history = Array.isArray(this.snapshot.gameState.event_history)
      ? this.snapshot.gameState.event_history
      : [];
    history.push({
      at: now,
      type: "player.identity_transferred",
      details: { old_player_id: oldClientId, new_player_id: newClientId },
    });
    this.snapshot.gameState.event_history = history.slice(-500);
    this.snapshot.revision += 1;
    this.snapshot.updatedAt = now;
    const recoveryResult = {
      old_client_id: oldClientId,
      new_client_id: newClientId,
      player_name: player.name,
      team_name: this.snapshot.lobby.teamName,
      mode: this.snapshot.lobby.mode,
      join_code: this.snapshot.lobby.joinCode,
      creator_transferred: creatorTransferred,
      revision: this.snapshot.revision,
    };
    this.snapshot.identityRecoveryReceipts[recoveryId] = recoveryResult;
    while (Object.keys(this.snapshot.identityRecoveryReceipts).length > 20) {
      delete this.snapshot.identityRecoveryReceipts[Object.keys(this.snapshot.identityRecoveryReceipts)[0]];
    }
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);

    for (const candidate of this.ctx.getWebSockets()) {
      const attachment = candidate.deserializeAttachment() as SocketAttachment | null;
      if (attachment?.role !== "session" || attachment.clientId !== oldClientId) continue;
      this.send(candidate, "admin.session_removed", { message: "Identita hráče byla obnovena na novém zařízení." });
      candidate.close(4002, "Player identity transferred");
    }
    this.broadcastLobbyState();
    if (this.snapshot.lobby.started) await this.broadcastGameState();
    return json(recoveryResult);
  }

  private async deleteAdminSession(): Promise<Response> {
    if (!this.snapshot.lobby.creatorId) return json({ error: "session_not_found" }, 404);
    const result = {
      success: true,
      session_id: this.snapshot.sessionId,
      team_name: this.snapshot.lobby.teamName,
    };
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      try {
        this.send(socket, "admin.session_removed", {
          message: "Týmová relace byla odstraněna administrátorem.",
        });
        socket.close(4001, "Session removed by administrator");
      } catch {
        // Storage deletion remains authoritative even if a stale socket cannot be notified.
      }
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.snapshot = defaultSnapshot();
    return json(result);
  }

  private async adminOverview(): Promise<Response> {
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const sessionIds = [...new Set([
      ...Object.values(directory.teamKeys),
      ...Object.values(directory.creatorKeys),
      ...Object.values(directory.joinCodes),
    ])].filter((sessionId) => SESSION_ID_PATTERN.test(sessionId));
    const snapshots = await Promise.all(sessionIds.map(async (sessionId) => {
      try {
        const response = await this.runtimeEnv.GAME_SESSIONS.getByName(sessionId).fetch(
          "https://internal/internal/admin/snapshot",
          { headers: { "X-EscapeBot-Internal-Admin": "1" } },
        );
        return response.ok ? await response.json<Record<string, unknown>>() : null;
      } catch {
        return null;
      }
    }));
    const teams = snapshots
      .filter((snapshot): snapshot is Record<string, unknown> => snapshot !== null)
      .sort((left, right) => String(left.team_name || "").localeCompare(String(right.team_name || ""), "cs"));
    const puzzleCatalog = await this.puzzleCatalog();
    const terminals = Object.values(directory.terminalDevices)
      .filter((device) => device.online)
      .map((device) => ({
        id: device.id,
        label: device.label,
        status: device.status === "free" ? "free" : "attached",
        session_id: device.sessionId,
        team_name: teams.find((team) => team.session_id === device.sessionId)?.team_name || "",
        scenario_id: device.scenarioId || "",
        puzzle_id: device.puzzleId,
      }))
      .sort((left, right) => left.label.localeCompare(right.label, "cs"));
    let leaderboard: unknown[] = [];
    if (directory.activeEventId) {
      try {
        const response = await this.runtimeEnv.EVENTS.getByName(directory.activeEventId).fetch(
          "https://internal/internal/event/leaderboard",
          { headers: { "X-EscapeBot-Internal-Admin": "1" } },
        );
        const payload = response.ok ? await response.json<Record<string, unknown>>() : {};
        leaderboard = Array.isArray(payload.entries) ? payload.entries : [];
      } catch {
        leaderboard = [];
      }
    }
    return json({
      cloudflare_limited: true,
      teams,
      leaderboard,
      admin_capabilities: ADMIN_CAPABILITIES,
      resolution_presets: ADMIN_RESOLUTION_PRESETS,
      scenario_catalog: (await this.loadRuntimeGames()).map((game) => ({
        ...game,
        enabled: !directory.disabledGameIds.includes(game.id),
      })),
      scenario_errors: [],
      puzzle_catalog: puzzleCatalog,
      terminals,
      admin_audit: directory.adminAudit,
      display_status: { online: false, mode: "cloudflare", screen: "not_migrated", fullscreen: false, wake_lock: false },
    });
  }

  private adminSessionSnapshot(): Response {
    if (!this.snapshot.lobby.creatorId) return json({ error: "session_not_found" }, 404);
    const state = this.snapshot.gameState;
    const flags = objectRecord(state.flags);
    const connected = this.connectedClientIds();
    const players = Object.values(this.snapshot.lobby.players);
    const playerIds = players.map((player) => player.id);
    const exclusions = objectRecord(state.game_exclusions);
    const results = objectRecord(state.game_results);
    const lineGames = objectRecord(state.interactive_games);
    const triadGames = objectRecord(state.triad_games);
    const now = Date.now();
    const lastActivity = String(state.last_activity_at || this.snapshot.updatedAt || "");
    const lastActivityAt = Date.parse(lastActivity);
    const inactiveSeconds = Number.isFinite(lastActivityAt)
      ? Math.max(0, Math.floor((now - lastActivityAt) / 1000))
      : 0;
    const gameCompleted = Boolean(flags.game_completed);
    const administrativelyEnded = Boolean(flags.administratively_ended);
    const activityStatus = !this.snapshot.lobby.started || gameCompleted || administrativelyEnded
      ? "active"
      : inactiveSeconds >= 3600 ? "abandoned" : inactiveSeconds >= 1800 ? "suspicious" : "active";
    const progress = objectRecord(this.snapshot.scenarioProgress);
    const nodes = Array.isArray(progress.nodes) ? progress.nodes : [];
    const playerGameMetrics = (
      stores: Record<string, any>,
      gameType: "line" | "triad",
    ): Record<string, unknown>[] => Object.entries(stores).flatMap(([gameId, containerValue]) => {
      const container = objectRecord(containerValue);
      const storedPlayers = objectRecord(container.players);
      return playerIds.map((playerId, playerIndex) => {
        const game = objectRecord(Object.keys(storedPlayers).length
          ? storedPlayers[playerId]
          : playerIndex === 0 ? container : {});
        const common = {
          id: gameId,
          player_id: playerId,
          player_name: this.snapshot.lobby.players[playerId]?.name || "Hráč",
          connected: connected.has(playerId),
          excluded: Array.isArray(exclusions[gameId]) && exclusions[gameId].map(String).includes(playerId),
          status: String(game.status || "not_started"),
          result: objectRecord(results[gameId])[playerId] ?? null,
        };
        return gameType === "line"
          ? { ...common, swaps: Number(game.swaps || 0), progress: objectRecord(game.progress) }
          : {
            ...common,
            placements: Number(game.placements || 0),
            completed_orientations: Array.isArray(game.completed_orientations) ? game.completed_orientations : [],
          };
      });
    });
    const timeline = [
      ...(Array.isArray(state.event_history) ? state.event_history : []),
      ...Object.entries(objectRecord(state.checkpoint_states)).flatMap(([checkpointId, checkpointValue]) => {
        const checkpoint = objectRecord(checkpointValue);
        const events: Record<string, unknown>[] = [];
        if (checkpoint.first_scanned_at || checkpoint.found_at) {
          events.push({ at: checkpoint.first_scanned_at || checkpoint.found_at, type: "checkpoint_found", label: checkpointId });
        }
        if (checkpoint.solved_at) events.push({ at: checkpoint.solved_at, type: "checkpoint_solved", label: checkpointId });
        return events;
      }),
    ].sort((left, right) => String(objectRecord(right).at || "").localeCompare(String(objectRecord(left).at || "")));
    return json({
      ...this.lobbyPayload(""),
      score: Number(state.score || 0),
      phase: String(state.phase || "lobby"),
      completed_nodes: nodes.filter((node) => objectRecord(node).status === "complete").length,
      total_nodes: nodes.length,
      progress,
      admin_penalties: Array.isArray(flags.admin_penalties) ? flags.admin_penalties : [],
      admin_score_adjustments: Array.isArray(flags.admin_score_adjustments) ? flags.admin_score_adjustments : [],
      last_activity: lastActivity,
      inactive_seconds: inactiveSeconds,
      activity_status: activityStatus,
      game_completed: gameCompleted,
      administratively_ended: administrativelyEnded,
      out_of_competition: Boolean(flags.out_of_competition),
      end_reason: String(flags.administratively_ended_reason || (gameCompleted ? "completed" : "")),
      administratively_evaluated: Boolean(flags.administratively_evaluated),
      terminal_online: this.ctx.getWebSockets().some((socket) => {
        const attachment = socket.deserializeAttachment() as SocketAttachment | null;
        return attachment?.role === "terminal" && socket.readyState === WebSocket.OPEN;
      }),
      terminal_assignment: String(flags.terminal_assignment || ""),
      terminal_options: [],
      timeline,
      hints_used: objectRecord(state.hints_used),
      puzzle_attempts: objectRecord(state.puzzle_attempts),
      puzzle_telemetry: [],
      recent_messages: this.snapshot.chatHistory.slice(-8),
      support_chat: this.snapshot.chatHistory.filter((item) => item.channel === supportChannelId(this.snapshot.scenarioProgress)),
      admin_support_joined: false,
      game_metrics: {
        line: playerGameMetrics(lineGames, "line"),
        karel: [],
        sokoban: [],
        triad: playerGameMetrics(triadGames, "triad"),
        archive: [],
      },
    });
  }

  private async resumeLobby(
    socket: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.snapshot.lobby.creatorId) {
      await this.sendAuthoritativeSnapshot(socket);
      return;
    }
    const requestedSession = cleanText(payload.session_id || this.snapshot.sessionId, 128);
    if (
      requestedSession !== this.snapshot.sessionId ||
      !this.isActiveLobbyPlayer(attachment.clientId)
    ) {
      this.send(socket, "lobby.error", { message: "Uloženou týmovou relaci se nepodařilo obnovit." });
      return;
    }
    this.broadcastLobbyState();
    if (this.snapshot.lobby.started) await this.sendAuthoritativeSnapshot(socket, false);
  }

  private async leaveLobby(
    socket: WebSocket,
    attachment: SocketAttachment,
    message: ProtocolMessage,
  ): Promise<void> {
    await this.serializeState(async () => {
      const operationId = cleanText(message.operation_id, 128);
      if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) {
        this.send(socket, "lobby.error", { message: "Odchodu ze hry chybí platné operation_id." }, message.request_id);
        return;
      }
      const receiptKey = `lobby-leave:${attachment.clientId}:${operationId}`;
      const previous = this.snapshot.operationReceipts[receiptKey]?.[0];
      if (previous) {
        this.send(socket, "lobby.left", { ...objectRecord(previous.payload), changed: false }, message.request_id, operationId);
        return;
      }
      if (attachment.role !== "session" || !this.isActiveLobbyPlayer(attachment.clientId)) {
        this.send(socket, "lobby.error", { message: "Odchod může potvrdit pouze aktivní hráč této relace." }, message.request_id, operationId);
        return;
      }

      const now = new Date().toISOString();
      const oldCreatorId = this.snapshot.lobby.creatorId;
      const player = this.snapshot.lobby.players[attachment.clientId];
      player.leftAt = now;
      const activePlayers = this.activeLobbyPlayers().sort((left, right) => left.joinedAt.localeCompare(right.joinedAt));
      const creatorTransferred = oldCreatorId === attachment.clientId && activePlayers.length > 0;
      if (creatorTransferred) this.snapshot.lobby.creatorId = activePlayers[0].id;

      const flags = { ...objectRecord(this.snapshot.gameState.flags) };
      const history = Array.isArray(this.snapshot.gameState.event_history)
        ? [...this.snapshot.gameState.event_history]
        : [];
      history.push({
        at: now,
        type: "lobby.leave",
        details: { player_id: attachment.clientId, player_name: player.name, remaining_players: activePlayers.length },
      });
      let gameEnded = false;
      let penalty = 0;
      let score = Number(this.snapshot.gameState.score || 0);
      if (
        !activePlayers.length &&
        this.snapshot.lobby.started &&
        !flags.game_completed &&
        !flags.administratively_ended
      ) {
        penalty = 100;
        score -= penalty;
        gameEnded = true;
        flags.administratively_ended = true;
        flags.administratively_ended_at = now;
        flags.administratively_ended_reason = "abandoned";
        flags.deadline_choice_pending = false;
        const adjustment = {
          delta: -penalty,
          amount: penalty,
          reason: "Poslední aktivní hráč opustil hru",
          at: now,
          score_before: score + penalty,
          score_after: score,
          automatic: true,
        };
        flags.admin_score_adjustments = [
          ...(Array.isArray(flags.admin_score_adjustments) ? flags.admin_score_adjustments : []),
          adjustment,
        ];
        flags.admin_penalties = [
          ...(Array.isArray(flags.admin_penalties) ? flags.admin_penalties : []),
          adjustment,
        ];
      }
      if (!activePlayers.length) this.snapshot.lobby.joinCode = null;
      const gameState = { ...this.snapshot.gameState, score, flags, event_history: history.slice(-500) };
      const scenario = this.snapshot.lobby.started ? await this.loadScenario(this.snapshot.lobby.scenarioId) : null;
      const result = {
        success: true,
        changed: true,
        session_id: this.snapshot.sessionId,
        player_id: attachment.clientId,
        left_at: now,
        remaining_players: activePlayers.length,
        creator_id: activePlayers.length ? this.snapshot.lobby.creatorId : "",
        creator_transferred: creatorTransferred,
        game_ended: gameEnded,
      };
      this.snapshot = {
        ...this.snapshot,
        revision: this.snapshot.revision + 1,
        gameState,
        scenarioProgress: scenario ? buildScenarioProgress(scenario, gameState) : this.snapshot.scenarioProgress,
        deadlineAt: gameEnded ? null : this.snapshot.deadlineAt,
        deadlineKind: gameEnded ? null : this.snapshot.deadlineKind,
        updatedAt: now,
      };
      this.snapshot.operationReceipts[receiptKey] = [{ type: "lobby.left", payload: result }];
      while (Object.keys(this.snapshot.operationReceipts).length > 500) {
        delete this.snapshot.operationReceipts[Object.keys(this.snapshot.operationReceipts)[0]];
      }
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
      if (gameEnded) await this.scheduleNextAlarm();

      try {
        const directoryResponse = await this.runtimeEnv.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
          "https://internal/internal/lobby/member-left",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Session": "1" },
            body: JSON.stringify({
              session_id: this.snapshot.sessionId,
              player_id: attachment.clientId,
              old_creator_id: oldCreatorId,
              new_creator_id: this.snapshot.lobby.creatorId,
              last_player: activePlayers.length === 0,
            }),
          },
        );
        await directoryResponse.text();
      } catch {
        // The authoritative membership remains in this session snapshot.
      }

      this.broadcastLobbyState();
      if (gameEnded) {
        this.broadcast("score.update", { score, delta: -penalty, bonus: 0, penalty, reason: "abandonment_penalty" });
        this.broadcast("operations.stopped", {
          reason: "abandoned",
          penalty,
          message: "Poslední aktivní hráč opustil hru; relace byla ukončena jako opuštěná.",
        });
      }
      if (scenario) {
        await this.broadcastGameState(scenario);
        this.broadcast("scenario.progress", this.snapshot.scenarioProgress);
      }
      for (const candidate of this.ctx.getWebSockets()) {
        const candidateAttachment = candidate.deserializeAttachment() as SocketAttachment | null;
        if (candidateAttachment?.role === "session" && candidateAttachment.clientId === attachment.clientId) {
          this.send(candidate, "lobby.left", result, message.request_id, operationId);
        }
      }
    });
  }

  private async startLobby(socket: WebSocket, attachment: SocketAttachment): Promise<void> {
    await this.serializeState(() => this.startLobbyMutation(socket, attachment));
  }

  private async startLobbyMutation(socket: WebSocket, attachment: SocketAttachment): Promise<void> {
    if (attachment.clientId !== this.snapshot.lobby.creatorId) {
      this.send(socket, "lobby.error", { message: "Hru může spustit pouze zakladatel týmu." });
      return;
    }
    if (this.snapshot.lobby.started) {
      await this.sendAuthoritativeSnapshot(socket);
      return;
    }
    const now = new Date().toISOString();
    const gameDurationMinutes = boundedInteger(this.runtimeEnv.GAME_DURATION_MINUTES, 165, 15, 720);
    await this.loadScenario(this.snapshot.lobby.scenarioId);
    let startClaim: Record<string, unknown>;
    try {
      startClaim = await this.claimEventStartForSession(this.snapshot.lobby.scenarioId, gameDurationMinutes);
    } catch {
      this.send(socket, "lobby.error", { message: "Časová pravidla eventu se nepodařilo ověřit. Start je dočasně zablokován." });
      return;
    }
    if (startClaim.start_allowed !== true) {
      this.send(socket, "lobby.error", { message: String(startClaim.reason || "Start nyní není možný.") });
      return;
    }
    await this.commitLobbyStart(
      now,
      startClaim.closing_at ? String(startClaim.closing_at) : "",
      attachment.clientId,
      false,
    );
  }

  private async commitLobbyStart(
    now: string,
    closingAt: string,
    actorId: string,
    automatic: boolean,
  ): Promise<void> {
    if (this.snapshot.lobby.started) return;
    const gameDurationMinutes = boundedInteger(this.runtimeEnv.GAME_DURATION_MINUTES, 165, 15, 720);
    const scenario = await this.loadScenario(this.snapshot.lobby.scenarioId);
    const adjustment = teamSizeAdjustment(this.snapshot.lobby.mode, this.snapshot.lobby.maxPlayers);
    const startedScenario = startScenario(scenario, adjustment, now, this.runtimeActor(actorId));
    const preStartHistory = Array.isArray(this.snapshot.gameState.event_history)
      ? this.snapshot.gameState.event_history
      : [];
    const startedHistory = Array.isArray(startedScenario.state.event_history)
      ? startedScenario.state.event_history
      : [];
    startedScenario.state.event_history = [...preStartHistory, ...startedHistory].slice(-500);
    const nominalDeadlineAt = Date.parse(now) + gameDurationMinutes * 60_000;
    const deadlineAt = closingAt
      ? Math.min(nominalDeadlineAt, Date.parse(closingAt))
      : nominalDeadlineAt;
    startedScenario.state.flags.game_deadline_at = new Date(deadlineAt).toISOString();
    const initialMessages = startedScenario.messages
      .filter((message) => message.type === "bot.message")
      .map((message) => ({ role: "bot", ...message.payload }));
    this.snapshot = {
      ...this.snapshot,
      revision: this.snapshot.revision + 1,
      lobby: { ...this.snapshot.lobby, started: true, appliedScoreAdjustment: adjustment },
      chatHistory: initialMessages,
      gameState: startedScenario.state,
      scenarioProgress: buildScenarioProgress(scenario, startedScenario.state),
      deadlineAt,
      deadlineKind: "game",
      updatedAt: now,
    };
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    await this.ctx.storage.setAlarm(deadlineAt);
    this.broadcastLobbyState();
    if (automatic) {
      this.broadcast("queue.auto_started", { message: "Váš rezervovaný čas nastal. Hra byla automaticky spuštěna." });
    }
    for (const candidate of this.ctx.getWebSockets()) await this.sendAuthoritativeSnapshot(candidate, false, scenario);
  }

  private async autoStartLobby(payload: Record<string, unknown>): Promise<Response> {
    if (!this.snapshot.lobby.creatorId) return json({ error: "session_not_found" }, 404);
    if (this.snapshot.lobby.started) return json({ changed: false, started: true });
    const closingAt = cleanText(payload.closing_at, 64);
    if (closingAt && !Number.isFinite(Date.parse(closingAt))) return json({ error: "invalid_closing_at" }, 400);
    await this.commitLobbyStart(
      new Date().toISOString(),
      closingAt,
      this.snapshot.lobby.creatorId,
      true,
    );
    return json({ changed: true, started: true });
  }

  private async updateOwnStartQueue(
    socket: WebSocket,
    attachment: SocketAttachment,
    enqueue: boolean,
  ): Promise<void> {
    if (!this.isActiveLobbyPlayer(attachment.clientId)) {
      this.send(socket, "lobby.error", { message: "Nejprve se připojte k týmové lobby." });
      return;
    }
    if (this.snapshot.lobby.mode !== "team" || this.snapshot.lobby.started) {
      this.send(socket, "lobby.error", { message: "Do fronty lze zařadit pouze čekající tým." });
      return;
    }
    const response = await this.runtimeEnv.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
      "https://internal/internal/event/start-queue",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Session": "1" },
        body: JSON.stringify({
          action: enqueue ? "enqueue" : "dequeue",
          session_id: this.snapshot.sessionId,
          game_id: this.snapshot.lobby.scenarioId,
          team_name: this.snapshot.lobby.teamName,
        }),
      },
    );
    const result = await response.json<Record<string, unknown>>();
    if (!response.ok) this.send(socket, "lobby.error", { message: String(result.message || result.error || "Frontu se nepodařilo změnit.") });
  }

  private async serializeDirectory<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.directoryQueue;
    let release: () => void = () => {};
    this.directoryQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async serializeState<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.stateQueue;
    let release: () => void = () => {};
    this.stateQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }

  private async handleTerminalClaim(
    socket: WebSocket,
    attachment: SocketAttachment,
    payload: Record<string, unknown>,
  ): Promise<void> {
    await this.serializeState(async () => {
      if (!this.snapshot.lobby.started || !this.isActiveLobbyPlayer(attachment.clientId)) {
        this.send(socket, "terminal.attach_result", { success: false, reason: "Nejprve se připojte k rozehrané týmové relaci." });
        return;
      }
      const code = cleanText(payload.value, 128).toUpperCase().replace("ESCAPEBOT://TERMINAL/", "");
      if (!TERMINAL_CODE_PATTERN.test(code)) {
        this.send(socket, "terminal.attach_result", { success: false, reason: "Párovací QR terminálu není platný." });
        return;
      }
      const scenario = await this.loadScenario(this.snapshot.lobby.scenarioId);
      const previousGameState = structuredClone(this.snapshot.gameState);
      const eligiblePuzzleIds = Object.keys(objectRecord(scenario.puzzles)).filter(
        (puzzleId) => terminalPuzzleAvailable(scenario, this.snapshot.gameState, puzzleId),
      );
      const response = await this.runtimeEnv.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/terminal/claim",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Terminal": "1" },
          body: JSON.stringify({
            code,
            session_id: this.snapshot.sessionId,
            controller_id: attachment.clientId,
            scenario_id: this.snapshot.lobby.scenarioId,
            eligible_puzzle_ids: eligiblePuzzleIds,
          }),
        },
      );
      const result = await response.json<Record<string, unknown>>();
      if (!response.ok) {
        this.send(socket, "terminal.attach_result", { success: false, reason: String(result.reason || "Terminál nelze odemknout.") });
        return;
      }
      const puzzleId = String(result.puzzle_id || "");
      const puzzle = objectRecord(objectRecord(scenario.puzzles)[puzzleId]);
      const checkpointId = String(puzzle.checkpoint_id || "");
      let activationMessages: Array<{ type: string; payload: Record<string, unknown> }> = [];
      if (!Object.hasOwn(objectRecord(this.snapshot.gameState.checkpoint_states), checkpointId)) {
        const checkpoint = objectRecord(objectRecord(scenario.checkpoints)[checkpointId]);
        const activation = applyScenarioCommand(
          scenario,
          this.snapshot.gameState,
          "qr.detected",
          { value: `escapebot://checkpoint/${String(checkpoint.token || "")}` },
          new Date().toISOString(),
          this.runtimeActor(attachment.clientId),
        );
        this.snapshot.gameState = activation.state;
        activationMessages = activation.messages;
      }
      this.snapshot.gameState.flags = { ...this.snapshot.gameState.flags, terminal_assignment: puzzleId };
      this.snapshot.scenarioProgress = buildScenarioProgress(scenario, this.snapshot.gameState);
      this.snapshot.revision += 1;
      this.snapshot.updatedAt = new Date().toISOString();
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
      const dispatched = await this.runtimeEnv.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/terminal/dispatch-route",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Terminal": "1" },
          body: JSON.stringify({ token: result.attach_token, session_id: this.snapshot.sessionId }),
        },
      );
      if (!dispatched.ok) {
        this.snapshot.gameState = previousGameState;
        this.snapshot.scenarioProgress = buildScenarioProgress(scenario, previousGameState);
        this.snapshot.revision += 1;
        this.snapshot.updatedAt = new Date().toISOString();
        await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
        this.send(socket, "terminal.attach_result", { success: false, reason: "Terminál už není připojený." });
        await this.broadcastGameState(scenario);
        return;
      }
      for (const message of activationMessages) this.broadcastProtocol(message);
      this.send(socket, "terminal.attach_result", {
        success: true,
        session_id: this.snapshot.sessionId,
        team_name: this.snapshot.lobby.teamName,
        controller_name: this.snapshot.lobby.players[attachment.clientId].name,
      });
      await this.broadcastGameState(scenario);
    });
  }

  private async attachTerminal(socket: WebSocket, attachment: SocketAttachment, puzzleId: string): Promise<void> {
    if (!this.snapshot.lobby.started || !this.isActiveLobbyPlayer(attachment.clientId)) {
      socket.close(4003, "Terminal controller is no longer a team member");
      return;
    }
    this.snapshot.gameState.flags = { ...this.snapshot.gameState.flags, terminal_assignment: puzzleId };
    this.snapshot.terminalReleaseAt = null;
    this.snapshot.revision += 1;
    this.snapshot.updatedAt = new Date().toISOString();
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    this.send(socket, "terminal.attached", {
      success: true,
      session_id: this.snapshot.sessionId,
      team_name: this.snapshot.lobby.teamName,
      controller_name: this.snapshot.lobby.players[attachment.clientId].name,
    });
    await this.sendAuthoritativeSnapshot(socket, false);
    await this.broadcastGameState();
  }

  private async releaseTerminalById(terminalId: string, reason: string, notifyDirectory = true): Promise<void> {
    const terminals = this.ctx.getWebSockets().filter((candidate) => {
      const attachment = candidate.deserializeAttachment() as SocketAttachment | null;
      return attachment?.role === "terminal" && (!terminalId || attachment.terminalId === terminalId);
    });
    for (const terminal of terminals) {
      if (terminal.readyState === WebSocket.OPEN) this.send(terminal, "terminal.released", { reason });
      terminal.close(4003, "Terminal released");
    }
    const remaining = this.ctx.getWebSockets().some((candidate) => {
      if (terminals.includes(candidate)) return false;
      const attachment = candidate.deserializeAttachment() as SocketAttachment | null;
      return attachment?.role === "terminal" && candidate.readyState === WebSocket.OPEN;
    });
    if (!remaining && this.snapshot.gameState.flags.terminal_assignment) {
      const flags = { ...this.snapshot.gameState.flags };
      delete flags.terminal_assignment;
      this.snapshot.gameState = { ...this.snapshot.gameState, flags };
      this.snapshot.terminalReleaseAt = null;
      this.snapshot.revision += 1;
      this.snapshot.updatedAt = new Date().toISOString();
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
      await this.scheduleNextAlarm();
      await this.broadcastGameState();
    }
    if (notifyDirectory) {
      for (const terminal of terminals) {
        const attachment = terminal.deserializeAttachment() as SocketAttachment | null;
        if (attachment?.terminalId) await this.notifyTerminalReleased(attachment.terminalId);
      }
    }
  }

  private async notifyTerminalReleased(terminalId: string): Promise<void> {
    await this.runtimeEnv.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
      "https://internal/internal/terminal/released",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Terminal": "1" },
        body: JSON.stringify({ terminal_id: terminalId, session_id: this.snapshot.sessionId }),
      },
    );
  }

  private async scheduleTerminalRelease(scenario: ScenarioDocument): Promise<void> {
    const puzzleId = String(this.snapshot.gameState.flags.terminal_assignment || "");
    if (!puzzleId || this.snapshot.terminalReleaseAt !== null) return;
    const puzzle = objectRecord(objectRecord(scenario.puzzles)[puzzleId]);
    const checkpoint = objectRecord(objectRecord(this.snapshot.gameState.checkpoint_states)[String(puzzle.checkpoint_id || "")]);
    if (checkpoint.status !== "solved") return;
    const delaySeconds = String(puzzle.type || "") === "finale" ? Number(puzzle.countdown_seconds || 10) + 8.5 : 3.5;
    this.snapshot.terminalReleaseAt = Date.now() + Math.round(delaySeconds * 1000);
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    await this.scheduleNextAlarm();
  }

  private async scheduleNextAlarm(): Promise<void> {
    const candidates = [this.snapshot.deadlineAt, this.snapshot.terminalReleaseAt]
      .filter((value): value is number => value !== null);
    if (candidates.length) await this.ctx.storage.setAlarm(Math.min(...candidates));
    else await this.ctx.storage.deleteAlarm();
  }

  private async handleGameCommand(
    socket: WebSocket,
    attachment: SocketAttachment,
    message: ProtocolMessage,
  ): Promise<void> {
    await this.serializeState(async () => {
      if (!this.snapshot.lobby.started || !this.isActiveLobbyPlayer(attachment.clientId)) {
        this.send(socket, "command.rejected", { reason: "Nejprve spusťte týmovou hru." }, message.request_id, message.operation_id);
        return;
      }
      if (message.type === "player.message" && !message.operation_id) {
        const definition = await this.loadScenario(this.snapshot.lobby.scenarioId);
        if (supportChannelId(definition) === String(message.payload?.channel || "") && supportChannelId(definition)) message.operation_id = crypto.randomUUID();
      }
      const operationId = String(message.operation_id || "");
      if (!operationId || operationId.length > 128) {
        this.send(socket, "command.rejected", { reason: "Hernímu příkazu chybí platné operation_id." }, message.request_id, operationId || undefined);
        return;
      }
      const receiptKey = `${attachment.clientId}:${operationId}`;
      const receipt = this.snapshot.operationReceipts[receiptKey]
        ?? this.snapshot.operationReceipts[operationId];
      if (receipt) {
        for (const response of receipt) this.sendProtocol(socket, response);
        return;
      }

      const scenario = await this.loadScenario(this.snapshot.lobby.scenarioId);
      const payload = message.payload ?? {};
      const now = new Date().toISOString();
      const wasCompleted = Boolean(objectRecord(this.snapshot.gameState.flags).game_completed);
      const result = applyScenarioCommand(
        scenario,
        this.snapshot.gameState,
        message.type,
        payload,
        now,
        this.runtimeActor(attachment.clientId),
      );
      if (message.type === "offline.event" && !result.messages.some(response => response.type === "command.rejected")) result.messages.push({type:"offline.accepted",payload:{sequence:payload.sequence}});
      const completedNow = !wasCompleted && Boolean(objectRecord(result.state.flags).game_completed);
      if (completedNow) finalizeCompletedScore(result.state, result.messages, message.type === "offline.event" ? new Date(Number(payload.at)).toISOString() : now);
      const senderName = this.snapshot.lobby.players[attachment.clientId]?.name || "Hráč";
      let teamMessage: ProtocolMessage | null = null;
      if (message.type === "player.message") {
        const text = cleanText(payload.text, 1000);
        const channel = cleanText(payload.channel || "general", 64);
        if (text) {
          this.snapshot.chatHistory.push({
            role: "player",
            channel,
            text,
            sender: senderName,
            at: now,
          });
          teamMessage = {
            type: "team.player_message",
            payload: { client_id: attachment.clientId, channel, text, sender: senderName },
          };
        }
      }
      for (const response of result.messages) {
        if (response.type === "bot.message") {
          this.snapshot.chatHistory.push({ role: "bot", ...response.payload });
        }
      }

      this.snapshot.gameState = result.state;
      this.snapshot.scenarioProgress = buildScenarioProgress(scenario, result.state);
      this.snapshot.revision += 1;
      this.snapshot.updatedAt = now;
      const responses: ProtocolMessage[] = [
        ...result.messages.map((response) => ({
          ...response,
          ...(message.request_id ? { request_id: message.request_id } : {}),
          operation_id: operationId,
        })),
        {
          type: "game.state",
          payload: this.gameStatePayload(
            this.presentState(scenario, attachment, now),
          ),
          operation_id: operationId,
        },
        {
          type: "scenario.progress",
          payload: this.snapshot.scenarioProgress,
          operation_id: operationId,
        },
      ];
      this.snapshot.operationReceipts[receiptKey] = responses;
      while (Object.keys(this.snapshot.operationReceipts).length > 500) {
        delete this.snapshot.operationReceipts[Object.keys(this.snapshot.operationReceipts)[0]];
      }
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
      if (completedNow) {
        await this.releaseEventStartForSession();
        await this.publishFinalResult(false);
      }
      await this.scheduleTerminalRelease(scenario);

      if (teamMessage) this.broadcastProtocol(teamMessage, socket);
      for (const response of responses) {
        this.sendProtocol(socket, response);
        if (!new Set(["line_game.result", "game.state"]).has(response.type)) {
          this.broadcastProtocol({ type: response.type, payload: response.payload }, socket);
        }
      }
      await this.broadcastGameState(scenario, socket, now);
    });
  }

  private async sendAdminSupportMessage(payload: Record<string, unknown>): Promise<Response> {
    if (!this.snapshot.lobby.creatorId) return json({ error: "session_not_found" }, 404);
    const operationId = cleanText(payload.operation_id, 128);
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) {
      return json({ error: "invalid_operation_id" }, 400);
    }
    const supportScenario = await this.loadScenario(this.snapshot.lobby.scenarioId);
    const supportChannel = supportChannelId(supportScenario);
    const supportSender = (objectRecord(objectRecord(supportScenario.components).intercom).channels || []).find((channel: any) => channel.id === supportChannel)?.sender || "Podpora";
    if (!supportChannel) return json({error:"intercom_support_disabled"},409);
    const receiptKey = `admin-support:${operationId}`;
    const previous = this.snapshot.operationReceipts[receiptKey]?.[0];
    if (previous) {
      return json({
        changed: false,
        session_id: this.snapshot.sessionId,
        team_name: this.snapshot.lobby.teamName,
        revision: this.snapshot.revision,
        support_chat: this.snapshot.chatHistory.filter((item) => item.channel === supportChannelId(this.snapshot.scenarioProgress)),
      });
    }
    const text = cleanText(payload.text, 500);
    if (!text) return json({ error: "empty_support_message" }, 400);
    const now = new Date().toISOString();
    const message = {
      role: "bot",
      channel: supportChannel,
      text,
      sender: supportSender,
      at: now,
    };
    this.snapshot.chatHistory.push(message);
    this.snapshot.revision += 1;
    this.snapshot.updatedAt = now;
    this.snapshot.operationReceipts[receiptKey] = [{ type: "bot.message", payload: message }];
    while (Object.keys(this.snapshot.operationReceipts).length > 500) {
      delete this.snapshot.operationReceipts[Object.keys(this.snapshot.operationReceipts)[0]];
    }
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    this.broadcast("bot.message", message);
    return json({
      changed: true,
      session_id: this.snapshot.sessionId,
      team_name: this.snapshot.lobby.teamName,
      revision: this.snapshot.revision,
      support_chat: this.snapshot.chatHistory.filter((item) => item.channel === supportChannelId(this.snapshot.scenarioProgress)),
    });
  }

  private adminOperation(payload: Record<string, unknown>, action: string): { receiptKey: string } | null {
    const operationId = cleanText(payload.operation_id, 128);
    return /^[A-Za-z0-9._:-]{1,128}$/.test(operationId)
      ? { receiptKey: `admin-${action}:${operationId}` }
      : null;
  }

  private async changeAdminCheckpoint(payload: Record<string, unknown>): Promise<Response> {
    const operation = this.adminOperation(payload, "checkpoint");
    if (!operation) return json({ error: "invalid_operation_id" }, 400);
    const previous = this.snapshot.operationReceipts[operation.receiptKey]?.[0];
    if (previous) {
      return json({ ...objectRecord(previous.payload), changed: false, session_id: this.snapshot.sessionId, revision: this.snapshot.revision });
    }
    const flags = objectRecord(this.snapshot.gameState.flags);
    if (!this.snapshot.lobby.started || flags.game_completed || flags.administratively_ended) {
      return json({ error: "session_not_active", message: "Postup lze měnit pouze v aktivní hře." }, 409);
    }
    const checkpointId = cleanText(payload.checkpoint_id, 128);
    const status = cleanText(payload.status, 16);
    const presetId = cleanText(payload.penalty_preset || "technical", 32) as keyof typeof ADMIN_RESOLUTION_PRESETS;
    if (!checkpointId || !new Set(["found", "solved"]).has(status)) {
      return json({ error: "invalid_checkpoint_transition", message: "Neplatný checkpoint nebo cílový stav." }, 400);
    }
    const preset = ADMIN_RESOLUTION_PRESETS[presetId];
    if (!preset) return json({ error: "invalid_penalty_preset", message: "Neznámá předvolba postihu." }, 400);
    try {
      const scenario = await this.loadScenario(this.snapshot.lobby.scenarioId);
      const now = new Date().toISOString();
      const mutation = applyAdminCheckpointTransition(
        scenario,
        this.snapshot.gameState,
        {
          checkpointId,
          status: status as "found" | "solved",
          presetId,
          presetLabel: preset.label,
          penalty: preset.penalty,
        },
        now,
        this.runtimeActor(this.snapshot.lobby.creatorId),
      );
      for (const message of mutation.messages) {
        if (message.type === "bot.message") this.snapshot.chatHistory.push({ role: "bot", ...message.payload });
      }
      this.snapshot.gameState = mutation.state;
      this.snapshot.scenarioProgress = buildScenarioProgress(scenario, mutation.state);
      this.snapshot.revision += 1;
      this.snapshot.updatedAt = now;
      this.snapshot.operationReceipts[operation.receiptKey] = [{ type: "admin.checkpoint", payload: mutation.result }];
      while (Object.keys(this.snapshot.operationReceipts).length > 500) {
        delete this.snapshot.operationReceipts[Object.keys(this.snapshot.operationReceipts)[0]];
      }
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
      for (const message of mutation.messages) {
        if (!message.type.startsWith("admin.")) this.broadcastProtocol(message);
      }
      await this.broadcastGameState(scenario, undefined, now);
      this.broadcast("scenario.progress", this.snapshot.scenarioProgress);
      return json({ ...mutation.result, session_id: this.snapshot.sessionId, revision: this.snapshot.revision });
    } catch (error) {
      return json({ error: "checkpoint_transition_failed", message: error instanceof Error ? error.message : "Postup se nepodařilo změnit." }, 400);
    }
  }

  private async resetAdminGame(payload: Record<string, unknown>): Promise<Response> {
    const operation = this.adminOperation(payload, "game-reset");
    if (!operation) return json({ error: "invalid_operation_id" }, 400);
    const previous = this.snapshot.operationReceipts[operation.receiptKey]?.[0];
    if (previous) {
      return json({ ...objectRecord(previous.payload), changed: false, session_id: this.snapshot.sessionId, revision: this.snapshot.revision });
    }
    const flags = objectRecord(this.snapshot.gameState.flags);
    if (!this.snapshot.lobby.started || flags.game_completed || flags.administratively_ended) {
      return json({ error: "session_not_active", message: "Minihru lze restartovat pouze v aktivní hře." }, 409);
    }
    const puzzleId = cleanText(payload.puzzle_id, 128);
    if (!puzzleId) return json({ error: "invalid_puzzle_id" }, 400);
    try {
      const scenario = await this.loadScenario(this.snapshot.lobby.scenarioId);
      const now = new Date().toISOString();
      const mutation = applyAdminGameReset(
        scenario,
        this.snapshot.gameState,
        puzzleId,
        now,
        this.runtimeActor(this.snapshot.lobby.creatorId),
      );
      for (const message of mutation.messages) {
        if (message.type === "bot.message") this.snapshot.chatHistory.push({ role: "bot", ...message.payload });
      }
      this.snapshot.gameState = mutation.state;
      this.snapshot.scenarioProgress = buildScenarioProgress(scenario, mutation.state);
      this.snapshot.revision += 1;
      this.snapshot.updatedAt = now;
      this.snapshot.operationReceipts[operation.receiptKey] = [{ type: "admin.game_reset", payload: mutation.result }];
      while (Object.keys(this.snapshot.operationReceipts).length > 500) {
        delete this.snapshot.operationReceipts[Object.keys(this.snapshot.operationReceipts)[0]];
      }
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
      for (const message of mutation.messages) {
        if (!message.type.startsWith("admin.")) this.broadcastProtocol(message);
      }
      await this.broadcastGameState(scenario, undefined, now);
      this.broadcast("scenario.progress", this.snapshot.scenarioProgress);
      return json({ ...mutation.result, session_id: this.snapshot.sessionId, revision: this.snapshot.revision });
    } catch (error) {
      return json({ error: "game_reset_failed", message: error instanceof Error ? error.message : "Minihru se nepodařilo restartovat." }, 400);
    }
  }

  private async extendAdminSession(payload: Record<string, unknown>): Promise<Response> {
    const operation = this.adminOperation(payload, "extend");
    if (!operation) return json({ error: "invalid_operation_id" }, 400);
    if (this.snapshot.operationReceipts[operation.receiptKey]) {
      return json({ changed: false, session_id: this.snapshot.sessionId, revision: this.snapshot.revision });
    }
    const flags = objectRecord(this.snapshot.gameState.flags);
    if (!this.snapshot.lobby.started || flags.game_completed || flags.administratively_ended || this.snapshot.deadlineKind !== "game") {
      return json({ error: "session_not_active", message: "Ukončenou nebo neaktivní hru už nelze prodloužit." }, 409);
    }
    const minutes = Number(payload.minutes);
    if (!new Set([5, 10, 15, 30, 45, 60]).has(minutes)) {
      return json({ error: "invalid_extension", message: "Nepovolená délka prodloužení." }, 400);
    }
    const now = new Date().toISOString();
    this.snapshot.deadlineAt = Math.max(Date.now(), Number(this.snapshot.deadlineAt || 0)) + minutes * 60_000;
    flags.game_deadline_at = new Date(this.snapshot.deadlineAt).toISOString();
    flags.deadline_extension_minutes = Number(flags.deadline_extension_minutes || 0) + minutes;
    const actions = Array.isArray(flags.admin_actions) ? flags.admin_actions : [];
    actions.push({ action: "session_extend", label: `Prodloužení hry o ${minutes} minut`, minutes, at: now });
    flags.admin_actions = actions;
    this.snapshot.gameState.flags = flags;
    this.snapshot.revision += 1;
    this.snapshot.updatedAt = now;
    this.snapshot.operationReceipts[operation.receiptKey] = [{ type: "admin.session_extend", payload: { minutes } }];
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    await this.scheduleNextAlarm();
    this.broadcast("bot.message", { text: `Game Master prodloužil čas hry o ${minutes} minut.`, mood: "positive", channel: "general" });
    await this.broadcastGameState();
    return json({ changed: true, session_id: this.snapshot.sessionId, revision: this.snapshot.revision, deadline_at: flags.game_deadline_at });
  }

  private async endAdminSession(payload: Record<string, unknown>): Promise<Response> {
    const operation = this.adminOperation(payload, "end");
    if (!operation) return json({ error: "invalid_operation_id" }, 400);
    if (this.snapshot.operationReceipts[operation.receiptKey]) {
      return json({ changed: false, session_id: this.snapshot.sessionId, revision: this.snapshot.revision });
    }
    const flags = objectRecord(this.snapshot.gameState.flags);
    if (!this.snapshot.lobby.started || flags.game_completed || flags.administratively_ended) {
      return json({ error: "session_not_active", message: "Hra už je ukončena." }, 409);
    }
    const reason = cleanText(payload.reason || "manual", 32);
    const labels: Record<string, string> = {
      abandoned: "Opuštěná hra",
      technical: "Ukončeno kvůli technické závadě",
      manual: "Ručně ukončeno Game Masterem",
    };
    if (!labels[reason]) return json({ error: "invalid_end_reason", message: "Neplatný důvod ukončení." }, 400);
    const now = new Date().toISOString();
    const penalty = reason === "abandoned" ? 100 : 0;
    if (penalty) {
      this.snapshot.gameState.score = Number(this.snapshot.gameState.score || 0) - penalty;
      const adjustment = { delta: -penalty, amount: penalty, reason: labels[reason], at: now };
      const penalties = Array.isArray(flags.admin_penalties) ? flags.admin_penalties : [];
      const adjustments = Array.isArray(flags.admin_score_adjustments) ? flags.admin_score_adjustments : [];
      penalties.push(adjustment);
      adjustments.push(adjustment);
      flags.admin_penalties = penalties;
      flags.admin_score_adjustments = adjustments;
    }
    flags.administratively_ended = true;
    flags.administratively_ended_at = now;
    flags.administratively_ended_reason = reason;
    flags.deadline_choice_pending = false;
    const actions = Array.isArray(flags.admin_actions) ? flags.admin_actions : [];
    actions.push({ action: "session_end", label: labels[reason], penalty, at: now });
    flags.admin_actions = actions;
    this.snapshot.gameState.flags = flags;
    this.snapshot.deadlineAt = null;
    this.snapshot.deadlineKind = null;
    this.snapshot.revision += 1;
    this.snapshot.updatedAt = now;
    this.snapshot.operationReceipts[operation.receiptKey] = [{ type: "admin.session_end", payload: { reason, penalty } }];
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    await this.releaseEventStartForSession();
    await this.scheduleNextAlarm();
    if (penalty) this.broadcast("score.update", { score: this.snapshot.gameState.score, delta: -penalty, penalty, reason: "admin_session_end", description: labels[reason] });
    this.broadcast("operations.stopped", { message: `${labels[reason]}. Výsledek týmu je připraven k vyhodnocení.` });
    await this.broadcastGameState();
    await this.releaseTerminalById("", "Hra byla ukončena. Terminál je znovu volný.");
    return json({ changed: true, session_id: this.snapshot.sessionId, revision: this.snapshot.revision, reason, penalty });
  }

  private async adjustAdminScore(payload: Record<string, unknown>): Promise<Response> {
    const operation = this.adminOperation(payload, "score-adjustment");
    if (!operation) return json({ error: "invalid_operation_id" }, 400);
    if (this.snapshot.operationReceipts[operation.receiptKey]) {
      return json({ changed: false, session_id: this.snapshot.sessionId, revision: this.snapshot.revision, score: this.snapshot.gameState.score });
    }
    const flags = objectRecord(this.snapshot.gameState.flags);
    if (!this.snapshot.lobby.creatorId) return json({ error: "session_not_found" }, 404);
    if (flags.result_score_finalized_at || flags.event_result_published_at) {
      return json({ error: "result_finalized", message: "Uzavřený soutěžní výsledek už nelze měnit." }, 409);
    }
    const delta = Number(payload.delta);
    const reason = cleanText(payload.reason, 160);
    if (!Number.isInteger(delta) || delta === 0 || Math.abs(delta) > 1000) {
      return json({ error: "invalid_score_adjustment", message: "Bodová úprava musí být celé číslo od −1000 do +1000." }, 400);
    }
    if (!reason) return json({ error: "score_reason_required", message: "U bodové úpravy je povinný důvod." }, 400);
    const now = new Date().toISOString();
    const scoreBefore = Number(this.snapshot.gameState.score || 0);
    this.snapshot.gameState.score = scoreBefore + delta;
    const adjustment = { delta, amount: Math.abs(delta), reason, at: now, score_before: scoreBefore, score_after: this.snapshot.gameState.score };
    const adjustments = Array.isArray(flags.admin_score_adjustments) ? flags.admin_score_adjustments : [];
    adjustments.push(adjustment);
    flags.admin_score_adjustments = adjustments;
    if (delta < 0) {
      const penalties = Array.isArray(flags.admin_penalties) ? flags.admin_penalties : [];
      penalties.push(adjustment);
      flags.admin_penalties = penalties;
    }
    this.snapshot.gameState.flags = flags;
    this.snapshot.revision += 1;
    this.snapshot.updatedAt = now;
    this.snapshot.operationReceipts[operation.receiptKey] = [{ type: "admin.score_adjustment", payload: { delta, reason } }];
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    this.broadcast("score.update", { score: this.snapshot.gameState.score, delta, bonus: Math.max(0, delta), penalty: Math.max(0, -delta), reason: "admin_score_adjustment", description: reason });
    this.broadcast("bot.message", { text: `Administrátorská úprava ${delta > 0 ? "+" : ""}${delta} bodů: ${reason}`, mood: delta > 0 ? "positive" : "tense", channel: "general" });
    await this.broadcastGameState();
    return json({ changed: true, session_id: this.snapshot.sessionId, revision: this.snapshot.revision, score: this.snapshot.gameState.score });
  }

  private async stopSessionOperations(payload: Record<string, unknown>): Promise<Response> {
    const operationId = cleanText(payload.operation_id, 128);
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) {
      return json({ error: "invalid_operation_id" }, 400);
    }
    const receiptKey = `admin-operations:${operationId}`;
    if (this.snapshot.operationReceipts[receiptKey]) {
      return json({ changed: false, session_id: this.snapshot.sessionId, revision: this.snapshot.revision });
    }
    const flags = objectRecord(this.snapshot.gameState.flags);
    const changed = this.snapshot.lobby.started && !flags.game_completed && !flags.administratively_ended;
    const now = new Date().toISOString();
    if (changed) {
      flags.administratively_ended = true;
      flags.administratively_ended_at = now;
      flags.administratively_ended_reason = "manual";
      flags.deadline_choice_pending = false;
      const actions = Array.isArray(flags.admin_actions) ? flags.admin_actions : [];
      actions.push({ action: "operations_stop", label: "Globální zastavení herního provozu", at: now });
      flags.admin_actions = actions;
      this.snapshot.gameState.flags = flags;
      this.snapshot.deadlineAt = null;
      this.snapshot.deadlineKind = null;
      this.snapshot.revision += 1;
      this.snapshot.updatedAt = now;
    }
    this.snapshot.operationReceipts[receiptKey] = [{
      type: "operations.stopped",
      payload: { message: "Herní provoz byl ukončen Game Masterem. Výsledek týmu je připraven k vyhodnocení." },
    }];
    while (Object.keys(this.snapshot.operationReceipts).length > 500) {
      delete this.snapshot.operationReceipts[Object.keys(this.snapshot.operationReceipts)[0]];
    }
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    if (changed) {
      await this.scheduleNextAlarm();
      this.broadcast("operations.stopped", {
        message: "Herní provoz byl ukončen Game Masterem. Výsledek týmu je připraven k vyhodnocení.",
      });
      await this.broadcastGameState();
      await this.releaseTerminalById("", "Herní provoz byl ukončen. Terminál je znovu volný.");
    }
    return json({ changed, session_id: this.snapshot.sessionId, revision: this.snapshot.revision });
  }

  private async publishFinalResult(administrative: boolean): Promise<Response> {
    const flags = objectRecord(this.snapshot.gameState.flags);
    const eventId = this.snapshot.lobby.eventId;
    if (!eventId) return json({ error: "session_has_no_event" }, 409);
    if (!flags.result_score_finalized_at) {
      flags.result_score = flags.competition_score === undefined
        ? Math.round(Number(this.snapshot.gameState.score || 0))
        : Math.round(Number(flags.competition_score));
      flags.result_score_finalized_at = new Date().toISOString();
      this.snapshot.gameState.flags = flags;
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    }
    let response: Response;
    let result: Record<string, unknown>;
    try {
      response = await this.runtimeEnv.EVENTS.getByName(eventId).fetch(
        "https://internal/internal/event/result",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
          body: JSON.stringify({
            operation_id: `session-result:${this.snapshot.sessionId}`,
            session_id: this.snapshot.sessionId,
            scenario_id: this.snapshot.lobby.scenarioId,
            name: this.snapshot.lobby.teamName,
            players: Object.values(this.snapshot.lobby.players).map((player) => player.name),
            mode: this.snapshot.lobby.mode,
            score: Number(flags.result_score),
            started_at: String(flags.operations_started_at || ""),
            completed_at: String(flags.completed_at || flags.administratively_ended_at || flags.result_score_finalized_at),
            administrative,
            out_of_competition: Boolean(flags.out_of_competition),
            diploma_eligible: Boolean(flags.game_completed),
          }),
        },
      );
      result = await response.json<Record<string, unknown>>();
    } catch {
      return json({ error: "event_result_unavailable" }, 503);
    }
    if (response.ok) {
      flags.event_result_published_at = new Date().toISOString();
      flags.administratively_evaluated = administrative || Boolean(flags.administratively_evaluated);
      this.snapshot.gameState.flags = flags;
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    }
    return json(result, response.status);
  }

  private async finalizeSessionResult(payload: Record<string, unknown>): Promise<Response> {
    const operationId = cleanText(payload.operation_id, 128);
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) return json({ error: "invalid_operation_id" }, 400);
    if (!this.snapshot.lobby.creatorId) return json({ error: "session_not_found" }, 404);
    const flags = objectRecord(this.snapshot.gameState.flags);
    if (!flags.game_completed && !flags.administratively_ended) {
      return json({ error: "session_not_ended", message: "Vyhodnotit lze pouze ukončenou hru." }, 409);
    }
    const receiptKey = `admin-finalize:${operationId}`;
    if (this.snapshot.operationReceipts[receiptKey]) {
      return json({ changed: false, session_id: this.snapshot.sessionId, score: flags.result_score });
    }
    if (flags.event_result_published_at && flags.administratively_evaluated) {
      return json({ changed: false, session_id: this.snapshot.sessionId, score: flags.result_score });
    }
    if (!flags.result_score_finalized_at) {
      flags.result_score = flags.competition_score === undefined
        ? Math.round(Number(this.snapshot.gameState.score || 0))
        : Math.round(Number(flags.competition_score));
      flags.result_score_finalized_at = new Date().toISOString();
      this.snapshot.gameState.flags = flags;
    }
    const published = await this.publishFinalResult(true);
    const result = await published.json<Record<string, unknown>>();
    if (!published.ok) return json(result, published.status);
    this.snapshot.operationReceipts[receiptKey] = [{ type: "leaderboard.update", payload: result }];
    this.snapshot.revision += 1;
    this.snapshot.updatedAt = new Date().toISOString();
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    await this.broadcastGameState();
    return json({ changed: true, session_id: this.snapshot.sessionId, score: flags.result_score, ...result });
  }

  private async adminSpectatorSnapshot(playerId: string): Promise<Response> {
    if (!this.snapshot.lobby.creatorId) return json({ error: "session_not_found" }, 404);
    const player = this.snapshot.lobby.players[playerId];
    if (!player) return json({ error: "player_not_found" }, 404);
    const attachment: SocketAttachment = {
      clientId: playerId,
      connectedAt: new Date().toISOString(),
      role: "session",
    };
    const scenario = this.snapshot.lobby.started
      ? await this.loadScenario(this.snapshot.lobby.scenarioId)
      : null;
    const gameState = scenario
      ? this.presentState(scenario, attachment, new Date().toISOString())
      : this.snapshot.gameState;
    return json({
      session_id: this.snapshot.sessionId,
      team_name: this.snapshot.lobby.teamName,
      player_id: player.id,
      player_name: player.name,
      revision: this.snapshot.revision,
      messages: [
        { type: "lobby.state", payload: this.lobbyPayload(playerId) },
        { type: "chat.history", payload: { messages: this.snapshot.chatHistory } },
        { type: "game.state", payload: this.gameStatePayload(gameState) },
        {
          type: "scenario.progress",
          payload: {
            scenario_id: this.snapshot.lobby.scenarioId,
            phase: this.snapshot.gameState.phase,
            score: this.snapshot.gameState.score,
            inventory: [],
            nodes: [],
            ...this.snapshot.scenarioProgress,
          },
        },
      ],
    });
  }

  private async loadScenario(scenarioId: string): Promise<ScenarioDocument> {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(scenarioId)) throw new Error("Neplatné ID scénáře.");
    const response = await this.runtimeEnv.ASSETS.fetch(
      `https://assets.local/scenarios/${encodeURIComponent(scenarioId)}.json`,
    );
    if (!response.ok) throw new Error("Cloudový scénář není dostupný.");
    const scenario = await response.json<ScenarioDocument>();
    let modes: Record<string, unknown> = {};
    if (this.snapshot.sessionId) {
      try {
        const configured = await this.runtimeEnv.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
          "https://internal/internal/runtime/scenario-play-modes",
          { headers: { "X-EscapeBot-Internal-Directory": "1" } },
        );
        if (configured.ok) modes = objectRecord((await configured.json<Record<string, unknown>>()).modes);
      } catch {
        modes = {};
      }
    } else {
      const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
      modes = directory.puzzlePlayModes;
    }
    for (const [puzzleId, puzzleValue] of Object.entries(objectRecord(scenario.puzzles))) {
      const mode = cleanText(modes[scenarioPuzzleKey(scenarioId, puzzleId)] ?? modes[puzzleId], 16);
      if (!new Set(["phones", "supplemental", "exclusive"]).has(mode)) continue;
      const puzzle = objectRecord(puzzleValue);
      const terminal = objectRecord(puzzle.terminal);
      if (mode === "phones") delete puzzle.terminal;
      else puzzle.terminal = {
        ...terminal,
        mode: mode === "supplemental" ? "mirror" : "exclusive",
        label: String(terminal.label || puzzle.title || "Herní terminál").slice(0, 80),
      };
    }
    return scenario;
  }

  private async loadRuntimeGames(): Promise<RuntimeGame[]> {
    const response = await this.runtimeEnv.ASSETS.fetch("https://assets.local/runtime-catalog.json");
    if (!response.ok) throw new Error("Cloudový katalog her není dostupný.");
    return response.json<RuntimeGame[]>();
  }

  private async loadActiveEvent(failClosed = false): Promise<EventSnapshot | null> {
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    if (!directory.activeEventId) return null;
    try {
      const response = await this.runtimeEnv.EVENTS.getByName(directory.activeEventId).fetch(
        "https://internal/internal/event",
        { headers: { "X-EscapeBot-Internal-Admin": "1" } },
      );
      const payload = await response.json<EventSnapshot | { error: string }>();
      if (response.ok) return payload as EventSnapshot;
      if (failClosed) throw new Error("active_event_unavailable");
      return null;
    } catch {
      if (failClosed) throw new Error("active_event_unavailable");
      return null;
    }
  }

  private async sendLeaderboard(socket: WebSocket, eventId: string): Promise<void> {
    if (!eventId || !EVENT_ID_PATTERN.test(eventId)) {
      this.send(socket, "leaderboard.update", { entries: [] });
      return;
    }
    try {
      const response = await this.runtimeEnv.EVENTS.getByName(eventId).fetch(
        "https://internal/internal/event/leaderboard",
        { headers: { "X-EscapeBot-Internal-Admin": "1" } },
      );
      const payload = response.ok ? await response.json<Record<string, unknown>>() : { entries: [] };
      this.send(socket, "leaderboard.update", {
        entries: Array.isArray(payload.entries) ? payload.entries : [],
        finalized: payload.finalized === true,
      });
    } catch {
      this.send(socket, "leaderboard.update", { entries: [] });
    }
  }

  private async claimEventStartForSession(gameId: string, gameDurationMinutes: number): Promise<Record<string, unknown>> {
    const response = await this.runtimeEnv.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
      "https://internal/internal/event/start-claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Session": "1" },
        body: JSON.stringify({
          session_id: this.snapshot.sessionId,
          game_id: gameId,
          game_duration_minutes: gameDurationMinutes,
        }),
      },
    );
    const payload = await response.json<Record<string, unknown>>();
    if (!response.ok && response.status >= 500) throw new Error("active_event_unavailable");
    return payload;
  }

  private async releaseEventStartForSession(): Promise<void> {
    try {
      const response = await this.runtimeEnv.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/event/start-release",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Session": "1" },
          body: JSON.stringify({ session_id: this.snapshot.sessionId }),
        },
      );
      await response.text();
    } catch {
      // The claim still expires at the authoritative game deadline.
    }
  }

  private async eventGameAvailability(
    event: EventSnapshot,
    directory: DirectorySnapshot,
    gameId: string,
    gameDurationMinutes: number,
    claimSessionId = "",
    managedOverride = false,
    softIntervalOverride = false,
  ): Promise<Record<string, unknown>> {
    const schedule = eventStartAvailability(event, new Date(), gameDurationMinutes);
    if (directory.disabledGameIds.includes(gameId)) {
      return { ...schedule, start_allowed: false, reason: "Tento scénář je správcem zakázaný." };
    }
    const configuration = event.games.find((game) => game.game_id === gameId);
    if (!configuration) return { ...schedule, start_allowed: false, reason: "Tato hra není součástí aktivního eventu." };

    const now = Date.now();
    const validClaims = Object.entries(directory.startClaims).filter(([, claim]) =>
      claim.gameId === gameId &&
      Number.isFinite(Date.parse(claim.claimedAt)) &&
      Number.isFinite(Date.parse(claim.expiresAt)) &&
      Date.parse(claim.expiresAt) > now
    );
    const validClaimMap = new Map(validClaims);
    const maximum = configuration.max_active_teams > 0 ? configuration.max_active_teams : 4;
    const intervalMinutes = Math.max(0, configuration.start_interval_minutes);
    const starts = [
      ...validClaims.map(([, claim]) => Date.parse(claim.claimedAt)),
      Date.parse(directory.lastGameStarts[gameId] || ""),
    ].filter(Number.isFinite);
    const latestStart = starts.length ? Math.max(...starts) : 0;
    const intervalAvailableAt = latestStart + intervalMinutes * 60_000;
    const capacityReleases = validClaims.map(([, claim]) => Date.parse(claim.expiresAt));
    const capacityAvailableAt = capacityReleases.length ? Math.min(...capacityReleases) : now;
    const ownClaim = claimSessionId ? validClaimMap.get(claimSessionId) : undefined;
    const activeTeams = validClaims.length;
    const nextStartAt = Math.max(
      now,
      softIntervalOverride ? now : intervalAvailableAt,
      activeTeams >= maximum ? capacityAvailableAt : now,
    );
    const reasons = schedule.start_allowed ? [] : [schedule.reason];
    const managedBlocked = !managedOverride && event.runtime.launch_mode === "managed";
    if (managedBlocked) {
      reasons.push("Event je v řízeném režimu; start povoluje Game Master.");
    }
    if (!ownClaim && activeTeams >= maximum) reasons.push("Kapacita současně hrajících týmů je naplněna.");
    if (!ownClaim && !softIntervalOverride && now < intervalAvailableAt) {
      reasons.push("Ještě neuplynul minimální rozestup mezi starty.");
    }
    const allowed = schedule.start_allowed && !managedBlocked && (Boolean(ownClaim) || reasons.length === 0);
    return {
      ...schedule,
      start_allowed: allowed,
      reason: allowed
        ? softIntervalOverride
          ? "Start splňuje čas a kapacitu; minimální rozestup byl vědomě obejit."
          : "Start splňuje čas, kapacitu i rozestup eventu."
        : reasons.join(" "),
      active_teams: activeTeams,
      max_active_teams: maximum,
      start_interval_minutes: intervalMinutes,
      next_start_at: nextStartAt <= Date.parse(schedule.latest_start_at) ? new Date(nextStartAt).toISOString() : null,
    };
  }

  private async claimEventStart(payload: Record<string, unknown>): Promise<Response> {
    const sessionId = cleanText(payload.session_id, 128);
    const gameId = cleanText(payload.game_id, 64);
    if (!SESSION_ID_PATTERN.test(sessionId) || !gameId) return json({ error: "invalid_start_claim" }, 400);
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    if (directory.disabledGameIds.includes(gameId)) {
      return json({ start_allowed: false, reason: "Tento scénář je správcem zakázaný." }, 409);
    }
    let event: EventSnapshot | null;
    try {
      event = await this.loadActiveEvent(true);
    } catch {
      return json({ error: "active_event_unavailable" }, 503);
    }
    if (!event) return json({ start_allowed: true, event: {} });
    const duration = boundedInteger(payload.game_duration_minutes, 165, 15, 720);
    let directoryChanged = false;
    for (const [claimedSessionId, claim] of Object.entries(directory.startClaims)) {
      if (!Number.isFinite(Date.parse(claim.expiresAt)) || Date.parse(claim.expiresAt) <= Date.now()) {
        delete directory.startClaims[claimedSessionId];
        directoryChanged = true;
      }
    }
    const availability = await this.eventGameAvailability(event, directory, gameId, duration, sessionId);
    const existingClaim = directory.startClaims[sessionId];
    const existingClaimIsValid = existingClaim?.gameId === gameId &&
      Date.parse(existingClaim.expiresAt) > Date.now();
    if (availability.start_allowed && !existingClaimIsValid) {
      const claimedAt = new Date();
      const nominalExpiry = claimedAt.valueOf() + duration * 60_000;
      directory.startClaims[sessionId] = {
        gameId,
        claimedAt: claimedAt.toISOString(),
        expiresAt: new Date(Math.min(nominalExpiry, Date.parse(String(availability.closing_at)))).toISOString(),
      };
      directory.lastGameStarts[gameId] = claimedAt.toISOString();
      directoryChanged = true;
    }
    const dequeued = availability.start_allowed && Boolean(directory.startQueue[sessionId]);
    if (dequeued) {
      delete directory.startQueue[sessionId];
      directoryChanged = true;
    }
    if (directoryChanged) await this.ctx.storage.put(DIRECTORY_KEY, directory);
    if (dequeued) {
      const settings = await this.runtimeSettingsPayload();
      await this.broadcastRuntimeSettings(settings, directory);
      await this.scheduleStartQueueAlarm(Array.isArray(settings.start_queue) ? settings.start_queue as Array<Record<string, unknown>> : []);
    }
    return json({ ...availability, event: { id: event.id } }, availability.start_allowed ? 200 : 409);
  }

  private async releaseEventStart(payload: Record<string, unknown>): Promise<Response> {
    const sessionId = cleanText(payload.session_id, 128);
    if (!SESSION_ID_PATTERN.test(sessionId)) return json({ error: "invalid_start_release" }, 400);
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const changed = Boolean(directory.startClaims[sessionId]);
    if (changed) {
      delete directory.startClaims[sessionId];
      await this.ctx.storage.put(DIRECTORY_KEY, directory);
      const settings = await this.runtimeSettingsPayload();
      await this.broadcastRuntimeSettings(settings, directory);
      await this.scheduleStartQueueAlarm(Array.isArray(settings.start_queue) ? settings.start_queue as Array<Record<string, unknown>> : []);
    }
    return json({ changed });
  }

  private async recordDirectoryMemberLeft(payload: Record<string, unknown>): Promise<Response> {
    const sessionId = cleanText(payload.session_id, 128);
    const playerId = cleanText(payload.player_id, 128);
    const oldCreatorId = cleanText(payload.old_creator_id, 128);
    const newCreatorId = cleanText(payload.new_creator_id, 128);
    const lastPlayer = payload.last_player === true;
    if (!SESSION_ID_PATTERN.test(sessionId) || !CLIENT_ID_PATTERN.test(playerId)) {
      return json({ error: "invalid_member_departure" }, 400);
    }
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    let changed = false;
    for (const [digest, recovery] of Object.entries(directory.recoveryTokens)) {
      if (recovery.sessionId === sessionId && recovery.playerId === playerId) {
        delete directory.recoveryTokens[digest];
        changed = true;
      }
    }
    if (oldCreatorId === playerId) {
      for (const [creatorKey, mappedSessionId] of Object.entries(directory.creatorKeys)) {
        if (mappedSessionId !== sessionId || !creatorKey.startsWith(`${oldCreatorId}\u0000`)) continue;
        delete directory.creatorKeys[creatorKey];
        if (!lastPlayer && CLIENT_ID_PATTERN.test(newCreatorId)) {
          directory.creatorKeys[`${newCreatorId}${creatorKey.slice(oldCreatorId.length)}`] = sessionId;
        }
        changed = true;
      }
    }
    if (lastPlayer) {
      for (const [joinCode, mappedSessionId] of Object.entries(directory.joinCodes)) {
        if (mappedSessionId === sessionId) {
          delete directory.joinCodes[joinCode];
          changed = true;
        }
      }
      if (directory.startQueue[sessionId]) {
        delete directory.startQueue[sessionId];
        changed = true;
      }
      if (directory.startClaims[sessionId]) {
        delete directory.startClaims[sessionId];
        changed = true;
      }
    }
    if (changed) {
      await this.ctx.storage.put(DIRECTORY_KEY, directory);
      const settings = await this.runtimeSettingsPayload();
      await this.broadcastRuntimeSettings(settings, directory);
      await this.scheduleStartQueueAlarm(Array.isArray(settings.start_queue) ? settings.start_queue as Array<Record<string, unknown>> : []);
    }
    return json({ changed, session_id: sessionId });
  }

  private async publicStartQueue(
    event: EventSnapshot | null,
    directory: DirectorySnapshot,
    gameDurationMinutes: number,
  ): Promise<Array<Record<string, unknown>>> {
    if (!event) return [];
    const configurations = new Map(event.games.map((game) => [game.game_id, game]));
    const entries = Object.values(directory.startQueue)
      .filter((item) => configurations.get(item.gameId)?.queue_enabled)
      .sort((left, right) => {
        const priority = (gameId: string) => {
          const role = configurations.get(gameId)?.role;
          return role === "primary" ? 0 : role === "competitive" ? 1 : 2;
        };
        return priority(left.gameId) - priority(right.gameId) ||
          left.gameId.localeCompare(right.gameId) ||
          left.queuedAt.localeCompare(right.queuedAt);
      });
    const availabilityByGame = new Map<string, Record<string, unknown>>();
    const positions = new Map<string, number>();
    const now = Date.now();
    const result: Array<Record<string, unknown>> = [];
    for (const item of entries) {
      let availability = availabilityByGame.get(item.gameId);
      if (!availability) {
        availability = await this.eventGameAvailability(event, directory, item.gameId, gameDurationMinutes);
        availabilityByGame.set(item.gameId, availability);
      }
      const position = (positions.get(item.gameId) ?? 0) + 1;
      positions.set(item.gameId, position);
      const interval = Number(availability.start_interval_minutes || 0) * 60_000;
      const automaticStartsEnabled = event.status === "open" && event.runtime.gameplay_enabled && event.runtime.launch_mode === "free";
      let base = automaticStartsEnabled ? Date.parse(String(availability.next_start_at || "")) : Number.NaN;
      if (
        !Number.isFinite(base) &&
        automaticStartsEnabled
      ) {
        base = Math.max(now + 60_000, Date.parse(event.starts_at));
      }
      const planned = Number.isFinite(base) ? new Date(base + interval * (position - 1)).toISOString() : "";
      result.push({
        session_id: item.sessionId,
        team_name: item.teamName,
        scenario_id: item.gameId,
        event_role: configurations.get(item.gameId)?.role || "competitive",
        position,
        queued_at: item.queuedAt,
        planned_start_at: planned,
      });
    }
    return result;
  }

  private async broadcastRuntimeSettings(settings: Record<string, unknown>, directory: DirectorySnapshot): Promise<void> {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const attachment = socket.deserializeAttachment() as SocketAttachment | null;
      if (attachment?.role === "bootstrap" || attachment?.role === "terminal_waiting") {
        this.send(socket, "runtime.settings", settings);
      }
    }
    const sessionIds = [...new Set([
      ...Object.values(directory.teamKeys),
      ...Object.values(directory.creatorKeys),
      ...Object.values(directory.joinCodes),
    ])].filter((sessionId) => SESSION_ID_PATTERN.test(sessionId));
    this.ctx.waitUntil(isolatedFanout(sessionIds, (sessionId) =>
      this.runtimeEnv.GAME_SESSIONS.getByName(sessionId).fetch(
        "https://internal/internal/event/runtime-settings",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Directory": "1" },
          body: JSON.stringify(settings),
        },
      ).then((response) => response.text()),
    ).then(() => undefined));
  }

  private async scheduleStartQueueAlarm(startQueue: Array<Record<string, unknown>>): Promise<void> {
    const candidates = startQueue
      .map((item) => Date.parse(String(item.planned_start_at || "")))
      .filter(Number.isFinite);
    if (candidates.length) await this.ctx.storage.setAlarm(Math.max(Date.now() + 100, Math.min(...candidates)));
    else await this.ctx.storage.deleteAlarm();
  }

  private async updateEventStartQueue(payload: Record<string, unknown>): Promise<Response> {
    const action = payload.action === "dequeue" ? "dequeue" : "enqueue";
    const sessionId = cleanText(payload.session_id, 128);
    const gameId = cleanText(payload.game_id, 64);
    const teamName = cleanText(payload.team_name, 32);
    if (!SESSION_ID_PATTERN.test(sessionId)) return json({ error: "invalid_queue_session" }, 400);
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    if (action === "enqueue") {
      let event: EventSnapshot | null;
      try {
        event = await this.loadActiveEvent(true);
      } catch {
        return json({ error: "active_event_unavailable" }, 503);
      }
      const configuration = event?.games.find((game) => game.game_id === gameId);
      if (!event || !configuration?.queue_enabled) {
        return json({ error: "queue_disabled", message: "Fronta pro tuto hru není zapnutá." }, 409);
      }
      if (!event.runtime.gameplay_enabled || event.runtime.launch_mode !== "free") {
        return json({ error: "queue_disabled", message: "Automatická fronta je dostupná jen při spuštěném volném režimu." }, 409);
      }
      if (!directory.startQueue[sessionId]) {
        directory.startQueue[sessionId] = {
          sessionId,
          gameId,
          teamName: teamName || sessionId,
          queuedAt: new Date().toISOString(),
        };
      }
    } else {
      delete directory.startQueue[sessionId];
    }
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    const settings = await this.runtimeSettingsPayload();
    await this.broadcastRuntimeSettings(settings, directory);
    await this.scheduleStartQueueAlarm(Array.isArray(settings.start_queue) ? settings.start_queue as Array<Record<string, unknown>> : []);
    return json({ changed: true, queued: action === "enqueue" });
  }

  private async processStartQueueAlarm(): Promise<void> {
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const event = await this.loadActiveEvent();
    const duration = boundedInteger(this.runtimeEnv.GAME_DURATION_MINUTES, 165, 15, 720);
    let queue = await this.publicStartQueue(event, directory, duration);
    const due = queue
      .filter((item) => Number.isFinite(Date.parse(String(item.planned_start_at || ""))) && Date.parse(String(item.planned_start_at)) <= Date.now())
      .sort((left, right) => String(left.planned_start_at).localeCompare(String(right.planned_start_at)))[0];
    if (event && due) {
      const sessionId = String(due.session_id);
      const gameId = String(due.scenario_id);
      const availability = await this.eventGameAvailability(event, directory, gameId, duration, sessionId);
      if (availability.start_allowed) {
        const claimedAt = new Date();
        directory.startClaims[sessionId] = {
          gameId,
          claimedAt: claimedAt.toISOString(),
          expiresAt: new Date(Math.min(
            claimedAt.valueOf() + duration * 60_000,
            Date.parse(String(availability.closing_at)),
          )).toISOString(),
        };
        directory.lastGameStarts[gameId] = claimedAt.toISOString();
        const queued = directory.startQueue[sessionId];
        delete directory.startQueue[sessionId];
        await this.ctx.storage.put(DIRECTORY_KEY, directory);
        const response = await this.runtimeEnv.GAME_SESSIONS.getByName(sessionId).fetch(
          "https://internal/internal/lobby/auto-start",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Directory": "1" },
            body: JSON.stringify({ closing_at: availability.closing_at }),
          },
        );
        await response.text();
        if (!response.ok && queued) {
          delete directory.startClaims[sessionId];
          directory.startQueue[sessionId] = queued;
          await this.ctx.storage.put(DIRECTORY_KEY, directory);
        }
      }
    }
    const settings = await this.runtimeSettingsPayload();
    await this.broadcastRuntimeSettings(settings, directory);
    queue = Array.isArray(settings.start_queue) ? settings.start_queue as Array<Record<string, unknown>> : [];
    await this.scheduleStartQueueAlarm(queue);
  }

  private async runtimeSettingsPayload(): Promise<Record<string, unknown>> {
    const configurableGames = await this.loadRuntimeGames();
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const enabledGames = configurableGames.filter((game) => !directory.disabledGameIds.includes(game.id));
    const event = await this.loadActiveEvent();
    const eventGames = new Map((event?.games ?? []).map((game) => [game.game_id, game]));
    const games = event
      ? enabledGames
        .filter((game) => eventGames.has(game.id))
        .map((game) => {
          const configuration = eventGames.get(game.id)!;
          return {
            ...game,
            event_role: configuration.role,
            queue_enabled: configuration.queue_enabled,
            leaderboard_enabled: configuration.leaderboard_enabled,
            weight: configuration.weight,
            start_interval_minutes: configuration.start_interval_minutes,
            max_active_teams: configuration.max_active_teams,
          };
        })
      : enabledGames;
    games.sort((left, right) => {
      const priority = (role: unknown) => role === "primary" ? 0 : role === "competitive" ? 1 : 2;
      return priority(objectRecord(left).event_role) - priority(objectRecord(right).event_role) ||
        left.title.localeCompare(right.title, "cs");
    });
    const gameDurationMinutes = boundedInteger(this.runtimeEnv.GAME_DURATION_MINUTES, 165, 15, 720);
    const puzzleCatalog = await this.puzzleCatalog();
    const puzzlePlayModes = Object.fromEntries(puzzleCatalog.map((puzzle) => [puzzle.key, puzzle.play_mode]));
    const availability = event
      ? await this.eventGameAvailability(event, directory, event.primary_game_id, gameDurationMinutes)
      : {
        start_allowed: true,
        reason: "Není aktivní event; start není omezen eventovým plánem.",
        active_teams: 0,
        max_active_teams: 4,
        start_interval_minutes: 0,
        next_start_at: new Date().toISOString(),
        game_duration_minutes: gameDurationMinutes,
        operating_hours_applied: false,
      };
    const startQueue = await this.publicStartQueue(event, directory, gameDurationMinutes);
    return {
      online_mode: false,
      gameplay_enabled: event?.runtime.gameplay_enabled ?? true,
      display_leaderboard: event?.runtime.display_leaderboard ?? true,
      leaderboard_finalized: Boolean(event?.leaderboard_finalized),
      max_active_teams: 4,
      launch_mode: event?.runtime.launch_mode ?? "free",
      start_interval_minutes: 15,
      soft_start_interval_minutes: 15,
      hard_start_interval_minutes: 5,
      game_duration_minutes: gameDurationMinutes,
      deadline_penalty: boundedInteger(this.runtimeEnv.DEADLINE_PENALTY, 100, 0, 1000),
      abandonment_penalty: 100,
      completion_bonus: 100,
      opening_time: "08:00",
      closing_time: "20:00",
      timezone: event?.timezone ?? "Europe/Prague",
      games,
      configurable_games: configurableGames.map((game) => ({ ...game, enabled: !directory.disabledGameIds.includes(game.id) })),
      start_queue: startQueue,
      checkpoints: [],
      availability,
      availability_by_lobby_type: { online_doom: availability, on_site_qr: availability, geo: availability },
      display_announcements: event?.runtime.display_announcements ?? [],
      puzzle_play_modes: puzzlePlayModes,
      terminal_puzzle_ids: puzzleCatalog.filter((puzzle) => puzzle.play_mode !== "phones").map((puzzle) => puzzle.key),
      mapillary: { enabled: false, access_token: "" },
      event: event ?? {},
    };
  }

  private async sendRuntimeSettings(socket: WebSocket): Promise<void> {
    try {
      this.send(socket, "runtime.settings", await this.runtimeSettingsPayload());
    } catch (error) {
      this.send(socket, "lobby.error", {
        message: error instanceof Error ? error.message : "Cloudový katalog her není dostupný.",
      });
    }
  }

  private async setActiveEvent(eventId: string): Promise<Response> {
    if (eventId && !EVENT_ID_PATTERN.test(eventId)) return json({ error: "invalid_event_id" }, 400);
    let event: EventSnapshot | null = null;
    if (eventId) {
      const response = await this.runtimeEnv.EVENTS.getByName(eventId).fetch(
        "https://internal/internal/event",
        { headers: { "X-EscapeBot-Internal-Admin": "1" } },
      );
      const payload = await response.json<EventSnapshot | { error: string }>();
      if (!response.ok) return json({ error: "event_not_found" }, 404);
      event = payload as EventSnapshot;
    }
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const changed = directory.activeEventId !== eventId;
    directory.activeEventId = eventId;
    if (changed) {
      directory.startClaims = {};
      directory.lastGameStarts = {};
      directory.startQueue = {};
    } else if (event) {
      const queueEnabledGames = new Set(event.games.filter((game) => game.queue_enabled).map((game) => game.game_id));
      for (const [sessionId, item] of Object.entries(directory.startQueue)) {
        if (!queueEnabledGames.has(item.gameId) || new Set(["ended", "archived"]).has(event.status)) {
          delete directory.startQueue[sessionId];
        }
      }
    }
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    const settings = await this.runtimeSettingsPayload();
    await this.broadcastRuntimeSettings(settings, directory);
    await this.scheduleStartQueueAlarm(Array.isArray(settings.start_queue) ? settings.start_queue as Array<Record<string, unknown>> : []);
    return json({ changed, active_event_id: event?.id ?? "", event: event ?? {} });
  }

  private async updateActiveEventRuntime(payload: Record<string, unknown>): Promise<Response> {
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    if (!directory.activeEventId) return json({ error: "active_event_required" }, 409);
    const response = await this.runtimeEnv.EVENTS.getByName(directory.activeEventId).fetch(
      "https://internal/internal/event/runtime",
      {
        method: "PATCH",
        headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
        body: JSON.stringify(payload),
      },
    );
    const result = await response.json<Record<string, unknown>>();
    if (!response.ok) return json(result, response.status);
    const event = objectRecord(result.event) as unknown as EventSnapshot;
    const runtimePayload = objectRecord(payload.runtime ?? payload);
    const stopping = Object.hasOwn(runtimePayload, "gameplay_enabled") && runtimePayload.gameplay_enabled === false;
    if (stopping) {
      directory.startClaims = {};
      await this.ctx.storage.put(DIRECTORY_KEY, directory);
      const operationId = cleanText(payload.operation_id, 128);
      const sessionIds = [...new Set([
        ...Object.values(directory.teamKeys),
        ...Object.values(directory.creatorKeys),
        ...Object.values(directory.joinCodes),
      ])].filter((sessionId) => SESSION_ID_PATTERN.test(sessionId));
      await isolatedFanout(sessionIds, async (sessionId) => {
        const stopped = await this.runtimeEnv.GAME_SESSIONS.getByName(sessionId).fetch(
          "https://internal/internal/admin/operations",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
            body: JSON.stringify({ operation_id: operationId }),
          },
        );
        await stopped.text();
      });
    }
    const settings = await this.runtimeSettingsPayload();
    await this.broadcastRuntimeSettings(settings, directory);
    await this.scheduleStartQueueAlarm(Array.isArray(settings.start_queue) ? settings.start_queue as Array<Record<string, unknown>> : []);
    return json({ ...result, event });
  }

  private async createManagedSession(payload: Record<string, unknown>): Promise<Response> {
    const operationId = cleanText(payload.operation_id, 128);
    const teamName = cleanText(payload.team_name, 32);
    const lobbyType = cleanText(payload.lobby_type || "on_site_qr", 32);
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) {
      return json({ error: "invalid_operation_id" }, 400);
    }
    if (!teamName) return json({ error: "team_name_required", message: "Název týmu je povinný." }, 400);
    if (!new Set(["online_doom", "on_site_qr", "geo"]).has(lobbyType)) {
      return json({ error: "invalid_lobby_type" }, 400);
    }
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const receiptKey = `managed-create:${operationId}`;
    const previousReceipt = directory.adminOperationReceipts[receiptKey];
    if (previousReceipt) return json({ ...previousReceipt, changed: false });

    let event: EventSnapshot | null;
    try {
      event = await this.loadActiveEvent(true);
    } catch {
      return json({ error: "active_event_unavailable" }, 503);
    }
    if (!event) return json({ error: "active_event_required", message: "Nejprve vytvořte a aktivujte event." }, 409);
    if (event.runtime.launch_mode !== "managed") {
      return json({ error: "managed_mode_required", message: "Event není v řízeném režimu." }, 409);
    }
    const scenarioId = cleanText(payload.scenario_id || event.primary_game_id, 64);
    const games = await this.loadRuntimeGames();
    const game = games.find((candidate) => candidate.id === scenarioId);

    if (directory.disabledGameIds.includes(scenarioId) || !event.games.some((configuration) => configuration.game_id === scenarioId) || !game?.lobby_types.includes(lobbyType)) {
      return json({ error: "invalid_managed_game", message: "Vybraná hra není pro řízené lobby dostupná." }, 400);
    }
    const teamKey = `${event.id}\u0000${normalizedTeamKey(lobbyType, scenarioId, teamName)}`;
    if (directory.teamKeys[teamKey]) {
      return json({ error: "duplicate_team_name", message: "Tým s tímto názvem už existuje." }, 409);
    }

    const sessionId = crypto.randomUUID().replaceAll("-", "");
    const creatorId = `admin-${crypto.randomUUID().replaceAll("-", "")}`;
    let joinCode: string;
    do joinCode = randomJoinCode(); while (directory.joinCodes[joinCode]);
    const initialized = await this.runtimeEnv.GAME_SESSIONS.getByName(sessionId).fetch(
      "https://internal/internal/lobby/initialize",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          session_id: sessionId,
          mode: "team",
          creator_id: creatorId,
          team_name: teamName,
          join_code: joinCode,
          lobby_type: lobbyType,
          scenario_id: scenarioId,
          event_id: event.id,
          player_name: "",
          managed_empty: true,
        }),
      },
    );
    const initializedResult = await initialized.json<Record<string, unknown>>();
    if (!initialized.ok) return json(initializedResult, initialized.status);

    const now = new Date().toISOString();
    directory.teamKeys[teamKey] = sessionId;
    directory.joinCodes[joinCode] = sessionId;
    const result = {
      success: true,
      changed: true,
      session_id: sessionId,
      team_name: teamName,
      join_code: joinCode,
      lobby_type: lobbyType,
      scenario_id: scenarioId,
      event_id: event.id,
    };
    directory.adminAudit = [
      ...directory.adminAudit,
      { at: now, type: "admin.team_create", label: `Game Master založil tým ${teamName}.`, session_id: sessionId },
    ].slice(-500);
    directory.adminOperationReceipts[receiptKey] = result;
    while (Object.keys(directory.adminOperationReceipts).length > 200) {
      delete directory.adminOperationReceipts[Object.keys(directory.adminOperationReceipts)[0]];
    }
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    return json(result, 201);
  }

  private async deleteManagedSession(payload: Record<string, unknown>): Promise<Response> {
    const operationId = cleanText(payload.operation_id, 128);
    const sessionId = cleanText(payload.session_id, 128);
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) {
      return json({ error: "invalid_operation_id" }, 400);
    }
    if (!SESSION_ID_PATTERN.test(sessionId)) return json({ error: "invalid_session_id" }, 400);
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const receiptKey = `team-delete:${sessionId}:${operationId}`;
    const previousReceipt = directory.adminOperationReceipts[receiptKey];
    if (previousReceipt) return json({ ...previousReceipt, changed: false });
    const known = [...Object.values(directory.teamKeys), ...Object.values(directory.creatorKeys), ...Object.values(directory.joinCodes)]
      .includes(sessionId);
    if (!known) return json({ error: "session_not_found" }, 404);

    const deleted = await this.runtimeEnv.GAME_SESSIONS.getByName(sessionId).fetch(
      "https://internal/internal/admin/delete",
      { method: "POST", headers: { "X-EscapeBot-Internal-Admin": "1" } },
    );
    const deletedResult = await deleted.json<Record<string, unknown>>();
    if (!deleted.ok) return json(deletedResult, deleted.status);

    for (const [key, value] of Object.entries(directory.teamKeys)) if (value === sessionId) delete directory.teamKeys[key];
    for (const [key, value] of Object.entries(directory.creatorKeys)) if (value === sessionId) delete directory.creatorKeys[key];
    for (const [key, value] of Object.entries(directory.joinCodes)) if (value === sessionId) delete directory.joinCodes[key];
    for (const [key, value] of Object.entries(directory.recoveryTokens)) if (value.sessionId === sessionId) delete directory.recoveryTokens[key];
    for (const [key, value] of Object.entries(directory.terminalRoutes)) if (value.sessionId === sessionId) delete directory.terminalRoutes[key];
    for (const device of Object.values(directory.terminalDevices)) {
      if (device.sessionId !== sessionId) continue;
      device.status = "free";
      device.sessionId = "";
      device.controllerId = "";
      device.online = false;
      device.updatedAt = new Date().toISOString();
    }
    delete directory.startClaims[sessionId];
    delete directory.startQueue[sessionId];
    const now = new Date().toISOString();
    const result = { success: true, changed: true, session_id: sessionId, team_name: deletedResult.team_name || "" };
    directory.adminAudit = [
      ...directory.adminAudit,
      { at: now, type: "admin.team_delete", label: `Game Master odstranil tým ${result.team_name || sessionId}.`, session_id: sessionId },
    ].slice(-500);
    directory.adminOperationReceipts[receiptKey] = result;
    while (Object.keys(directory.adminOperationReceipts).length > 200) {
      delete directory.adminOperationReceipts[Object.keys(directory.adminOperationReceipts)[0]];
    }
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    const settings = await this.runtimeSettingsPayload();
    await this.broadcastRuntimeSettings(settings, directory);
    await this.scheduleStartQueueAlarm(Array.isArray(settings.start_queue) ? settings.start_queue as Array<Record<string, unknown>> : []);
    return json(result);
  }

  private async startManagedSession(payload: Record<string, unknown>): Promise<Response> {
    const operationId = cleanText(payload.operation_id, 128);
    const sessionId = cleanText(payload.session_id, 128);
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(operationId)) return json({ error: "invalid_operation_id" }, 400);
    if (!SESSION_ID_PATTERN.test(sessionId)) return json({ error: "invalid_session_id" }, 400);
    const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
    const receiptKey = `managed-start:${sessionId}:${operationId}`;
    const previousReceipt = directory.adminOperationReceipts[receiptKey];
    if (previousReceipt) return json({ ...previousReceipt, changed: false });
    const knownSessionIds = new Set([
      ...Object.values(directory.teamKeys),
      ...Object.values(directory.creatorKeys),
      ...Object.values(directory.joinCodes),
    ]);
    if (!knownSessionIds.has(sessionId)) return json({ error: "session_not_found" }, 404);
    let event: EventSnapshot | null;
    try {
      event = await this.loadActiveEvent(true);
    } catch {
      return json({ error: "active_event_unavailable" }, 503);
    }
    if (!event) return json({ error: "active_event_required" }, 409);
    if (!event.runtime.gameplay_enabled) return json({ error: "gameplay_stopped", message: "Herní provoz je zastaven." }, 409);
    if (event.runtime.launch_mode !== "managed") {
      return json({ error: "managed_mode_required", message: "Event není v řízeném režimu." }, 409);
    }
    const target = this.runtimeEnv.GAME_SESSIONS.getByName(sessionId);
    const snapshotResponse = await target.fetch(
      "https://internal/internal/admin/snapshot",
      { headers: { "X-EscapeBot-Internal-Admin": "1" } },
    );
    const snapshot = await snapshotResponse.json<Record<string, unknown>>();
    if (!snapshotResponse.ok) return json(snapshot, snapshotResponse.status);
    if (snapshot.started) return json({ changed: false, started: true, session_id: sessionId });
    if (Number(snapshot.registered_players || 0) < 1) return json({ error: "team_empty" }, 409);
    if (cleanText(snapshot.event_id, 64) !== event.id) {
      return json({ error: "session_event_mismatch", message: "Tým nepatří do aktivního eventu." }, 409);
    }
    const gameId = cleanText(snapshot.scenario_id, 64);
    const duration = boundedInteger(this.runtimeEnv.GAME_DURATION_MINUTES, 165, 15, 720);
    for (const [claimedSessionId, claim] of Object.entries(directory.startClaims)) {
      if (!Number.isFinite(Date.parse(claim.expiresAt)) || Date.parse(claim.expiresAt) <= Date.now()) {
        delete directory.startClaims[claimedSessionId];
      }
    }
    const overrideSoft = payload.override_soft === true;
    const availability = await this.eventGameAvailability(event, directory, gameId, duration, sessionId, true, overrideSoft);
    if (availability.start_allowed !== true) {
      return json({ error: "start_not_allowed", ...availability }, 409);
    }
    const claimedAt = new Date();
    directory.startClaims[sessionId] = {
      gameId,
      claimedAt: claimedAt.toISOString(),
      expiresAt: new Date(Math.min(
        claimedAt.valueOf() + duration * 60_000,
        Date.parse(String(availability.closing_at)),
      )).toISOString(),
    };
    directory.lastGameStarts[gameId] = claimedAt.toISOString();
    const queued = directory.startQueue[sessionId];
    delete directory.startQueue[sessionId];
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    const started = await target.fetch(
      "https://internal/internal/lobby/auto-start",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Directory": "1" },
        body: JSON.stringify({ closing_at: availability.closing_at }),
      },
    );
    const result = await started.json<Record<string, unknown>>();
    if (!started.ok) {
      delete directory.startClaims[sessionId];
      if (queued) directory.startQueue[sessionId] = queued;
      await this.ctx.storage.put(DIRECTORY_KEY, directory);
      return json(result, started.status);
    }
    const settings = await this.runtimeSettingsPayload();
    await this.broadcastRuntimeSettings(settings, directory);
    const response = { ...result, session_id: sessionId, override_soft: overrideSoft };
    const now = new Date().toISOString();
    directory.adminAudit = [
      ...directory.adminAudit,
      {
        at: now,
        type: "admin.managed_start",
        label: overrideSoft ? "Game Master spustil tým přes minimální rozestup." : "Game Master spustil tým.",
        session_id: sessionId,
        override_soft: overrideSoft,
      },
    ].slice(-500);
    directory.adminOperationReceipts[receiptKey] = response;
    while (Object.keys(directory.adminOperationReceipts).length > 200) {
      delete directory.adminOperationReceipts[Object.keys(directory.adminOperationReceipts)[0]];
    }
    await this.ctx.storage.put(DIRECTORY_KEY, directory);
    return json(response);
  }

  webSocketClose(socket: WebSocket, code: number, reason: string): void {
    const attachment = socket.deserializeAttachment() as SocketAttachment | null;
    if (attachment?.role === "terminal_waiting" && attachment.terminalId) {
      this.ctx.waitUntil(this.serializeDirectory(async () => {
        const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
        const device = directory.terminalDevices[attachment.terminalId || ""];
        const anotherWaiting = this.ctx.getWebSockets().some((candidate) => {
          if (candidate === socket) return false;
          const current = candidate.deserializeAttachment() as SocketAttachment | null;
          return current?.role === "terminal_waiting" && current.terminalId === attachment.terminalId && candidate.readyState === WebSocket.OPEN;
        });
        if (device && device.status === "free" && !anotherWaiting) device.online = false;
        for (const [digest, pairing] of Object.entries(directory.terminalPairings)) {
          if (pairing.terminalId === attachment.terminalId) delete directory.terminalPairings[digest];
        }
        await this.ctx.storage.put(DIRECTORY_KEY, directory);
      }));
    }
    if (attachment?.role === "terminal" && attachment.terminalId) {
      this.ctx.waitUntil(this.serializeState(async () => {
        await this.notifyTerminalReleased(attachment.terminalId || "");
        const hasAnother = this.ctx.getWebSockets().some((candidate) => {
          if (candidate === socket) return false;
          const current = candidate.deserializeAttachment() as SocketAttachment | null;
          return current?.role === "terminal" && candidate.readyState === WebSocket.OPEN;
        });
        if (!hasAnother && this.snapshot.gameState.flags.terminal_assignment) {
          const flags = { ...this.snapshot.gameState.flags };
          delete flags.terminal_assignment;
          this.snapshot.gameState = { ...this.snapshot.gameState, flags };
          this.snapshot.terminalReleaseAt = null;
          this.snapshot.revision += 1;
          this.snapshot.updatedAt = new Date().toISOString();
          await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
          await this.scheduleNextAlarm();
          await this.broadcastGameState();
        }
      }));
    }
    socket.close(code, reason);
  }

  async alarm(): Promise<void> {
    if (!this.snapshot.sessionId) {
      const directory = normalizeDirectory(await this.ctx.storage.get<DirectorySnapshot>(DIRECTORY_KEY));
      if (Object.keys(directory.startQueue).length) {
        await this.serializeDirectory(() => this.processStartQueueAlarm());
      } else {
        await this.ctx.storage.deleteAlarm();
      }
      return;
    }
    if (
      this.snapshot.terminalReleaseAt !== null &&
      (this.snapshot.deadlineAt === null || this.snapshot.terminalReleaseAt <= this.snapshot.deadlineAt)
    ) {
      this.snapshot.terminalReleaseAt = null;
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
      await this.releaseTerminalById("", "Hádanka byla dokončena. Terminál je znovu volný.");
      await this.scheduleNextAlarm();
      return;
    }
    if (this.snapshot.deadlineAt === null) return;
    if (this.snapshot.deadlineKind === "game") {
      const flags = { ...this.snapshot.gameState.flags };
      if (flags.game_completed || flags.deadline_reached_at || flags.out_of_competition) {
        this.snapshot = { ...this.snapshot, deadlineAt: null, deadlineKind: null };
        await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
        await this.scheduleNextAlarm();
        return;
      }
      const now = new Date().toISOString();
      const penalty = boundedInteger(this.runtimeEnv.DEADLINE_PENALTY, 100, 0, 1000);
      const scoreBefore = Number(this.snapshot.gameState.score || 0);
      const score = scoreBefore - penalty;
      const adjustment = {
        delta: -penalty,
        amount: penalty,
        reason: "Nedokončení hry v časovém limitu",
        at: now,
        score_before: scoreBefore,
        score_after: score,
        automatic: true,
      };
      flags.deadline_reached_at = now;
      flags.deadline_choice_pending = true;
      flags.administratively_ended = true;
      flags.administratively_ended_at = now;
      flags.administratively_ended_reason = "deadline";
      flags.competition_score = score;
      flags.competition_score_frozen_at = now;
      if (penalty > 0) {
        flags.deadline_penalty_applied = true;
        flags.admin_score_adjustments = [
          ...(Array.isArray(flags.admin_score_adjustments) ? flags.admin_score_adjustments : []),
          adjustment,
        ];
        flags.admin_penalties = [
          ...(Array.isArray(flags.admin_penalties) ? flags.admin_penalties : []),
          adjustment,
        ];
      }
      const scenario = await this.loadScenario(this.snapshot.lobby.scenarioId);
      const gameState = { ...this.snapshot.gameState, score, flags };
      this.snapshot = {
        ...this.snapshot,
        revision: this.snapshot.revision + 1,
        deadlineAt: null,
        deadlineKind: null,
        gameState,
        scenarioProgress: buildScenarioProgress(scenario, gameState),
        updatedAt: now,
      };
      await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
      if (penalty > 0) {
        this.broadcast("score.update", {
          score,
          delta: -penalty,
          bonus: 0,
          penalty,
          reason: "deadline_penalty",
          description: adjustment.reason,
        });
      }
      const suffix = penalty ? ` Byl odečten postih ${penalty} bodů.` : "";
      this.broadcast("operations.stopped", {
        reason: "deadline",
        penalty,
        message: `Časový limit hry vypršel.${suffix} Můžete hru ukončit, nebo dohrát mimo soutěž.`,
      });
      this.broadcast("game.deadline", {
        session_id: this.snapshot.sessionId,
        revision: this.snapshot.revision,
      });
      await this.broadcastGameState(scenario);
      this.broadcast("scenario.progress", this.snapshot.scenarioProgress);
      await this.releaseTerminalById("", "Čas hry vypršel. Terminál je znovu volný.");
      await this.scheduleNextAlarm();
      return;
    }
    this.snapshot = {
      ...this.snapshot,
      revision: this.snapshot.revision + 1,
      deadlineAt: null,
      deadlineKind: null,
      gameState: {
        ...this.snapshot.gameState,
        flags: { ...this.snapshot.gameState.flags, deadline_reached: true },
      },
      updatedAt: new Date().toISOString(),
    };
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    this.broadcast("game.deadline", {
      session_id: this.snapshot.sessionId,
      revision: this.snapshot.revision,
    });
    await this.broadcastGameState();
    await this.scheduleNextAlarm();
  }

  private async applyStatePatch(
    socket: WebSocket,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const phase = payload.phase;
    const score = payload.score;
    if (phase !== undefined && typeof phase !== "string") {
      this.send(socket, "error", { message: "Fáze musí být text." });
      return;
    }
    if (score !== undefined && (typeof score !== "number" || !Number.isFinite(score))) {
      this.send(socket, "error", { message: "Skóre musí být konečné číslo." });
      return;
    }
    this.snapshot = {
      ...this.snapshot,
      revision: this.snapshot.revision + 1,
      gameState: {
        ...this.snapshot.gameState,
        ...(phase === undefined ? {} : { phase }),
        ...(score === undefined ? {} : { score }),
      },
      updatedAt: new Date().toISOString(),
    };
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    await this.broadcastGameState();
  }

  private async scheduleDeadline(
    socket: WebSocket,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const deadlineAt = payload.deadline_at;
    if (typeof deadlineAt !== "number" || !Number.isFinite(deadlineAt)) {
      this.send(socket, "error", { message: "deadline_at musí být čas v milisekundách." });
      return;
    }
    this.snapshot = {
      ...this.snapshot,
      deadlineAt,
      deadlineKind: "spike",
      updatedAt: new Date().toISOString(),
    };
    await this.ctx.storage.put(SNAPSHOT_KEY, this.snapshot);
    await this.scheduleNextAlarm();
    this.send(socket, "spike.deadline.scheduled", { deadline_at: deadlineAt });
  }

  private connectedClientIds(): Set<string> {
    const activeIds = new Set(this.activeLobbyPlayerIds());
    return new Set(
      this.ctx
        .getWebSockets()
        .map((socket) => socket.deserializeAttachment() as SocketAttachment | null)
        .filter((attachment) => attachment?.role === "session")
        .map((attachment) => attachment?.clientId ?? "")
        .filter((clientId) => activeIds.has(clientId)),
    );
  }

  private activeLobbyPlayers(): LobbyPlayer[] {
    return Object.values(this.snapshot.lobby.players).filter((player) => !player.leftAt);
  }

  private activeLobbyPlayerIds(): string[] {
    return this.activeLobbyPlayers().map((player) => player.id);
  }

  private isActiveLobbyPlayer(clientId: string): boolean {
    return Boolean(this.snapshot.lobby.players[clientId] && !this.snapshot.lobby.players[clientId].leftAt);
  }

  private lobbyPayload(clientId: string): Record<string, unknown> {
    const connected = this.connectedClientIds();
    const players = Object.values(this.snapshot.lobby.players);
    const activePlayers = players.filter((player) => !player.leftAt);
    return {
      session_id: this.snapshot.sessionId,
      revision: this.snapshot.revision,
      mode: this.snapshot.lobby.mode,
      lobby_type: this.snapshot.lobby.lobbyType,
      scenario_id: this.snapshot.lobby.scenarioId,
      event_id: this.snapshot.lobby.eventId,
      team_name: this.snapshot.lobby.teamName,
      join_code: this.snapshot.lobby.joinCode,
      started: this.snapshot.lobby.started,
      is_creator: clientId === this.snapshot.lobby.creatorId,
      player_count: activePlayers.length,
      registered_players: activePlayers.length,
      online_count: activePlayers.filter((player) => connected.has(player.id)).length,
      max_players: this.snapshot.lobby.maxPlayers,
      score_adjustment: this.snapshot.lobby.appliedScoreAdjustment,
      players: players.map((player) => ({
        id: player.id,
        name: player.name,
        joined_at: player.joinedAt,
        left_at: player.leftAt || "",
        active: !player.leftAt,
        connected: !player.leftAt && connected.has(player.id),
      })),
    };
  }

  private broadcastLobbyState(): void {
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const attachment = socket.deserializeAttachment() as SocketAttachment | null;
      if (attachment?.role === "session") {
        this.send(socket, "lobby.state", this.lobbyPayload(attachment.clientId));
      }
    }
  }

  private runtimeActor(clientId: string): RuntimeActor {
    const players = this.activeLobbyPlayers();
    return {
      clientId,
      participantIds: players.map((player) => player.id),
      participantNames: Object.fromEntries(
        players.map((player) => [player.id, player.name]),
      ),
      teamMode: this.snapshot.lobby.mode,
    };
  }

  private async sendAuthoritativeSnapshot(
    socket: WebSocket,
    includeLobby = true,
    scenarioValue?: ScenarioDocument,
  ): Promise<void> {
    const attachment = socket.deserializeAttachment() as SocketAttachment | null;
    if (includeLobby) this.send(socket, "lobby.state", this.lobbyPayload(attachment?.clientId ?? ""));
    this.send(socket, "chat.history", { messages: this.snapshot.chatHistory });
    let gameState = this.snapshot.gameState;
    if (this.snapshot.lobby.started && (attachment?.role === "session" || attachment?.role === "terminal")) {
      const scenario = scenarioValue ?? await this.loadScenario(this.snapshot.lobby.scenarioId);
      gameState = this.presentState(scenario, attachment, new Date().toISOString());
    }
    this.send(socket, "game.state", this.gameStatePayload(gameState));
    this.send(socket, "scenario.progress", {
      scenario_id: this.snapshot.lobby.scenarioId,
      phase: this.snapshot.gameState.phase,
      score: this.snapshot.gameState.score,
      inventory: [],
      nodes: [],
      ...this.snapshot.scenarioProgress,
    });
  }

  private gameStatePayload(state = this.snapshot.gameState): Record<string, unknown> {
    const {
      interactive_games: _privateLineGames,
      karel_games: _privateKarelGames,
      sokoban_games: _privateSokobanGames,
      archive_games: _privateArchiveGames,
      triad_games: _privateTriadGames,
      ...publicState
    } = state;
    return {
      session_id: this.snapshot.sessionId,
      revision: this.snapshot.revision,
      ...publicState,
    };
  }

  private presentState(
    scenario: ScenarioDocument,
    attachment: SocketAttachment,
    now: string,
  ): GameStateDocument {
    const state = presentGameState(scenario, this.snapshot.gameState, this.runtimeActor(attachment.clientId), now);
    const attached = this.ctx.getWebSockets().some((socket) => {
      const current = socket.deserializeAttachment() as SocketAttachment | null;
      return current?.role === "terminal" && socket.readyState === WebSocket.OPEN;
    });
    const assigned = String(this.snapshot.gameState.flags.terminal_assignment || "");
    if (Array.isArray(state.puzzles)) {
      state.puzzles = state.puzzles.map((value: unknown) => {
        const puzzle = objectRecord(value);
        const configured = objectRecord(puzzle.terminal);
        const mode = String(configured.mode || "phones");
        if (mode === "phones") {
          delete puzzle.terminal;
          return puzzle;
        }
        puzzle.terminal = {
          mode,
          label: String(configured.label || puzzle.title || "Herní terminál"),
          attached,
          device: attachment.role === "terminal",
          assigned: String(puzzle.id || "") === assigned,
        };
        return puzzle;
      });
    }
    return state;
  }

  private async broadcastGameState(
    scenarioValue?: ScenarioDocument,
    exclude?: WebSocket,
    now = new Date().toISOString(),
  ): Promise<void> {
    const scenario = this.snapshot.lobby.started
      ? scenarioValue ?? await this.loadScenario(this.snapshot.lobby.scenarioId)
      : null;
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === exclude) continue;
      if (socket.readyState !== WebSocket.OPEN) continue;
      const attachment = socket.deserializeAttachment() as SocketAttachment | null;
      if (attachment?.role !== "session" && attachment?.role !== "terminal") continue;
      const state = scenario
        ? this.presentState(scenario, attachment, now)
        : this.snapshot.gameState;
      this.send(socket, "game.state", this.gameStatePayload(state));
    }
  }

  private send(
    socket: WebSocket,
    type: string,
    payload: Record<string, unknown>,
    requestId?: string,
    operationId?: string,
  ): void {
    socket.send(protocolMessage(type, payload, requestId, operationId));
  }

  private sendProtocol(socket: WebSocket, message: ProtocolMessage): void {
    this.send(
      socket,
      message.type,
      message.payload ?? {},
      message.request_id,
      message.operation_id,
    );
  }

  private broadcastProtocol(message: ProtocolMessage, exclude?: WebSocket): void {
    const encoded = protocolMessage(
      message.type,
      message.payload ?? {},
      message.request_id,
      message.operation_id,
    );
    for (const socket of this.ctx.getWebSockets()) {
      if (socket === exclude) continue;
      if (socket.readyState !== WebSocket.OPEN) continue;
      try {
        socket.send(encoded);
      } catch {
        socket.close(1011, "Broadcast failed");
      }
    }
  }

  private broadcast(type: string, payload: Record<string, unknown>): void {
    this.broadcastProtocol({ type, payload });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const canonicalRedirect = productionCanonicalRedirect(request, env.APP_ENV);
    if (canonicalRedirect) return canonicalRedirect;
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return json({ status: "ok", runtime: "cloudflare", environment: env.APP_ENV });
    }
    if (url.pathname === "/api/qr" && request.method === "GET") {
      const value = url.searchParams.get("data") ?? "";
      if (!value || value.length > 2048) return json({ error: "invalid_qr_data" }, 400);
      try {
        const svg = await QRCode.toString(value, {
          type: "svg",
          errorCorrectionLevel: "M",
          margin: 2,
          width: 512,
        });
        return new Response(svg, {
          headers: {
            "Content-Type": "image/svg+xml; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      } catch {
        return json({ error: "qr_generation_failed" }, 400);
      }
    }
    if (url.pathname === "/api/admin/overview" && request.method === "GET") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/overview",
        { headers: { "X-EscapeBot-Internal-Admin": "1" } },
      );
    }
    if (url.pathname === "/api/admin/teams" && request.method === "POST") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let payload: Record<string, unknown>;
      try {
        payload = await request.json<Record<string, unknown>>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/managed-create",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
          body: JSON.stringify(payload),
        },
      );
    }
    if (url.pathname === "/api/admin/events/active/runtime" && request.method === "PATCH") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let payload: Record<string, unknown>;
      try {
        payload = await request.json<Record<string, unknown>>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/event-runtime",
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
          body: JSON.stringify(payload),
        },
      );
    }
    if (url.pathname === "/api/admin/events/active/start" && request.method === "POST") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let payload: Record<string, unknown>;
      try {
        payload = await request.json<Record<string, unknown>>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/managed-start",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
          body: JSON.stringify(payload),
        },
      );
    }
    const adminTeamRoute = url.pathname.match(/^\/api\/admin\/sessions\/([^/]+)$/);
    if (adminTeamRoute && request.method === "DELETE") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(adminTeamRoute[1]);
      } catch {
        return json({ error: "invalid_session_id" }, 400);
      }
      if (!SESSION_ID_PATTERN.test(sessionId)) return json({ error: "invalid_session_id" }, 400);
      let payload: Record<string, unknown>;
      try {
        payload = await request.json<Record<string, unknown>>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/team-delete",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
          body: JSON.stringify({ ...payload, session_id: sessionId }),
        },
      );
    }
    if (url.pathname === "/api/admin/events/active/leaderboard/finalize" && request.method === "POST") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let payload: Record<string, unknown>;
      try {
        payload = await request.json<Record<string, unknown>>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      const activeResponse = await env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/active-event",
        { headers: { "X-EscapeBot-Internal-Admin": "1" } },
      );
      const active = await activeResponse.json<Record<string, unknown>>();
      const eventId = cleanText(active.active_event_id, 64);
      if (!activeResponse.ok || !EVENT_ID_PATTERN.test(eventId)) return json({ error: "active_event_required" }, 409);
      return env.EVENTS.getByName(eventId).fetch(
        "https://internal/internal/event/leaderboard-finalize",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
          body: JSON.stringify(payload),
        },
      );
    }
    if (url.pathname === "/api/admin/events/active" && new Set(["GET", "DELETE"]).has(request.method)) {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/active-event",
        {
          method: request.method,
          headers: { "X-EscapeBot-Internal-Admin": "1" },
        },
      );
    }
    const eventRoute = url.pathname.match(/^\/api\/admin\/events\/([^/]+)$/);
    if (eventRoute && new Set(["GET", "PUT"]).has(request.method)) {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let eventId: string;
      try {
        eventId = decodeURIComponent(eventRoute[1]);
      } catch {
        return json({ error: "invalid_event_id" }, 400);
      }
      if (!EVENT_ID_PATTERN.test(eventId)) return json({ error: "invalid_event_id" }, 400);
      if (request.method === "GET") {
        return env.EVENTS.getByName(eventId).fetch("https://internal/internal/event", {
          headers: { "X-EscapeBot-Internal-Admin": "1" },
        });
      }
      let payload: Record<string, unknown>;
      try {
        payload = await request.json<Record<string, unknown>>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      const eventResponse = await env.EVENTS.getByName(eventId).fetch("https://internal/internal/event", {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
        body: JSON.stringify({ ...payload, id: eventId }),
      });
      const result = await eventResponse.json<Record<string, unknown>>();
      if (!eventResponse.ok || payload.activate === false) return json(result, eventResponse.status);
      const activationResponse = await env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/active-event",
        {
          method: "PUT",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
          body: JSON.stringify({ event_id: eventId }),
        },
      );
      const activation = await activationResponse.json<Record<string, unknown>>();
      if (!activationResponse.ok) {
        return json({ error: "event_saved_but_not_activated", event: result.event, activation }, 502);
      }
      return json(result, eventResponse.status);
    }
    if (url.pathname === "/api/admin/player-recovery" && request.method === "POST") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let payload: Record<string, unknown>;
      try {
        payload = await request.json<Record<string, unknown>>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/player-recovery",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-EscapeBot-Internal-Admin": "1",
          },
          body: JSON.stringify(payload),
        },
      );
    }
    if (url.pathname === "/api/admin/terminal-reserve" && request.method === "POST") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let payload: Record<string, unknown>;
      try {
        payload = await request.json<Record<string, unknown>>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/terminal-reserve",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
          body: JSON.stringify(payload),
        },
      );
    }
    if (url.pathname === "/api/admin/terminal-release" && request.method === "POST") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let payload: Record<string, unknown>;
      try { payload = await request.json<Record<string, unknown>>(); }
      catch { return json({ error: "invalid_json" }, 400); }
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/terminal-release",
        { method: "POST", headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" }, body: JSON.stringify(payload) },
      );
    }
    if (url.pathname === "/api/admin/scenario-availability" && request.method === "POST") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let payload: Record<string, unknown>;
      try { payload = await request.json<Record<string, unknown>>(); }
      catch { return json({ error: "invalid_json" }, 400); }
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/scenario-availability",
        { method: "POST", headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" }, body: JSON.stringify(payload) },
      );
    }
    if (url.pathname === "/api/admin/scenario-play-modes" && request.method === "POST") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let payload: Record<string, unknown>;
      try {
        payload = await request.json<Record<string, unknown>>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/scenario-play-modes",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
          body: JSON.stringify(payload),
        },
      );
    }
    if (url.pathname === "/api/admin/terminal-catalog" && request.method === "POST") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let payload: Record<string, unknown>;
      try {
        payload = await request.json<Record<string, unknown>>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(
        "https://internal/internal/admin/terminal-catalog",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
          body: JSON.stringify(payload),
        },
      );
    }
    if (url.pathname === "/api/admin/game-player" && request.method === "POST") {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let payload: Record<string, unknown>;
      try {
        payload = await request.json<Record<string, unknown>>();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      const sessionId = cleanText(payload.session_id, 128);
      if (!SESSION_ID_PATTERN.test(sessionId)) return json({ error: "invalid_session_id" }, 400);
      const forwarded = new Request("https://internal/internal/admin/game-player", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-EscapeBot-Internal-Admin": "1",
        },
        body: JSON.stringify(payload),
      });
      return env.GAME_SESSIONS.getByName(sessionId).fetch(forwarded);
    }
    const adminSessionRoute = url.pathname.match(/^\/api\/admin\/sessions\/([^/]+)\/(support|spectate|finalize|extend|end|score-adjustment|checkpoint|game-reset)$/);
    if (adminSessionRoute) {
      const unauthorized = await authorizeAdmin(request, env);
      if (unauthorized) return unauthorized;
      let sessionId: string;
      try {
        sessionId = decodeURIComponent(adminSessionRoute[1]);
      } catch {
        return json({ error: "invalid_session_id" }, 400);
      }
      if (!SESSION_ID_PATTERN.test(sessionId)) return json({ error: "invalid_session_id" }, 400);
      const action = adminSessionRoute[2];
      if (action === "support" && request.method === "POST") {
        let payload: Record<string, unknown>;
        try {
          payload = await request.json<Record<string, unknown>>();
        } catch {
          return json({ error: "invalid_json" }, 400);
        }
        return env.GAME_SESSIONS.getByName(sessionId).fetch(
          "https://internal/internal/admin/support",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
            body: JSON.stringify(payload),
          },
        );
      }
      if (action === "spectate" && request.method === "GET") {
        const playerId = cleanText(url.searchParams.get("player_id"), 128);
        return env.GAME_SESSIONS.getByName(sessionId).fetch(
          `https://internal/internal/admin/spectate?player_id=${encodeURIComponent(playerId)}`,
          { headers: { "X-EscapeBot-Internal-Admin": "1" } },
        );
      }
      if (action === "finalize" && request.method === "POST") {
        let payload: Record<string, unknown>;
        try {
          payload = await request.json<Record<string, unknown>>();
        } catch {
          return json({ error: "invalid_json" }, 400);
        }
        return env.GAME_SESSIONS.getByName(sessionId).fetch(
          "https://internal/internal/admin/finalize",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
            body: JSON.stringify(payload),
          },
        );
      }
      if (new Set(["extend", "end", "score-adjustment", "checkpoint", "game-reset"]).has(action) && request.method === "POST") {
        let payload: Record<string, unknown>;
        try {
          payload = await request.json<Record<string, unknown>>();
        } catch {
          return json({ error: "invalid_json" }, 400);
        }
        return env.GAME_SESSIONS.getByName(sessionId).fetch(
          `https://internal/internal/admin/${action}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-EscapeBot-Internal-Admin": "1" },
            body: JSON.stringify(payload),
          },
        );
      }
      return json({ error: "method_not_allowed" }, 405);
    }
    if (url.pathname.startsWith("/api/")) return json({ error: "not_found" }, 404);
    if (url.pathname !== "/ws") return env.ASSETS.fetch(request);
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return json({ error: "websocket_upgrade_required" }, 426);
    }

    if (url.searchParams.get("channel") === "event") {
      const eventId = cleanText(url.searchParams.get("event_id"), 64);
      if (!EVENT_ID_PATTERN.test(eventId)) return json({ error: "invalid_event_id" }, 400);
      const forwarded = new Request("https://internal/internal/event/connect", {
        method: request.method,
        headers: request.headers,
      });
      forwarded.headers.set("X-EscapeBot-Internal-Admin", "1");
      return env.EVENTS.getByName(eventId).fetch(forwarded);
    }

    const sessionId = url.searchParams.get("session_id") ?? "";
    const clientId = url.searchParams.get("client_id") ?? "";
    if (!CLIENT_ID_PATTERN.test(clientId) || (sessionId && !SESSION_ID_PATTERN.test(sessionId))) {
      return json({ error: "invalid_session_or_client_id" }, 400);
    }

    const forwarded = new Request(request);
    if (sessionId) {
      forwarded.headers.set("X-EscapeBot-Session-Id", sessionId);
      return env.GAME_SESSIONS.getByName(sessionId).fetch(forwarded);
    }
    forwarded.headers.set("X-EscapeBot-Bootstrap", "1");
    return env.GAME_SESSIONS.getByName(DIRECTORY_OBJECT_NAME).fetch(forwarded);
  },
} satisfies ExportedHandler<Env>;

function supportChannelId(definition: Record<string, any>): string {
  const intercom = objectRecord(objectRecord(definition.components).intercom);
  return intercom.enabled ? String((intercom.channels || []).find((channel: any) => channel.role === "support")?.id || "") : "";
}
