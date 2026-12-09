"""agent-bus: strictly local, auditable cross-harness communication and coordination bus."""

__version__ = "0.2.0"

INLINE_LIMIT_BYTES = 4096
TASK_RESULT_LIMIT_BYTES = 8192
CONTEXT_PACK_LIMIT_BYTES = 8192
SUBJECT_LIMIT_BYTES = 160
CHECKPOINT_SUMMARY_LIMIT_BYTES = 2048

DEFAULT_HEARTBEAT_INTERVAL = 30
DEFAULT_LEADER_TTL = 120
DEFAULT_SESSION_STALE_TTL = 300
DEFAULT_LEASE_TTL = 1800
DEFAULT_CLAIM_TTL = 900
DEFAULT_COALESCE_MS = 1500
DEFAULT_RESUME_TTL = 86400

DEFAULT_STALL_IDLE_THRESHOLD = 180
DEFAULT_STALL_ACK_THRESHOLD = 300
DEFAULT_STALL_QUEUE_THRESHOLD = 120
DEFAULT_STALL_COOLDOWN = 600

ALLOWED_KINDS = (
    "task.assign",
    "task.result",
    "task.cancel",
    "query",
    "reply",
    "handoff",
    "blocker",
    "decision.needed",
    "notice",
    "leader.changed",
)

ALLOWED_PRIORITIES = ("urgent", "normal", "low")
ALLOWED_MODES = ("orchestrator", "peer", "subagent-host")
ALLOWED_LISTEN_MODES = ("off", "normal", "all")
ALLOWED_SESSION_STATUSES = (
    "online",
    "idle",
    "busy",
    "paused_quota",
    "stopped",
    "offline",
)
ALLOWED_LEASE_KINDS = ("glob", "task", "resource")
ALLOWED_SWARM_TASK_STATES = (
    "pending",
    "working",
    "in_review",
    "waiting_on_peer",
    "blocked",
    "done",
    "failed",
    "cancelled",
)

URGENT_DEFAULT_KINDS = frozenset(
    {"blocker", "decision.needed", "leader.changed", "task.cancel"}
)
LOW_DEFAULT_KINDS = frozenset({"notice"})
