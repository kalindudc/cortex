import { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import type { MemorySearchResult, ResourceScope, TaskState, Versions, WriteGuard } from "./contracts.ts";
import { canonicalDatabasePath, type OwnerLease, OwnershipError, tryAcquireOwnership } from "./ownership.ts";
import { dbPath, ensureConfigDir } from "./paths.ts";
import {
  MEMORY_LIMITS,
  memoryKeys,
  memoryPhrases,
  memoryRefs,
  memorySections,
  memoryTerms,
  recencyIntent,
} from "./memory.ts";

export type TaskStatus = "draft" | "open" | "review" | "blocked" | "done";
export type Severity = "progress" | "review" | "blocked";

export type Task = {
  id: number;
  lane: string;
  title: string;
  body: string | null;
  status: TaskStatus;
  priority: number | null;
  created: number;
  updated: number;
  tags: string[];
  /** Whether agent memory offers the task; a load by id ignores this flag. */
  memory_excluded: boolean;
  memory_exclusion?: MemoryExclusion;
};

export type MemoryExclusion = { excluded_by: string | null; reason: string | null; excluded_at: number | null };

/**
 * Internal SQL row shape: a `Task` with `tags` replaced by the
 * GROUP_CONCAT'd CSV string returned from the LEFT JOIN and
 * `memory_excluded` as SQLite's 0/1. Lives module-scope (not exported) so
 * the public `Task` type stays clean.
 */
type TaskRow = Omit<Task, "tags" | "memory_excluded" | "memory_exclusion"> &
  MemoryExclusion & { tag_csv: string | null; memory_excluded: number };

export type Update = {
  id: number;
  task_id: number;
  author: string;
  summary: string;
  body: string | null;
  severity: Severity;
  created: number;
};

export type Lane = {
  name: string;
  color: string | null;
  sort: number;
};

export type Tag = {
  name: string;
  color: string | null;
  created: number;
};

/**
 * Server-persisted notification row backing the desktop app's notification drawer.
 * `status` reuses the `TaskStatus` union so a client renders it with the
 * status marker and color — no bespoke notification colors. The value is a
 * SNAPSHOT of the task's status at
 * the moment the notification fired; later transitions on the task do NOT
 * mutate historical rows. `read` is converted from SQLite's INTEGER 0/1
 * to a JS boolean at the rowToNotification() boundary (SQLite has no
 * native BOOLEAN affinity).
 */
export type Notification = {
  id: number;
  task_id: number | null;
  author: string | null;
  status: TaskStatus;
  title: string;
  message: string;
  read: boolean;
  created: number;
};

export type AddNotificationInput = {
  task_id?: number | null;
  author?: string | null;
  status: TaskStatus;
  title: string;
  message: string;
};

/**
 * Internal SQL row shape for notifications: identical to `Notification`
 * but with `read` as the raw INTEGER 0/1 returned by SQLite. The boundary
 * conversion happens in rowToNotification(), mirroring the rowToTask()
 * pattern that splits `tag_csv` into `tags`.
 */
type NotificationRow = Omit<Notification, "read"> & { read: number };

/**
 * Response shape of `Store.relatedTasks(id)` and `GET /api/tasks/:id/related`.
 * Three disjoint buckets — a task appears in at most one (priority order:
 * referencedBy > references > shared). Each list is sorted by
 * `priority ASC, id ASC` to match the default task-list ordering.
 */
export type RelatedTasks = {
  /** Other tasks whose body or update summaries contain `@id`. */
  referencedBy: Task[];
  /** Tasks that the active task's body or update summaries reference via `@id`. */
  references: Task[];
  /** Tasks that share ≥1 NON-ORGANIZATIONAL tag with the active task
   *  (organizational tags listed in SHARED_TAG_BLOCKLIST are ignored —
   *  see the constant for the rationale). */
  shared: Task[];
};

/**
 * Tags excluded from the `shared` relatedness computation. These are
 * organizational/type tags ("this is a plan", "this is a PR description")
 * that mark category rather than topic; including them dilutes shared
 * relatedness to uselessness on large databases. Curated manually until
 * we add a richer tag-kind model.
 */
export const SHARED_TAG_BLOCKLIST: ReadonlySet<string> = new Set(["plan", "pr-desc", "research"]);

/**
 * A memory stream row: bodiless and token-lean. `synced` is the last time
 * the task's BODY changed (`_body_edits`), falling back to `created`;
 * title, status, lane, tag and update writes never move it.
 * `activity` is the newest of `created`, the last body change and the
 * newest update that is not a status audit or `created` row: bulk status
 * flips and lane/tag moves are not activity.
 */
export type MemoryStreamRow = Pick<
  Task,
  "id" | "title" | "lane" | "status" | "tags" | "updated" | "memory_excluded"
> & {
  synced: number;
  activity: number;
};
/** The newest stream a stream's same-lane `@id` link chain reaches (derived `_memory_links`). */
export type LinkedStream = { id: number; status: TaskStatus; activity: number };
/**
 * Why a stream is linked to a request without keywords: the request names it (`named`, key = the id), the
 * thread that started the caller's thread worked on it (`parent`, key = its author tag), a thread the request
 * mentions worked on it (`thread`, key = the thread id), or it mentions the request's ticket key (`ticket`) or
 * pull request (`pr`, key = `<repo path>#<number>`).
 */
export type MemoryLink = { kind: "named" | "parent" | "thread" | "ticket" | "pr"; key: string };

type MemoryRankingOptions = {
  lane?: string;
  boost?: string;
  recent?: boolean;
  phrases?: readonly (readonly string[])[];
  limit?: number;
  exclude?: readonly number[];
};
type LinkedMemoryRefs = {
  ids?: readonly number[];
  parent?: string;
  threads?: readonly string[];
  tickets?: readonly string[];
  prs?: readonly string[];
};
type LinkedMemoryOptions = { exclude?: readonly number[]; own?: readonly number[]; lane?: string; limit?: number };
/**
 * One memory-search hit (GET /api/memory/search); `latest` is null when the hit is its own chain head. A linked
 * hit carries `via` (no score, matched terms or snippet) and is listed before the ranked keyword hits.
 */
export type MemoryHit = MemoryStreamRow & {
  score: number;
  matched: string[];
  snippet: string;
  latest: LinkedStream | null;
  via?: MemoryLink;
};
/** One stream with its full update history (GET /api/memory/streams/:id). */
export type MemoryStream = {
  task: Task;
  updates: Update[];
  synced: number;
  /** Highest update id at the sync: updates above it are the breadcrumbs (ids order same-millisecond writes). */
  syncedUpdateId: number;
  /** The latest linked stream, or null when this stream is its own chain head. */
  latest: LinkedStream | null;
};

/**
 * Tag-name regex: lowercase letters, digits, `_`, `@`, `-`, length 1-32.
 * The trailing `-` inside the character class is literal (no escape needed).
 * Single source of truth — exported so the CLI flag parsers and HTTP route
 * handlers all gate through validateTagName() instead of duplicating the
 * regex.
 */
export const TAG_NAME_RE = /^[a-z0-9_@-]{1,32}$/;

/**
 * Inline reference grammar: `@<digits>` for a task ref, `#<tag-name>` for
 * a tag ref. Word-boundary lookbehind/lookahead keep us from matching
 * inside identifiers (`path@123`, `user@1example`) or URLs (`@123abc`),
 * and from matching markdown headings (`# Heading` — the space after `#`
 * is not in the tag character class so length-1 match fails).
 *
 * Used by the server's `Store.relatedTasks` scan; the desktop renderer
 * parses the same grammar through `src/lib/refGrammar.ts`. Each consumer
 * holds its own `RegExp` instance because the `g` flag mutates
 * `lastIndex`; this server-side instance is standalone so the module has
 * zero client imports. The tag character class is intentionally identical to
 * `TAG_NAME_RE`'s body so an in-text ref cannot validate but fail to
 * match a real tag.
 */
export const REF_RE = /(?<![A-Za-z0-9_])@(\d+)(?![A-Za-z0-9_])|(?<![A-Za-z0-9_])#([a-z0-9_@-]{1,32})(?![A-Za-z0-9_])/g;
export function validateTagName(s: string): string {
  const v = s.trim();
  if (!TAG_NAME_RE.test(v)) {
    throw new Error(`invalid tag name '${s}': must match [a-z0-9_@-]{1,32}`);
  }
  return v;
}

type AddTaskFields = {
  lane?: string;
  body?: string | null;
  priority?: number | null;
  status?: TaskStatus;
  /** Applied in the insert's transaction (validated first; missing tag rows are auto-created like setTaskTags). */
  tags?: string[];
  /** Attribution (`cortex add --as`): records the first `created` update by this author in the same transaction. */
  author?: string;
  memoryExcluded?: boolean;
  memoryExclusionReason?: string;
  /**
   * Also persist the `created` notification (attributed to
   * `author`) in the insert's transaction, as the daemon's create route does.
   */
  notification?: { author: string | null };
};

/** Everything one create committed, for publishing after the transaction. */
export type CreatedTask = { task: Task; created: Update | null; notification: Notification | null };

/** An atomic tag-membership delta: names to add and names to remove (disjoint). */
export type TagDelta = { add?: string[]; remove?: string[] };

/**
 * Task creation input. An ordinary create names its title; the opt-in
 * `untitled: true` form titles the task `untitled-<id>` inside the insert's
 * transaction, replacing the old POST-then-rename window. An explicit title
 * is never renamed.
 */
export type AddTaskInput =
  | (AddTaskFields & { title: string; untitled?: false })
  | (AddTaskFields & { untitled: true; title?: never });

export type EditTaskFields = {
  title?: string;
  body?: string | null;
  /** Anchor-based partial body edit. Mutually exclusive with `body`.
   *  Both `bodySearch` and `bodyReplace` MUST be present together; the
   *  search anchor must match exactly once in the current body or the
   *  operation throws BodySearchError (server returns 409). Empty string
   *  for `bodyReplace` is allowed (deletion). */
  bodySearch?: string;
  bodyReplace?: string;
  priority?: number | null;
  note?: { author: string; summary: string };
  unlessStatus?: readonly TaskStatus[];
};

export type EditedTask = Task & { update?: Update };

export function validateEditNote(value: unknown): EditTaskFields["note"] {
  if (value === undefined) return undefined;
  if (value === null || typeof value !== "object" || !("author" in value) || !("summary" in value)) {
    throw new Error("an edit note needs an author and summary");
  }
  const author = typeof value.author === "string" ? validateAuthorTag(value.author) : "";
  if (!author) throw new Error("an edit note needs an author");
  const { summary } = value;
  if (typeof summary !== "string" || !summary.trim() || summary.length > 4096) {
    throw new Error("an edit note summary must be non-blank and at most 4096 characters");
  }
  return { author, summary };
}

/**
 * `Store.readSnapshot` found no database file. Typed so callers decide what
 * absence means (e.g. an empty restore projection) instead of creating one.
 */
export class DatabaseNotFoundError extends Error {
  readonly path: string;
  constructor(path: string) {
    super(`cortex database not found: ${path}`);
    this.name = "DatabaseNotFoundError";
    this.path = path;
  }
}

// ---------- revisions, guards and receipts ----------
//
// Private side tables, never columns on the public tables: `SELECT t.*`
// stays clean, legacy `INSERT INTO tasks_new SELECT * FROM tasks` rebuilds
// keep working and the v1 data-only backup never sees them.
//   _database_identity   one row: this database's UUID
//   _resource_revisions  (resource, scope) -> opaque token. A write gives each
//                        changed scope a fresh random token; rows are never
//                        deleted, so deletes leave tombstones and reissued ids
//                        or names can never match a stale guard (ABA). Scopes
//                        with no row yet (legacy data) read as a token derived
//                        from (database UUID, resource, scope), so reads never
//                        write.
//   _mutation_receipts   mutation id -> request digest + JSON result, written
//                        in the SAME transaction as the mutation's effects;
//                        pruned after RECEIPT_RETENTION_MS.

/** Resource families that carry revision tokens. */
export type ResourceKind = "task" | "lane" | "tag";

const TASK_SCOPES: readonly ResourceScope[] = ["entity", "title", "body", "priority", "lane", "status"];
const CATALOG_SCOPES: readonly ResourceScope[] = ["entity", "definition"];

function scopesOf(kind: ResourceKind): readonly ResourceScope[] {
  return kind === "task" ? TASK_SCOPES : CATALOG_SCOPES;
}

function resourceKey(kind: ResourceKind, key: number | string): string {
  return `${kind}:${key}`;
}

function newToken(): string {
  return randomBytes(16).toString("hex");
}

/** One stale scope of a guarded write. */
export type VersionMismatch = { scope: ResourceScope; expected: string; current: string };

/**
 * A guarded write's `expected` versions no longer match (HTTP 412); nothing
 * was written. `current` holds every scope's token at rejection time so a
 * client can keep both versions and rebase against the incoming one.
 */
export class ConflictError extends Error {
  readonly code = "version_conflict" as const;
  readonly kind: ResourceKind;
  readonly key: number | string;
  readonly mismatches: readonly VersionMismatch[];
  readonly current: Versions;
  constructor(kind: ResourceKind, key: number | string, mismatches: VersionMismatch[], current: Versions) {
    super(`${kind} ${key} changed since it was read (stale: ${mismatches.map(m => m.scope).join(", ")})`);
    this.name = "ConflictError";
    this.kind = kind;
    this.key = key;
    this.mismatches = mismatches;
    this.current = current;
  }
}

/** A malformed or partial WriteGuard (HTTP 400), rejected before anything is read or written. */
export class WriteGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WriteGuardError";
  }
}

/** A mutation id that already committed a DIFFERENT request (digest mismatch); nothing was written. */
export class MutationReuseError extends Error {
  readonly mutationId: string;
  constructor(mutationId: string) {
    super(`mutation id '${mutationId}' was already used for a different request`);
    this.name = "MutationReuseError";
    this.mutationId = mutationId;
  }
}

const MUTATION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_TOKEN_LENGTH = 256;

function validateMutationId(id: unknown): string {
  if (typeof id !== "string" || !MUTATION_ID_RE.test(id)) {
    throw new WriteGuardError(
      "mutationId must be 1-128 characters of [A-Za-z0-9._:-], starting with a letter or digit",
    );
  }
  return id;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(item => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter(key => value[key] !== undefined)
      .sort();
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Receipt digest for `Store.runIdempotent`: SHA-256 (hex) of the canonical
 * JSON of `[operation, input]` — object keys sorted, `undefined` members
 * dropped, array order kept. Digest the complete request (target, fields and
 * guard.expected) so a retry that changed anything is rejected.
 */
export function mutationDigest(operation: string, input: unknown): string {
  return createHash("sha256")
    .update(canonicalJson([operation, input]))
    .digest("hex");
}

const TASK_STATUSES: readonly TaskStatus[] = ["draft", "open", "review", "blocked", "done"];

function assertTaskStatus(status: unknown): asserts status is TaskStatus {
  if (!TASK_STATUSES.includes(status as TaskStatus)) {
    throw new Error(`invalid status '${String(status)}': must be one of ${TASK_STATUSES.join(", ")}`);
  }
}

/** Options for a status write. */
export type StatusOptions = {
  /** Attribution stamp for the `status → x` audit row (default "system"). */
  author?: string | null;
  /**
   * Persist the transition notification in the same transaction,
   * only when the status actually changes. Callers set it for attributed agent
   * writes; a human's own change stays silent.
   */
  notify?: boolean;
};

/** Everything one status write committed, for publishing after the transaction. */
export type StatusChange = {
  task: Task;
  previous: TaskStatus;
  audit: Update;
  notification: Notification | null;
};

/** Result of `postUpdate`: the message row plus the status write it carried, if any. */
export type PostedUpdate = { update: Update; status: StatusChange | null };

/** Thrown when a bodySearch/bodyReplace operation cannot apply because
 *  the anchor matches zero or multiple times. The server dispatches both
 *  cases to HTTP 409 Conflict; agents read `kind` (and `matches` when
 *  ambiguous) to decide whether to re-read + retry or refine the anchor. */
export class BodySearchError extends Error {
  readonly kind: "not_found" | "ambiguous";
  readonly matches?: number;
  constructor(kind: "not_found" | "ambiguous", message: string, matches?: number) {
    super(message);
    this.name = "BodySearchError";
    this.kind = kind;
    if (matches !== undefined) this.matches = matches;
  }
}

export class EditStatusError extends Error {
  constructor(id: number, status: TaskStatus) {
    super(`task ${id} is ${status}`);
    this.name = "EditStatusError";
  }
}

/** Count occurrences of `needle` in `haystack` without overlap. Used by
 *  the bodySearch path to detect ambiguous anchors. Empty needle is
 *  caller-rejected upstream so we don't guard against the infinite loop
 *  that would produce here. */
function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const i = haystack.indexOf(needle, from);
    if (i === -1) return count;
    count++;
    from = i + needle.length;
  }
}

export type AddUpdateInput = {
  task_id: number;
  author: string;
  summary: string;
  body?: string | null;
  /** Also set the task's status in the SAME transaction: the message row, then the `status → x` audit row. */
  status?: TaskStatus;
  /** With `status`: persist its transition notification in that transaction (see StatusOptions.notify). */
  notify?: boolean;
};

export type AuthorTag = string;

/**
 * Validate an author tag posted via the CLI's REQUIRED `--as` flag.
 *
 * Rules (single chokepoint, called from both Store.addUpdate and server.ts):
 *   - no embedded newlines (would break per-line log/SSE rendering)
 *   - max 80 chars (sanity bound; session-id recipe stays well under this)
 *
 * Returns the trimmed value on success; throws on violation.
 */
export function validateAuthorTag(s: string): AuthorTag {
  if (s.includes("\n")) {
    throw new Error("author tag cannot contain newlines");
  }
  if (s.length > 80) {
    throw new Error(`author tag max 80 chars; got ${s.length}`);
  }
  return s.trim();
}

export function validateInitialExclusionReason(value: unknown, excluded: boolean): string | undefined {
  if (value === undefined) return undefined;
  if (!excluded) throw new Error("an initial exclusion reason requires --memory-excluded");
  if (typeof value !== "string" || !value.trim() || value.length > 300 || /[\r\n\x00]/.test(value)) {
    throw new Error("the initial exclusion reason must be one non-blank line of at most 300 characters");
  }
  return value.trim();
}

export type AddLaneInput = {
  name: string;
  color?: string | null;
  sort?: number;
};

export type EditLaneFields = {
  color?: string | null;
  sort?: number;
  /** new lane name. ON UPDATE CASCADE propagates to tasks.lane FK. */
  rename?: string;
};

export type ListTasksFilter = {
  lane?: string;
  status?: TaskStatus;
  /** AND semantics: task must carry every listed tag. */
  tags?: string[];
  /** Free-text search across title and body (case-insensitive substring). */
  search?: string;
  /** Title-only search (case-insensitive substring). */
  title?: string;
  /** Tag-name search (case-insensitive substring). */
  tagQuery?: string;
};

const now = (): number => Date.now();

/** How long a mutation receipt can be replayed; older ones are pruned on every Store.open. */
export const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

const clampInt = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, Math.trunc(Number.isFinite(value) ? value : min)));

/** One FTS5 phrase for a memory term (terms are letters/digits only; quotes are doubled defensively). */
const quoteTerm = (term: string): string => `"${term.replaceAll('"', '""')}"`;

/**
 * A stream's activity time over `tasks t LEFT JOIN _body_edits e`: its
 * creation, last body change and newest update, where status audits and the
 * `created` row do not count (34 bulk `status → done` flips once stamped
 * 55 tasks as the newest work).
 */
const ACTIVITY_SQL = `MAX(t.created, COALESCE(e.edited, 0), COALESCE((
    SELECT MAX(u.created) FROM updates u
     WHERE u.task_id = t.id AND u.summary NOT LIKE 'status \u2192 %' AND u.summary <> 'created'), 0))`;

/**
 * Over `tasks t`: 1 when the user keeps the task out of agent memory. The one
 * definition every memory read filters on (the index, stream lists, latest
 * linked), so no read can drift from the others.
 */
const MEMORY_EXCLUDED_SQL = "EXISTS (SELECT 1 FROM memory_exclusions x WHERE x.task_id = t.id)";
const MEMORY_UPDATE_SUMMARIES_SQL = `SELECT summary FROM updates
  WHERE task_id = ?1 AND summary NOT LIKE 'status \u2192 %' AND summary <> 'created' ORDER BY id`;

/**
 * A GROUP_CONCAT'd tag list as a sorted array. Sorted here, not with GROUP_CONCAT(... ORDER BY), which needs
 * SQLite 3.44: Bun uses the system SQLite on macOS, and macOS 15's is 3.43. Tag names are ASCII
 * (`TAG_NAME_RE`), so this order is SQLite's BINARY order.
 */
function splitTags(tagCsv: string | null): string[] {
  return tagCsv ? tagCsv.split(",").sort() : [];
}

/** The memory stream row: bodiless task columns, sorted tag list, `synced` (last body change, else `created`), `activity`. */
const STREAM_ROW_SELECT = `
  SELECT t.id, t.title, t.lane, t.status, t.updated,
         COALESCE(e.edited, t.created) AS synced,
         ${ACTIVITY_SQL} AS activity,
         COALESCE((SELECT GROUP_CONCAT(tag_name, ',') FROM task_tags WHERE task_id = t.id), '') AS tag_csv,
         ${MEMORY_EXCLUDED_SQL} AS memory_excluded
    FROM tasks t
    LEFT JOIN _body_edits e ON e.task_id = t.id`;

type StreamRowSql = Omit<MemoryStreamRow, "tags" | "memory_excluded"> & { tag_csv: string; memory_excluded: number };

const rowToStream = ({ tag_csv, memory_excluded, ...rest }: StreamRowSql): MemoryStreamRow => ({
  ...rest,
  tags: splitTags(tag_csv),
  memory_excluded: memory_excluded === 1,
});

export type StoreOpenOptions = {
  warnMigrations?: boolean;
  /**
   * Lease the caller already holds for this database (the daemon, withClient's
   * offline path, maintenance commands); validated, reused, never released by
   * close(). Without it, a file-backed open acquires its own lease.
   */
  owner?: OwnerLease;
};

/**
 * Ownership for a writable open: EVERY file-backed open owns its database.
 * A supplied lease must name the same canonical database and is reused;
 * otherwise the open acquires one for the Store's lifetime, throwing `busy`
 * when another owner holds it. There is no opt-out: code that already holds
 * the lease passes it. flock is per open file
 * description, so a second open of the same file in ONE process contends too
 * (share the Store, or pass the lease). `:memory:` has no file identity and
 * is exempt. Returns only a lease THIS open acquired. Readers that must not
 * own the database (dry-runs, doctor, tests beside a daemon) use
 * `Store.readSnapshot`.
 */
function claimOwnership(path: string, opts: StoreOpenOptions): OwnerLease | null {
  const inMemory = path === ":memory:";
  if (opts.owner) {
    const canonical = inMemory ? path : canonicalDatabasePath(path);
    if (canonical !== opts.owner.databasePath) {
      throw new OwnershipError("lease-mismatch", `ownership lease is for ${opts.owner.databasePath}, not ${canonical}`);
    }
    return null;
  }
  if (inMemory) return null;
  const canonical = canonicalDatabasePath(path);
  const lease = tryAcquireOwnership(canonical);
  if (lease === null) {
    throw new OwnershipError(
      "busy",
      `${canonical} is owned by another cortex process (a daemon or maintenance command); retry once it finishes`,
    );
  }
  return lease;
}

import {
  type KnowledgeListQuery,
  type KnowledgeList,
  validateKnowledgeQuery,
  type Knowledge,
  type MutationResult,
  type PageQuery,
  type ContextQuery,
  type Workstream,
  type WorkstreamListQuery,
  type WorkstreamRevision,
  type AdmissionHint,
  type Source,
  WorkstreamError,
  pageQuery,
  parseContextQuery,
  parseWorkstreamMutation,
  normalizeKnowledgeText,
  sameApplicability,
  sourceKey,
  scrubKnowledge,
  selectWorkstreamContext,
  REVIEW_HINT_LIMITS,
} from "./workstreams.ts";

export class Store {
  /** The database UUID, read once (it never changes for a database file). */
  private cachedDatabaseId: string | null = null;
  /** Mutation id of the innermost runIdempotent call currently executing its write. */
  private activeMutationId: string | null = null;
  private cachedMemoryProjection?: { select: string; join: string };

  private constructor(
    private readonly db: Database,
    private readonly databaseFile: string,
    private readonly ownedLease: OwnerLease | null = null,
  ) {}

  static open(path: string = dbPath(), opts: StoreOpenOptions = {}): Store {
    if (path !== ":memory:") {
      ensureConfigDir();
    }
    const acquired = claimOwnership(path, opts);
    let db: Database | null = null;
    try {
      db = new Database(path, { strict: true, create: true });
      db.run("PRAGMA journal_mode = WAL;");
      db.run("PRAGMA foreign_keys = ON;");
      const store = new Store(db, path, acquired);
      store.migrate();
      store.pruneReceipts();
      if (opts.warnMigrations !== false) {
        const pending = store.pendingMigrations();
        if (pending.length > 0) {
          console.warn(
            `cortex: database migrations pending (${pending.join(", ")}); run \`cortex init\` to apply them safely`,
          );
        }
      }
      return store;
    } catch (err) {
      try {
        db?.close();
      } catch {
        /* keep the original open failure */
      }
      acquired?.release();
      throw err;
    }
  }

  /**
   * Run `read` against a readonly, NON-creating connection inside one read
   * transaction, then close it. No migrate(), no WAL/foreign-key pragmas and
   * no ownership lease, so it is safe beside a live daemon and leaves the
   * data and schema of legacy databases untouched; writes fail with
   * SQLITE_READONLY. `read` must be synchronous. Throws
   * `DatabaseNotFoundError` when the file does not exist.
   */
  static readSnapshot<T>(path: string, read: (store: Store) => T): T {
    if (path === ":memory:") throw new TypeError("Store.readSnapshot needs a database file, not :memory:");
    if (!fs.existsSync(path)) throw new DatabaseNotFoundError(path);
    let db: Database;
    try {
      db = new Database(path, { readonly: true, strict: true });
    } catch (err) {
      if (!fs.existsSync(path)) throw new DatabaseNotFoundError(path);
      throw err;
    }
    try {
      const store = new Store(db, path);
      return db.transaction(() => read(store))();
    } finally {
      db.close();
    }
  }

  migrate(): void {
    this.db.transaction(() => {
      this.db.run(
        `CREATE TABLE IF NOT EXISTS workstreams (id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL);`,
      );
      this.db.run(
        `CREATE TABLE IF NOT EXISTS knowledge (id TEXT PRIMARY KEY, workstream_id TEXT NOT NULL REFERENCES workstreams(id), revision INTEGER NOT NULL, data TEXT NOT NULL);`,
      );
      this.db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_workstream ON knowledge(workstream_id);`);
      this.db.run(`CREATE INDEX IF NOT EXISTS idx_knowledge_review_app ON knowledge(
        workstream_id,
        json_extract(data, '$.applicability.environment.mode'), json_extract(data, '$.applicability.environment.value'),
        json_extract(data, '$.applicability.host.mode'), json_extract(data, '$.applicability.host.value')
      ) WHERE json_extract(data, '$.state') <> 'forgotten';`);
      this.db.run(
        `CREATE TABLE IF NOT EXISTS workstream_revisions (id TEXT NOT NULL, revision INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(id, revision));`,
      );
      this.db.run(`
        CREATE TABLE IF NOT EXISTS lanes (
          name  TEXT PRIMARY KEY,
          color TEXT,
          sort  INTEGER NOT NULL DEFAULT 0
        );
      `);
      this.db.run(`
        CREATE TABLE IF NOT EXISTS tasks (
          id       INTEGER PRIMARY KEY AUTOINCREMENT,
          lane     TEXT    NOT NULL DEFAULT 'now',
          title    TEXT    NOT NULL,
          body     TEXT,
          status   TEXT    NOT NULL DEFAULT 'open'
                   CHECK(status IN ('draft','open','review','blocked','done')),
          priority INTEGER,
          created  INTEGER NOT NULL,
          updated  INTEGER NOT NULL,
          FOREIGN KEY(lane) REFERENCES lanes(name) ON UPDATE CASCADE
        );
      `);
      this.db.run(`
        CREATE TABLE IF NOT EXISTS updates (
          id       INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id  INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          author   TEXT    NOT NULL,
          summary  TEXT    NOT NULL CHECK(length(summary) <= 4096),
          body     TEXT,
          severity TEXT    NOT NULL
                   CHECK(severity IN ('progress','review','blocked')),
          created  INTEGER NOT NULL
        );
      `);
      // Every per-task read of updates (listUpdates, memory activity, the
      // memory index's update log, the body-sync watermark) would otherwise
      // scan the whole table, so memory reads would grow as tasks x updates.
      // A rebuild migration drops it with the old table; the next writable
      // open re-creates it.
      this.db.run(`CREATE INDEX IF NOT EXISTS idx_updates_task ON updates(task_id);`);
      this.db.run(`
        CREATE TABLE IF NOT EXISTS _migrations (
          name       TEXT PRIMARY KEY,
          applied_at INTEGER NOT NULL
        );
      `);
      // Tag tables. `task_tags` cascades from BOTH parents:
      //   ON DELETE on tasks  -> mirrors `updates` so removeTask drops join rows
      //   ON DELETE on tags   -> `cortex tag rm -f` drops join rows but never tasks
      //   ON UPDATE on tags   -> rename via editTag propagates without manual updates
      this.db.run(`
        CREATE TABLE IF NOT EXISTS tags (
          name    TEXT PRIMARY KEY,
          color   TEXT,
          created INTEGER NOT NULL
        );
      `);
      this.db.run(`
        CREATE TABLE IF NOT EXISTS task_tags (
          task_id  INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
          tag_name TEXT    NOT NULL REFERENCES tags(name) ON UPDATE CASCADE ON DELETE CASCADE,
          PRIMARY KEY(task_id, tag_name)
        );
      `);
      // A side table rather than a tag so catalog or tag changes cannot turn exclusion off.
      this.db.run(`
        CREATE TABLE IF NOT EXISTS memory_exclusions (
          task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
          excluded_by TEXT,
          reason TEXT,
          excluded_at INTEGER
        );
      `);
      const exclusionColumns = this.memoryExclusionColumns();
      for (const [name, type] of [
        ["excluded_by", "TEXT"],
        ["reason", "TEXT"],
        ["excluded_at", "INTEGER"],
      ]) {
        if (!exclusionColumns.has(name)) this.db.run(`ALTER TABLE memory_exclusions ADD COLUMN ${name} ${type};`);
      }
      // Notifications: server-persisted notification feed. New table,
      // follows the `tags`/`task_tags` precedent — a `CREATE TABLE IF NOT
      // EXISTS` block, no entry in pendingMigrations()/applyMigrations()
      // (those are for schema TRANSFORMS on existing tables).
      //
      // task_id is nullable so future system messages without a task can
      // land here; cascade matches `updates` so removing a task drops its
      // notifications. `status` reuses the TaskStatus enum — see the
      // `Notification` type for the snapshot semantics. `read` is
      // INTEGER 0/1 because SQLite has no native BOOLEAN affinity; the
      // boundary conversion to JS boolean lives in rowToNotification().
      this.db.run(`
        CREATE TABLE IF NOT EXISTS notifications (
          id       INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id  INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
          author   TEXT,
          status   TEXT    NOT NULL
                   CHECK(status IN ('draft','open','review','blocked','done')),
          title    TEXT    NOT NULL,
          message  TEXT    NOT NULL,
          read     INTEGER NOT NULL DEFAULT 0 CHECK(read IN (0,1)),
          created  INTEGER NOT NULL
        );
      `);
      this.db.run(`CREATE INDEX IF NOT EXISTS idx_notifications_created ON notifications(created DESC);`);
      // Private concurrency metadata. Additive side tables under the
      // notifications precedent: CREATE TABLE IF NOT EXISTS, no
      // _migrations entry (no transform of an existing table), no foreign
      // keys or triggers (so the legacy table rebuilds and their integrity /
      // foreign_key checks never see them) and no AUTOINCREMENT. Never
      // exported by backups; wiped only by `cortex reset`. See the
      // "revisions, guards and receipts" block above for the token model.
      this.db.run(`
        CREATE TABLE IF NOT EXISTS _database_identity (
          id          INTEGER PRIMARY KEY CHECK(id = 1),
          database_id TEXT    NOT NULL,
          created     INTEGER NOT NULL
        );
      `);
      this.db.run(`INSERT OR IGNORE INTO _database_identity (id, database_id, created) VALUES (1, ?, ?);`, [
        randomUUID(),
        now(),
      ]);
      this.db.run(`
        CREATE TABLE IF NOT EXISTS _resource_revisions (
          resource TEXT NOT NULL,
          scope    TEXT NOT NULL
                   CHECK(scope IN ('entity','title','body','priority','lane','status','definition')),
          token    TEXT NOT NULL,
          PRIMARY KEY(resource, scope)
        ) WITHOUT ROWID;
      `);
      this.db.run(`
        CREATE TABLE IF NOT EXISTS _mutation_receipts (
          mutation_id TEXT    PRIMARY KEY,
          digest      TEXT    NOT NULL,
          result      TEXT    NOT NULL,
          created     INTEGER NOT NULL
        ) WITHOUT ROWID;
      `);
      this.db.run(`CREATE INDEX IF NOT EXISTS _mutation_receipts_created ON _mutation_receipts (created);`);
      // Body-sync record for agent memory: when each task's BODY last
      // changed, written ONLY by createTask and by editTask when the body
      // text actually changes. Staleness and breadcrumbs are measured from it,
      // never from `tasks.updated` (which status/lane writes also move).
      // Private metadata under the `_mutation_receipts` precedent: additive,
      // no foreign keys or triggers, never backed up. `update_id` is the
      // task's highest update id at the sync: the breadcrumb watermark (a post
      // in the same millisecond as the sync, but after it, still counts;
      // timestamps cannot order the two). removeTask deletes the row and the
      // backup merge forgets the ids it writes (a restore can reissue a deleted
      // id), so a restored task falls back to its archived `created`.
      this.db.run(`
        CREATE TABLE IF NOT EXISTS _body_edits (
          task_id   INTEGER PRIMARY KEY,
          edited    INTEGER NOT NULL,
          update_id INTEGER NOT NULL DEFAULT 0
        ) WITHOUT ROWID;
      `);
      this.db.run(`INSERT OR IGNORE INTO lanes (name, color, sort) VALUES ('now', '#fe8019', 0);`);
      // NOTE: pre-existing DBs may still have `wip_limit` (lanes) and
      // `focus`/`parked_at`/`park_note` (tasks) columns from earlier versions.
      // SQLite cannot drop columns without a full table rebuild; since each
      // carries a NOT NULL DEFAULT (or is nullable), leaving them in place is
      // harmless — our INSERT/SELECT no longer reference them.
    })();
    // Seed _migrations for DBs created with the current schema so they don't
    // show as pending on the next open.
    this._seedMigrations();
  }

  restoreWorkstreamRows(
    rows: {
      workstreams?: Record<string, unknown>[];
      knowledge?: Record<string, unknown>[];
      workstream_revisions?: Record<string, unknown>[];
    },
    apply = true,
  ) {
    const counts = { workstreams: 0, knowledge: 0, workstreamRevisions: 0 };
    return this.atomically(() => {
      for (const table of ["workstreams", "knowledge", "workstream_revisions"] as const) {
        for (const row of rows[table] ?? []) {
          if (
            typeof row.id !== "string" ||
            typeof row.data !== "string" ||
            !Number.isSafeInteger(row.revision) ||
            Number(row.revision) < 1
          )
            throw new Error("invalid canonical backup row");
          const parsed = JSON.parse(row.data) as Workstream | Knowledge | WorkstreamRevision;
          if (parsed.id !== row.id || parsed.revision !== row.revision)
            throw new Error("invalid canonical backup identity");
          if (table === "workstreams") {
            const w = parsed as Workstream;
            parseWorkstreamMutation({ op: "create", actor: w.actor, name: w.name, description: w.description });
            if (!w.id.startsWith("ws_") || typeof w.archived !== "boolean")
              throw new Error("invalid canonical workstream");
          } else if (table === "knowledge") {
            const e = parsed as Knowledge;
            if (
              e.workstreamId !== row.workstream_id ||
              !e.id.startsWith("kn_") ||
              ![
                "candidate",
                "approved",
                "disputed",
                "superseded",
                "recheck",
                "archived",
                "rejected",
                "forgotten",
              ].includes(e.state)
            )
              throw new Error("invalid canonical knowledge");
            if (e.state !== "forgotten")
              parseWorkstreamMutation({
                op: "propose",
                actor: e.actor,
                workstreamId: e.workstreamId,
                subject: e.subject,
                title: e.title,
                text: e.text,
                kind: e.kind,
                facet: e.facet,
                applicability: e.applicability,
                sources: e.sources,
                expiresAt: e.expiresAt,
              });
            if (e.state === "approved" && e.approval?.actor.type !== "human")
              throw new Error("invalid canonical approval");
            if (
              !this.db.query("SELECT 1 FROM workstreams WHERE id = ?").get(e.workstreamId) &&
              !(rows.workstreams ?? []).some(w => w.id === e.workstreamId)
            )
              throw new Error("canonical knowledge has no workstream");
          } else {
            const r = parsed as WorkstreamRevision;
            if (!r.snapshot || r.snapshot.id !== r.id || r.snapshot.revision !== r.revision)
              throw new Error("invalid canonical revision snapshot");
          }
          const existing =
            table === "workstream_revisions"
              ? this.db
                  .query<{ data: string }, [string, number]>(
                    "SELECT data FROM workstream_revisions WHERE id = ? AND revision = ?",
                  )
                  .get(row.id, Number(row.revision))
              : this.db.query<{ data: string }, [string]>(`SELECT data FROM ${table} WHERE id = ?`).get(row.id);
          if (existing) {
            if (canonicalJson(JSON.parse(existing.data)) !== canonicalJson(parsed))
              throw new Error(`canonical restore collision for ${row.id}; destination differs; nothing overwritten`);
            continue;
          }
          if (apply) {
            if (table === "knowledge")
              this.db.run("INSERT INTO knowledge(id, workstream_id, revision, data) VALUES (?, ?, ?, ?)", [
                row.id,
                String(row.workstream_id),
                Number(row.revision),
                row.data,
              ]);
            else
              this.db.run(`INSERT INTO ${table}(id, revision, data) VALUES (?, ?, ?)`, [
                row.id,
                Number(row.revision),
                row.data,
              ]);
          }
          if (table === "workstream_revisions") counts.workstreamRevisions++;
          else counts[table]++;
        }
      }
      return counts;
    });
  }

  private workstreamEntity<T extends Workstream | Knowledge>(table: "workstreams" | "knowledge", id: string): T {
    const row = this.db.query<{ data: string }, [string]>(`SELECT data FROM ${table} WHERE id = ?`).get(id);
    if (!row) throw new WorkstreamError(`${id} not found`, 404);
    return JSON.parse(row.data) as T;
  }

  private canonicalCount(sql: string, values: (string | number)[] = []): number {
    const row = this.db.query<{ n: number }, (string | number)[]>(sql).get(...values);
    if (!row) throw new Error("Canonical count query returned no row");
    return row.n;
  }

  listKnowledge(query: KnowledgeListQuery = {}): KnowledgeList {
    validateKnowledgeQuery(query);
    const { limit, offset } = pageQuery(query);
    const filters: string[] = [];
    const values: (string | number)[] = [];
    if (query.workstream !== undefined) {
      this.workstreamEntity("workstreams", query.workstream);
      filters.push("k.workstream_id = ?");
      values.push(query.workstream);
    } else filters.push("json_extract(w.data, '$.archived') = 0");
    if (query.query !== undefined) {
      filters.push(
        "instr(lower(json_extract(k.data, '$.title') || ' ' || json_extract(k.data, '$.text') || ' ' || json_extract(k.data, '$.subject') || ' ' || json_extract(k.data, '$.facet') || ' ' || json_extract(w.data, '$.name')), lower(?)) > 0",
      );
      values.push(query.query);
    }
    if (query.states) {
      filters.push(`json_extract(k.data, '$.state') IN (${query.states.map(() => "?").join(",")})`);
      values.push(...query.states);
    }
    if (query.reviewOnly) {
      filters.push(
        "(json_extract(k.data, '$.state') IN ('candidate', 'disputed', 'recheck') OR (json_extract(k.data, '$.state') = 'approved' AND julianday(json_extract(k.data, '$.expiresAt')) <= julianday(?)))",
      );
      values.push(new Date().toISOString());
    }
    const from = `FROM knowledge k JOIN workstreams w ON w.id = k.workstream_id WHERE ${filters.length ? filters.join(" AND ") : "1"}`;
    const total = this.canonicalCount(`SELECT COUNT(*) AS n ${from}`, values);
    const rows = this.db
      .query<{ data: string; workstream: string }, (string | number)[]>(
        `SELECT k.data, w.data AS workstream ${from} ORDER BY json_extract(k.data, '$.createdAt'), k.rowid LIMIT ? OFFSET ?`,
      )
      .all(...values, limit, offset);
    const items = rows.map(row => ({
      entry: JSON.parse(row.data) as Knowledge,
      workstream: JSON.parse(row.workstream) as Workstream,
      hints: [] as AdmissionHint[],
    }));
    for (const item of items) {
      if (item.entry.state !== "candidate") continue;
      const e = item.entry;
      const { environment, host } = e.applicability;
      const neighbors = this.db
        .query<{ data: string }, (string | number | null)[]>(
          `SELECT data FROM knowledge WHERE workstream_id = ?
             AND json_extract(data, '$.applicability.environment.mode') = ?
             AND json_extract(data, '$.applicability.environment.value') IS ?
             AND json_extract(data, '$.applicability.host.mode') = ?
             AND json_extract(data, '$.applicability.host.value') IS ?
             AND json_extract(data, '$.state') <> 'forgotten' AND id <> ?
           ORDER BY rowid DESC LIMIT ?`,
        )
        .all(
          e.workstreamId,
          environment.mode,
          environment.mode === "value" ? environment.value : null,
          host.mode,
          host.mode === "value" ? host.value : null,
          e.id,
          REVIEW_HINT_LIMITS.neighbors,
        );
      const refs = new Set(e.sources.map(sourceKey));
      for (const row of neighbors) {
        const other = JSON.parse(row.data) as Knowledge;
        const reason =
          normalizeKnowledgeText(other.subject) === normalizeKnowledgeText(e.subject)
            ? "same-subject"
            : normalizeKnowledgeText(other.text) === normalizeKnowledgeText(e.text)
              ? "same-text"
              : other.sources.some(s => refs.has(sourceKey(s)))
                ? "shared-source"
                : null;
        if (reason) item.hints.push({ id: other.id, reason });
        if (item.hints.length === REVIEW_HINT_LIMITS.hints) break;
      }
    }
    return { items, total, limit, offset };
  }

  listWorkstreams(query: WorkstreamListQuery = {}) {
    const { limit, offset } = pageQuery(query);
    if (query.archived !== undefined && typeof query.archived !== "boolean")
      throw new WorkstreamError("archived must be boolean");
    const where = query.archived ? "" : "WHERE json_extract(data, '$.archived') = 0";
    const total = this.canonicalCount(`SELECT COUNT(*) AS n FROM workstreams ${where}`);
    const rows = this.db
      .query<{ data: string }, [number, number]>(`SELECT data FROM workstreams ${where} ORDER BY id LIMIT ? OFFSET ?`)
      .all(limit, offset);
    return { workstreams: rows.map(row => JSON.parse(row.data) as Workstream), total, limit, offset };
  }

  showWorkstream(id: string, query: PageQuery = {}) {
    const { limit, offset } = pageQuery(query);
    const workstream = this.workstreamEntity<Workstream>("workstreams", id);
    const total = this.canonicalCount("SELECT COUNT(*) AS n FROM knowledge WHERE workstream_id = ?", [id]);
    const rows = this.db
      .query<{ data: string }, [string, number, number]>(
        "SELECT data FROM knowledge WHERE workstream_id = ? ORDER BY rowid LIMIT ? OFFSET ?",
      )
      .all(id, limit, offset);
    return { workstream, entries: rows.map(row => JSON.parse(row.data) as Knowledge), total, limit, offset };
  }

  readWorkstream(id: string, query: ContextQuery = {}) {
    parseContextQuery(query);
    const workstream = this.workstreamEntity<Workstream>("workstreams", id);
    const rows = this.db
      .query<{ data: string }, [string, string]>(
        `SELECT data FROM knowledge WHERE workstream_id = ? AND json_extract(data, '$.state') IN ('approved', 'disputed', 'recheck') AND (json_extract(data, '$.facet') = 'orientation' OR json_extract(data, '$.facet') = ?) ORDER BY rowid LIMIT 501`,
      )
      .all(id, query.topic ?? "orientation");
    if (rows.length > 500)
      throw new WorkstreamError(
        "Context exceeds 500 reviewable entries; narrow the topic or archive entries. Nothing delivered.",
        409,
      );
    return selectWorkstreamContext(
      workstream,
      rows.map(row => JSON.parse(row.data) as Knowledge),
      query,
    );
  }

  workstreamEntry(id: string): Knowledge {
    return this.workstreamEntity<Knowledge>("knowledge", id);
  }

  workstreamHistory(id: string, query: PageQuery = {}) {
    const { limit, offset } = pageQuery(query);
    const total = this.canonicalCount("SELECT COUNT(*) AS n FROM workstream_revisions WHERE id = ?", [id]);
    if (!total) throw new WorkstreamError(`${id} not found`, 404);
    const rows = this.db
      .query<{ data: string }, [string, number, number]>(
        "SELECT data FROM workstream_revisions WHERE id = ? ORDER BY revision LIMIT ? OFFSET ?",
      )
      .all(id, limit, offset);
    return { revisions: rows.map(row => JSON.parse(row.data) as WorkstreamRevision), total, limit, offset };
  }

  private saveWorkstreamEntity(entity: Workstream | Knowledge, action: string, reason: string, fresh = false): void {
    const isKnowledge = "workstreamId" in entity;
    const table = isKnowledge ? "knowledge" : "workstreams";
    if (fresh) {
      if (isKnowledge)
        this.db.run("INSERT INTO knowledge(id, workstream_id, revision, data) VALUES (?, ?, ?, ?)", [
          entity.id,
          entity.workstreamId,
          entity.revision,
          JSON.stringify(entity),
        ]);
      else
        this.db.run("INSERT INTO workstreams(id, revision, data) VALUES (?, ?, ?)", [
          entity.id,
          entity.revision,
          JSON.stringify(entity),
        ]);
    } else {
      const changed = this.db.run(`UPDATE ${table} SET revision = ?, data = ? WHERE id = ? AND revision = ?`, [
        entity.revision,
        JSON.stringify(entity),
        entity.id,
        entity.revision - 1,
      ]);
      if (changed.changes !== 1)
        throw new WorkstreamError("revision conflict; reread before retrying; input was not applied", 409);
    }
    const revision: WorkstreamRevision = {
      id: entity.id,
      revision: entity.revision,
      actor: entity.actor,
      at: entity.updatedAt,
      action,
      reason,
      snapshot: entity,
    };
    this.db.run("INSERT INTO workstream_revisions(id, revision, data) VALUES (?, ?, ?)", [
      entity.id,
      entity.revision,
      JSON.stringify(revision),
    ]);
  }

  private assertKnowledgeSubjectFree(entry: Knowledge, except: string[] = []): void {
    const rows = this.db
      .query<{ data: string }, [string]>(
        "SELECT data FROM knowledge WHERE workstream_id = ? AND json_extract(data, '$.state') = 'approved'",
      )
      .all(entry.workstreamId);
    if (
      rows.some(row => {
        const e = JSON.parse(row.data) as Knowledge;
        return (
          e.id !== entry.id &&
          !except.includes(e.id) &&
          sameApplicability(e.applicability, entry.applicability) &&
          normalizeKnowledgeText(e.subject) === normalizeKnowledgeText(entry.subject)
        );
      })
    )
      throw new WorkstreamError(
        "An approved entry already owns this subject/applicability; use explicit supersession of that entry",
        409,
      );
  }

  private liveConflicts(entry: Knowledge): string[] {
    return entry.conflicts.filter(id => {
      const row = this.db.query<{ data: string }, [string]>("SELECT data FROM knowledge WHERE id = ?").get(id);
      return (
        row !== null &&
        !["forgotten", "archived", "rejected", "superseded"].includes((JSON.parse(row.data) as Knowledge).state)
      );
    });
  }

  mutateWorkstream(input: unknown): MutationResult {
    const m = parseWorkstreamMutation(input);
    return this.atomically((): MutationResult => {
      const at = new Date().toISOString();
      const human = () => {
        if (m.actor.type !== "human") throw new WorkstreamError("This operation requires an explicit human actor");
      };
      const guard = (e: Workstream | Knowledge, expected: number) => {
        if (e.revision !== expected)
          throw new WorkstreamError(
            `revision conflict for ${e.id}: expected ${expected}, current ${e.revision}; input was not applied`,
            409,
          );
      };
      const next = <T extends Workstream | Knowledge>(e: T): T => ({
        ...e,
        revision: e.revision + 1,
        updatedAt: at,
        actor: m.actor,
      });
      const reserveId = (id: string) => {
        if (
          this.db
            .query(
              "SELECT 1 FROM workstreams WHERE id = ? UNION ALL SELECT 1 FROM knowledge WHERE id = ? UNION ALL SELECT 1 FROM workstream_revisions WHERE id = ? LIMIT 1",
            )
            .get(id, id, id)
        )
          throw new WorkstreamError("Canonical ID is already in use; input was not applied", 409);
        return id;
      };
      const requireSources = (sources: Source[]) => {
        if (!sources.length) throw new WorkstreamError("Acceptance requires at least one explicit source");
      };
      if (m.op === "create") {
        const workstream: Workstream = {
          id: reserveId(m.id ?? `ws_${crypto.randomUUID()}`),
          name: m.name,
          description: m.description ?? "",
          revision: 1,
          archived: false,
          createdAt: at,
          updatedAt: at,
          actor: m.actor,
        };
        this.saveWorkstreamEntity(workstream, m.op, "", true);
        return { outcome: "created", workstream };
      }
      if (m.op === "edit-workstream") {
        human();
        const old = this.workstreamEntity<Workstream>("workstreams", m.id);
        guard(old, m.expectedRevision);
        const workstream = {
          ...next(old),
          name: m.name ?? old.name,
          description: m.description ?? old.description,
          archived: m.archived ?? old.archived,
        };
        this.saveWorkstreamEntity(workstream, m.op, m.reason);
        return { outcome: "updated", workstream };
      }
      if (m.op === "propose" || m.op === "save-approved") {
        if (m.op === "save-approved") {
          human();
          requireSources(m.sources);
        }
        const id = reserveId(m.id ?? `kn_${crypto.randomUUID()}`);
        const w = this.workstreamEntity<Workstream>("workstreams", m.workstreamId);
        if (w.archived) throw new WorkstreamError("workstream is archived", 409);
        const rows = this.db
          .query<{ data: string }, [string]>("SELECT data FROM knowledge WHERE workstream_id = ?")
          .all(m.workstreamId);
        const hints: AdmissionHint[] = [];
        const submittedSources = new Set(m.sources.map(sourceKey));
        for (const row of rows) {
          const e = JSON.parse(row.data) as Knowledge;
          if (e.state === "forgotten" || !sameApplicability(e.applicability, m.applicability)) continue;
          const sameSubject = normalizeKnowledgeText(e.subject) === normalizeKnowledgeText(m.subject);
          const sameText = normalizeKnowledgeText(e.text) === normalizeKnowledgeText(m.text);
          const existing = new Set(e.sources.map(sourceKey));
          const sharedSource = [...submittedSources].some(key => existing.has(key));
          if (sameSubject || sameText || sharedSource)
            hints.push({ id: e.id, reason: sameSubject ? "same-subject" : sameText ? "same-text" : "shared-source" });
          if (
            sameSubject &&
            sameText &&
            e.facet === m.facet &&
            e.kind === m.kind &&
            e.expiresAt === (m.expiresAt ?? null) &&
            [...submittedSources].every(key => existing.has(key))
          ) {
            if (m.op === "save-approved")
              throw new WorkstreamError(
                "Identical knowledge already exists; review it explicitly; input was not applied",
                409,
              );
            return {
              outcome: "no-save",
              entry: e,
              hints,
              reason:
                "Identical normalized claim and subject, facet, kind, applicability and expiry with no new evidence; existing entry preserved. Other collisions are review hints, not semantic no-save decisions.",
            };
          }
        }
        const entry: Knowledge = {
          id,
          workstreamId: m.workstreamId,
          subject: m.subject,
          title: m.title,
          text: m.text,
          kind: m.kind,
          state: m.op === "save-approved" ? "approved" : "candidate",
          facet: m.facet,
          applicability: m.applicability,
          sources: [...new Map(m.sources.map(s => [sourceKey(s), s])).values()],
          revision: 1,
          actor: m.actor,
          createdAt: at,
          updatedAt: at,
          expiresAt: m.expiresAt ?? null,
          approval: m.op === "save-approved" ? { actor: m.actor, at } : null,
          supersedes: [],
          supersededBy: null,
          conflicts: [],
        };
        if (m.op === "save-approved") this.assertKnowledgeSubjectFree(entry);
        this.saveWorkstreamEntity(entry, m.op, m.op === "save-approved" ? m.reason : "", true);
        return { outcome: "created", entry, hints: hints.slice(0, 100) };
      }
      const old = this.workstreamEntity<Knowledge>("knowledge", m.id);
      guard(old, m.expectedRevision);
      if (old.state === "forgotten") throw new WorkstreamError("forgotten knowledge cannot be restored or edited", 409);
      const entry = next(old);
      const protectedDirective = (e: Knowledge) =>
        e.kind === "directive" && e.approval !== null && e.state === "approved";
      if (m.op === "accept") {
        human();
        if (old.state !== "candidate") throw new WorkstreamError("Acceptance requires a current candidate", 409);
        requireSources(old.sources);
        const w = this.workstreamEntity<Workstream>("workstreams", old.workstreamId);
        if (w.archived) throw new WorkstreamError("workstream is archived", 409);
        entry.applicability = m.applicability;
        entry.title = m.title ?? old.title;
        entry.text = m.text ?? old.text;
        entry.kind = m.kind ?? old.kind;
        if (m.supersede) {
          const other = this.workstreamEntity<Knowledge>("knowledge", m.supersede.id);
          guard(other, m.supersede.expectedRevision);
          if (
            entry.id === other.id ||
            entry.workstreamId !== other.workstreamId ||
            (!sameApplicability(entry.applicability, other.applicability) &&
              !(
                other.state === "approved" &&
                Object.values(other.applicability).some(d => d.mode === "unknown") &&
                (["environment", "host"] as const).every(name => {
                  const before = other.applicability[name];
                  const after = entry.applicability[name];
                  return before.mode === "unknown"
                    ? after.mode !== "unknown"
                    : JSON.stringify(before) === JSON.stringify(after);
                })
              ))
          )
            throw new WorkstreamError(
              "Relation requires different entries in the same workstream and applicability",
              409,
            );
          if (["forgotten", "archived", "rejected", "superseded"].includes(other.state))
            throw new WorkstreamError("Historical entries cannot acquire active relations", 409);
          if (
            this.liveConflicts(old).some(id => id !== other.id) ||
            this.liveConflicts(other).some(id => id !== old.id)
          )
            throw new WorkstreamError("Additional conflicts require separate resolution; no partial approval", 409);
          if (protectedDirective(other) && entry.kind !== "directive")
            throw new WorkstreamError("Only a human-approved directive can supersede an approved directive", 409);
          this.assertKnowledgeSubjectFree(entry, [other.id]);
          entry.supersedes = [...new Set([...entry.supersedes, other.id])];
          entry.conflicts = [];
          const revisedOther = { ...next(other), state: "superseded" as const, supersededBy: entry.id, conflicts: [] };
          this.saveWorkstreamEntity(revisedOther, m.op, m.reason);
        } else {
          if (this.liveConflicts(old).length)
            throw new WorkstreamError("Resolve conflicts through explicit supersession before approving", 409);
          this.assertKnowledgeSubjectFree(entry);
        }
        entry.state = "approved";
        entry.conflicts = [];
        entry.approval = { actor: m.actor, at };
      } else if (m.op === "edit") {
        if (m.kind !== undefined || m.applicability !== undefined) {
          human();
          if (old.state !== "candidate")
            throw new WorkstreamError("Kind or applicability edits require a current candidate", 409);
        }
        if (protectedDirective(old)) human();
        if (["superseded", "archived", "rejected"].includes(old.state)) human();
        const { op: _op, actor: _actor, id: _id, expectedRevision: _expected, reason: _reason, ...fields } = m;
        Object.assign(entry, fields);
        entry.state = "candidate";
        entry.approval = null;
      } else if (m.op === "evidence") {
        const existing = new Set(old.sources.map(sourceKey));
        const added = m.sources.filter(s => !existing.has(sourceKey(s)));
        if (!added.length)
          return {
            outcome: "no-save",
            entry: old,
            reason: "All evidence already saved; repetition is not corroboration.",
          };
        entry.sources = [...new Map([...old.sources, ...added].map(s => [sourceKey(s), s])).values()];
        if (entry.sources.length > 100) throw new WorkstreamError("At most 100 distinct sources per entry");
      } else if (m.op === "transition") {
        human();
        if (m.state === "approved") {
          if (old.state === "superseded")
            throw new WorkstreamError("Use explicit supersession to replace a superseded entry", 409);
          if (this.liveConflicts(old).length)
            throw new WorkstreamError("Resolve conflicts through explicit supersession before approving", 409);
          entry.conflicts = [];
          const w = this.workstreamEntity<Workstream>("workstreams", old.workstreamId);
          if (w.archived) throw new WorkstreamError("workstream is archived", 409);
          this.assertKnowledgeSubjectFree(old);
          entry.approval = { actor: m.actor, at };
        }
        entry.state = m.state;
        if (m.state === "forgotten") {
          Object.assign(entry, scrubKnowledge(entry));
          const rows = this.db
            .query<{ data: string; revision: number }, [string]>(
              "SELECT data, revision FROM workstream_revisions WHERE id = ?",
            )
            .all(old.id);
          for (const row of rows) {
            const r = JSON.parse(row.data) as WorkstreamRevision;
            r.snapshot = scrubKnowledge(r.snapshot as Knowledge);
            r.reason = "Content forgotten";
            this.db.run("UPDATE workstream_revisions SET data = ? WHERE id = ? AND revision = ?", [
              JSON.stringify(r),
              old.id,
              row.revision,
            ]);
          }
        }
      } else {
        const other = this.workstreamEntity<Knowledge>("knowledge", m.otherId);
        guard(other, m.otherExpectedRevision);
        if (
          old.id === other.id ||
          old.workstreamId !== other.workstreamId ||
          !sameApplicability(old.applicability, other.applicability)
        )
          throw new WorkstreamError(
            "Relation requires different entries in the same workstream and applicability",
            409,
          );
        if (
          ["forgotten", "archived", "rejected", "superseded"].includes(other.state) ||
          ["archived", "rejected", "superseded"].includes(old.state)
        )
          throw new WorkstreamError("Historical entries cannot acquire active relations", 409);
        const revisedOther = next(other);
        if (m.op === "conflict") {
          entry.conflicts = [...new Set([...entry.conflicts, other.id])];
          revisedOther.conflicts = [...new Set([...other.conflicts, old.id])];
          if (!protectedDirective(old) || m.actor.type === "human") entry.state = "disputed";
          if (!protectedDirective(other) || m.actor.type === "human") revisedOther.state = "disputed";
        } else {
          human();
          if (
            this.liveConflicts(old).some(id => id !== other.id) ||
            this.liveConflicts(other).some(id => id !== old.id)
          )
            throw new WorkstreamError("Additional conflicts require separate resolution; no partial approval", 409);
          if (protectedDirective(other) && old.kind !== "directive")
            throw new WorkstreamError("Only a human-approved directive can supersede an approved directive", 409);
          this.assertKnowledgeSubjectFree(old, [other.id]);
          entry.state = "approved";
          entry.approval = { actor: m.actor, at };
          entry.supersedes = [...new Set([...entry.supersedes, other.id])];
          entry.conflicts = [];
          revisedOther.state = "superseded";
          revisedOther.supersededBy = entry.id;
          revisedOther.conflicts = [];
        }
        this.saveWorkstreamEntity(revisedOther, m.op, m.reason);
      }
      this.saveWorkstreamEntity(
        entry,
        m.op,
        m.op === "transition" && m.state === "forgotten" ? "Content forgotten" : m.reason,
      );
      return { outcome: "updated", entry };
    });
  }

  /** For DBs created before the _migrations table existed, seed entries
   *  when the schema already matches the desired state. Idempotent. */
  private _seedMigrations(): void {
    const tasksDdl = this.db
      .query<{ sql: string | null }, []>("SELECT sql FROM sqlite_master WHERE name='tasks';")
      .get();
    if (!tasksDdl?.sql?.includes("CHECK(status IN ('open','review','blocked','done'))")) {
      this.db.run(`INSERT OR IGNORE INTO _migrations (name, applied_at) VALUES (?, ?);`, ["tasks-status-draft", now()]);
    }
    // tasks-priority-nullable: seed when the live `tasks` DDL already
    // shows `priority INTEGER` without NOT NULL / DEFAULT 1, i.e. a fresh
    // DB created after this migration landed. Detected by absence of the
    // pre-migration string.
    if (tasksDdl?.sql && !tasksDdl.sql.includes("priority INTEGER NOT NULL DEFAULT 1")) {
      this.db.run(`INSERT OR IGNORE INTO _migrations (name, applied_at) VALUES (?, ?);`, [
        "tasks-priority-nullable",
        now(),
      ]);
    }
    const updatesDdl = this.db
      .query<{ sql: string | null }, []>("SELECT sql FROM sqlite_master WHERE name='updates';")
      .get();
    if (!updatesDdl?.sql?.includes("length(summary) <= 200")) {
      this.db.run(`INSERT OR IGNORE INTO _migrations (name, applied_at) VALUES (?, ?);`, [
        "updates-summary-1024",
        now(),
      ]);
    }
    // updates-summary-4096: seed only when the live DDL already carries the
    // 4096 cap (fresh DB). A 1024-era DB must NOT be seeded here — it is
    // picked up as pending below.
    if (updatesDdl?.sql?.includes("length(summary) <= 4096")) {
      this.db.run(`INSERT OR IGNORE INTO _migrations (name, applied_at) VALUES (?, ?);`, [
        "updates-summary-4096",
        now(),
      ]);
    }
  }

  /** Return a list of pending migration names.
   *  Checks _migrations table first, then falls back to schema inspection
   *  for legacy DBs created before _migrations existed. Never writes, so it
   *  is safe inside readSnapshot, where a pre-_migrations database has no
   *  such table yet (read as nothing applied). */
  pendingMigrations(): string[] {
    const applied = new Set(
      this.hasTable("_migrations")
        ? this.db
            .query<{ name: string }, []>("SELECT name FROM _migrations;")
            .all()
            .map(r => r.name)
        : [],
    );
    const pending: string[] = [];

    if (!applied.has("tasks-status-draft")) {
      const tasksDdl = this.db
        .query<{ sql: string | null }, []>("SELECT sql FROM sqlite_master WHERE name='tasks';")
        .get();
      if (tasksDdl?.sql?.includes("CHECK(status IN ('open','review','blocked','done'))")) {
        pending.push("tasks-status-draft");
      }
    }

    if (!applied.has("tasks-priority-nullable")) {
      const tasksDdl = this.db
        .query<{ sql: string | null }, []>("SELECT sql FROM sqlite_master WHERE name='tasks';")
        .get();
      if (tasksDdl?.sql?.includes("priority INTEGER NOT NULL DEFAULT 1")) {
        pending.push("tasks-priority-nullable");
      }
    }

    if (!applied.has("updates-summary-1024")) {
      const updatesDdl = this.db
        .query<{ sql: string | null }, []>("SELECT sql FROM sqlite_master WHERE name='updates';")
        .get();
      if (updatesDdl?.sql?.includes("length(summary) <= 200")) {
        pending.push("updates-summary-1024");
      }
    }

    if (!applied.has("updates-summary-4096")) {
      const updatesDdl = this.db
        .query<{ sql: string | null }, []>("SELECT sql FROM sqlite_master WHERE name='updates';")
        .get();
      // Pending for EVERY older cap, not just 1024: a 200-era DB gets both
      // rebuilds queued in one applyMigrations() pass (1024 runs first —
      // list order — then 4096 rebuilds again) instead of needing a second
      // `cortex init` to reach the current cap.
      const sql = updatesDdl?.sql ?? "";
      if (sql.includes("length(summary) <= 200") || sql.includes("length(summary) <= 1024")) {
        pending.push("updates-summary-4096");
      }
    }

    return pending;
  }

  /** Apply every pending migration using SQLite's safe table-rebuild pattern.
   *  Before each migration a backup is created via VACUUM INTO. After the
   *  data copy, row counts, integrity_check, and foreign_key_check are run.
   *  The old table is ONLY dropped after all validations pass. If anything
   *  fails the old table is kept, the new table is discarded, and an error
   *  is thrown with the backup path for manual recovery.
   *
   *  Returns the names of migrations that were applied. */
  applyMigrations(): string[] {
    const pending = this.pendingMigrations();
    if (pending.length === 0) return [];

    const applied: string[] = [];
    const ts = now();
    const dbFile = dbPath();

    for (const name of pending) {
      // --- 1. Backup ---
      const backupPath = `${dbFile}.bak.${name}.${ts}`;
      try {
        this.db.run(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
      } catch (err) {
        throw new Error(`migration ${name} aborted: backup failed (${(err as Error).message}). No changes were made.`);
      }

      // --- 2. Capture pre-migration state ---
      const oldCounts = this._captureRowCounts(name);

      // --- 3. Apply migration ---
      let newTableName: string | undefined;
      try {
        newTableName = this._runMigration(name);
      } catch (err) {
        this._cleanupNewTable(newTableName);
        throw new Error(
          `migration ${name} failed during rebuild: ${(err as Error).message}\n` +
            `Database is unchanged. Backup: ${backupPath}\n` +
            `To restore: cp ${backupPath} ${dbFile}`,
        );
      }

      // --- 4. Validate ---
      const validation = this._validateMigration(name, oldCounts);
      if (!validation.ok) {
        this._cleanupNewTable(newTableName);
        throw new Error(
          `migration ${name} validation failed: ${validation.error}\n` +
            `Database is unchanged. Backup: ${backupPath}\n` +
            `To restore: cp ${backupPath} ${dbFile}`,
        );
      }

      // --- 5. Record migration ---
      this.db.run(`INSERT INTO _migrations (name, applied_at) VALUES (?, ?);`, [name, ts]);
      applied.push(name);

      // --- 6. Clean up backup ---
      try {
        import("node:fs").then(({ rmSync }) => rmSync(backupPath, { force: true }));
      } catch {
        /* non-fatal — backup can be cleaned up manually */
      }
    }

    return applied;
  }

  private memoryExclusionColumns(): Set<string> {
    return new Set(
      this.db
        .query<{ name: string }, []>("PRAGMA table_info(memory_exclusions);")
        .all()
        .map(row => row.name),
    );
  }

  /** A readonly snapshot may predate either the side table or the attribution columns. */
  private taskMemoryProjection(): { select: string; join: string } {
    if (this.cachedMemoryProjection) return this.cachedMemoryProjection;
    const columns = this.memoryExclusionColumns();
    const hasTable = columns.has("task_id");
    const metadata = ["excluded_by", "reason", "excluded_at"].map(name =>
      columns.has(name) ? `mx.${name}` : `NULL AS ${name}`,
    );
    return (this.cachedMemoryProjection = {
      select: [`${hasTable ? "(mx.task_id IS NOT NULL)" : "0"} AS memory_excluded`, ...metadata].join(", "),
      join: hasTable ? "LEFT JOIN memory_exclusions mx ON mx.task_id = t.id" : "",
    });
  }

  /** Whether the schema has table `name` (older databases lack the tables later releases added). */
  private hasTable(name: string): boolean {
    return (
      this.db
        .query<{ one: number }, [string]>(`SELECT 1 AS one FROM sqlite_master WHERE type = 'table' AND name = ?;`)
        .get(name) !== null
    );
  }

  /**
   * Row counts of tasks, lanes and tags for `cortex doctor`. Plain COUNT(*)
   * reads that never write, so they are safe inside readSnapshot; a table an
   * older schema does not have yet counts 0.
   */
  counts(): { tasks: number; lanes: number; tags: number } {
    const count = (table: "tasks" | "lanes" | "tags"): number =>
      this.hasTable(table)
        ? (this.db.query<{ n: number }, []>(`SELECT COUNT(*) AS n FROM ${table};`).get()?.n ?? 0)
        : 0;
    return { tasks: count("tasks"), lanes: count("lanes"), tags: count("tags") };
  }

  /** Capture row counts for the tables affected by a given migration. */
  private _captureRowCounts(name: string): { tasks?: number; updates?: number } {
    const counts: { tasks?: number; updates?: number } = {};
    if (name === "tasks-status-draft" || name === "tasks-priority-nullable") {
      counts.tasks = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM tasks;").get()?.n ?? 0;
    } else if (name === "updates-summary-1024" || name === "updates-summary-4096") {
      counts.updates = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM updates;").get()?.n ?? 0;
    }
    return counts;
  }

  /** Run a single migration's table rebuild. Returns the name of the new
   *  table so the caller can clean it up on failure. */
  private _runMigration(name: string): string {
    this.db.run("PRAGMA foreign_keys = OFF;");
    try {
      if (name === "tasks-status-draft") {
        this.db.run(`
          CREATE TABLE tasks_new (
            id       INTEGER PRIMARY KEY AUTOINCREMENT,
            lane     TEXT    NOT NULL DEFAULT 'now',
            title    TEXT    NOT NULL,
            body     TEXT,
            status   TEXT    NOT NULL DEFAULT 'open'
                     CHECK(status IN ('draft','open','review','blocked','done')),
            priority INTEGER NOT NULL DEFAULT 1,
            created  INTEGER NOT NULL,
            updated  INTEGER NOT NULL,
            FOREIGN KEY(lane) REFERENCES lanes(name) ON UPDATE CASCADE
          );
        `);
        this.db.run(`INSERT INTO tasks_new SELECT * FROM tasks;`);
        this.db.run(`DROP TABLE tasks;`);
        this.db.run(`ALTER TABLE tasks_new RENAME TO tasks;`);
        this.db.run(
          `INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES ('tasks', (SELECT MAX(id) FROM tasks));`,
        );
        return "tasks_new";
      }

      if (name === "tasks-priority-nullable") {
        // Schema-only: widen `priority` from `INTEGER NOT NULL DEFAULT 1`
        // to nullable `INTEGER`. Existing rows are copied untouched
        // (priority=1 stays priority=1). The user owns any data cleanup
        // separately.
        this.db.run(`
          CREATE TABLE tasks_new (
            id       INTEGER PRIMARY KEY AUTOINCREMENT,
            lane     TEXT    NOT NULL DEFAULT 'now',
            title    TEXT    NOT NULL,
            body     TEXT,
            status   TEXT    NOT NULL DEFAULT 'open'
                     CHECK(status IN ('draft','open','review','blocked','done')),
            priority INTEGER,
            created  INTEGER NOT NULL,
            updated  INTEGER NOT NULL,
            FOREIGN KEY(lane) REFERENCES lanes(name) ON UPDATE CASCADE
          );
        `);
        this.db.run(`INSERT INTO tasks_new SELECT * FROM tasks;`);
        this.db.run(`DROP TABLE tasks;`);
        this.db.run(`ALTER TABLE tasks_new RENAME TO tasks;`);
        this.db.run(
          `INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES ('tasks', (SELECT MAX(id) FROM tasks));`,
        );
        return "tasks_new";
      }

      if (name === "updates-summary-1024") {
        this.db.run(`
          CREATE TABLE updates_new (
            id       INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id  INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            author   TEXT    NOT NULL,
            summary  TEXT    NOT NULL CHECK(length(summary) <= 1024),
            body     TEXT,
            severity TEXT    NOT NULL
                     CHECK(severity IN ('progress','review','blocked')),
            created  INTEGER NOT NULL
          );
        `);
        this.db.run(`INSERT INTO updates_new SELECT * FROM updates;`);
        this.db.run(`DROP TABLE updates;`);
        this.db.run(`ALTER TABLE updates_new RENAME TO updates;`);
        this.db.run(
          `INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES ('updates', (SELECT MAX(id) FROM updates));`,
        );
        return "updates_new";
      }

      if (name === "updates-summary-4096") {
        // Schema-only: widen the summary CHECK 1024 -> 4096 (or 200 -> 4096
        // when chained after updates-summary-1024). Rows copy untouched.
        this.db.run(`
          CREATE TABLE updates_new (
            id       INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id  INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
            author   TEXT    NOT NULL,
            summary  TEXT    NOT NULL CHECK(length(summary) <= 4096),
            body     TEXT,
            severity TEXT    NOT NULL
                     CHECK(severity IN ('progress','review','blocked')),
            created  INTEGER NOT NULL
          );
        `);
        this.db.run(`INSERT INTO updates_new SELECT * FROM updates;`);
        this.db.run(`DROP TABLE updates;`);
        this.db.run(`ALTER TABLE updates_new RENAME TO updates;`);
        this.db.run(
          `INSERT OR REPLACE INTO sqlite_sequence (name, seq) VALUES ('updates', (SELECT MAX(id) FROM updates));`,
        );
        return "updates_new";
      }

      throw new Error(`unknown migration: ${name}`);
    } finally {
      this.db.run("PRAGMA foreign_keys = ON;");
    }
  }

  /** Drop a partially-created new table after a failed migration. */
  private _cleanupNewTable(name: string | undefined): void {
    if (!name) return;
    try {
      this.db.run(`DROP TABLE IF EXISTS ${name};`);
    } catch {
      /* best effort */
    }
  }

  /** Validate a migration: row counts, integrity_check, foreign_key_check. */
  private _validateMigration(
    name: string,
    oldCounts: { tasks?: number; updates?: number },
  ): { ok: boolean; error?: string } {
    // Row count
    if (name === "tasks-status-draft" || name === "tasks-priority-nullable") {
      const newCount = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM tasks;").get()?.n ?? 0;
      if (newCount !== oldCounts.tasks) {
        return { ok: false, error: `tasks row count mismatch (expected ${oldCounts.tasks}, got ${newCount})` };
      }
    } else if (name === "updates-summary-1024" || name === "updates-summary-4096") {
      const newCount = this.db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM updates;").get()?.n ?? 0;
      if (newCount !== oldCounts.updates) {
        return { ok: false, error: `updates row count mismatch (expected ${oldCounts.updates}, got ${newCount})` };
      }
    }

    // Integrity check
    const integrity = this.db.query<{ integrity_check: string }, []>("PRAGMA integrity_check;").get();
    if (integrity?.integrity_check !== "ok") {
      return { ok: false, error: `integrity check failed: ${integrity?.integrity_check}` };
    }

    // Foreign key check
    const fkErrors = this.db
      .query<{ table: string; rowid: number; parent: string; fkid: number }, []>("PRAGMA foreign_key_check;")
      .all();
    if (fkErrors.length > 0) {
      const first = fkErrors[0];
      return {
        ok: false,
        error: `foreign key violation on ${first.table} (row ${first.rowid}) -> ${first.parent}`,
      };
    }

    return { ok: true };
  }

  // ---------- identity, revisions and receipts ----------

  /** This database's UUID: stable for the file's lifetime, new after `cortex reset`. */
  databaseId(): string {
    if (this.cachedDatabaseId === null) {
      const row = this.db
        .query<{ database_id: string }, []>(`SELECT database_id FROM _database_identity WHERE id = 1;`)
        .get();
      if (!row) throw new Error("database identity is missing; open the database writable once to migrate it");
      this.cachedDatabaseId = row.database_id;
    }
    return this.cachedDatabaseId;
  }

  /**
   * A task with its activity and per-scope versions, all from ONE read
   * transaction, so the tokens describe exactly the text returned. Null when
   * the task does not exist. Never writes (safe inside readSnapshot).
   */
  taskState(id: number): TaskState | null {
    return this.db.transaction(() => {
      const task = this.getTask(id);
      if (!task) return null;
      return { task, updates: this.listUpdates(id), versions: this.readVersions("task", id) };
    })();
  }

  /**
   * A lane with its member count and catalog tokens from ONE read
   * transaction, so a guard built from it covers exactly the definition and
   * count it returns (a confirmed delete cannot go stale). Null when the lane
   * does not exist. Never writes.
   */
  laneState(name: string): { lane: Lane & { task_count: number }; versions: Versions } | null {
    return this.db.transaction(() => {
      const lane = this.db.query<Lane, [string]>(`SELECT * FROM lanes WHERE name = ?;`).get(name);
      if (!lane) return null;
      const count =
        this.db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM tasks WHERE lane = ?;`).get(name)?.n ?? 0;
      return { lane: { ...lane, task_count: count }, versions: this.readVersions("lane", name) };
    })();
  }

  /** A tag with its member count and catalog tokens from ONE read transaction (see laneState). */
  tagState(name: string): { tag: Tag & { task_count: number }; versions: Versions } | null {
    return this.db.transaction(() => {
      const tag = this.db
        .query<Tag & { task_count: number }, [string]>(
          `SELECT g.name, g.color, g.created, COUNT(tt.task_id) AS task_count
             FROM tags g
             LEFT JOIN task_tags tt ON tt.tag_name = g.name
            WHERE g.name = ?
            GROUP BY g.name;`,
        )
        .get(name);
      if (!tag) return null;
      return { tag, versions: this.readVersions("tag", name) };
    })();
  }

  /** Current tokens for every scope of a live task, lane or tag; null once it does not exist. */
  versions(kind: ResourceKind, key: number | string): Versions | null {
    return this.db.transaction(() => (this.resourceExists(kind, key) ? this.readVersions(kind, key) : null))();
  }

  /** Delete receipts created before `before` (default: RECEIPT_RETENTION_MS ago): one indexed DELETE. */
  pruneReceipts(before: number = now() - RECEIPT_RETENTION_MS): number {
    return this.db.run(`DELETE FROM _mutation_receipts WHERE created < ?;`, [before]).changes;
  }

  /**
   * Run `write` at most once per mutation id. Looks the receipt up FIRST
   * (before any guard or existence check inside `write`): the same id and
   * digest replay the original JSON result with `replayed: true` and write
   * nothing; the same id with another digest throws MutationReuseError.
   * Otherwise `write` runs and its receipt (digest + JSON of the result) is
   * inserted in the SAME transaction, so effects and receipt commit or roll
   * back together; a failed attempt leaves no receipt. Receipts survive
   * restarts for RECEIPT_RETENTION_MS (pruneReceipts). `write` must be synchronous and
   * return JSON-serializable data (a replay returns the JSON round-trip;
   * `undefined` becomes `null`). Guards passed to Store writes inside `write`
   * may carry this same `mutationId`.
   */
  runIdempotent<T>(id: string, digest: string, write: () => T): { value: T; replayed: boolean } {
    validateMutationId(id);
    if (typeof digest !== "string" || digest.length === 0 || digest.length > MAX_TOKEN_LENGTH) {
      throw new TypeError("runIdempotent: digest must be a non-empty string (see mutationDigest)");
    }
    return this.db.transaction(() => {
      const prior = this.db
        .query<{ digest: string; result: string }, [string]>(
          `SELECT digest, result FROM _mutation_receipts WHERE mutation_id = ?;`,
        )
        .get(id);
      if (prior) {
        if (prior.digest !== digest) throw new MutationReuseError(id);
        return { value: JSON.parse(prior.result) as T, replayed: true };
      }
      const outer = this.activeMutationId;
      this.activeMutationId = id;
      let value: T;
      try {
        value = write();
      } finally {
        this.activeMutationId = outer;
      }
      this.db.run(`INSERT INTO _mutation_receipts (mutation_id, digest, result, created) VALUES (?, ?, ?, ?);`, [
        id,
        digest,
        JSON.stringify(value === undefined ? null : value) ?? "null",
        now(),
      ]);
      return { value, replayed: false };
    })();
  }

  /**
   * Give scopes of the listed resources fresh tokens (default: every scope of
   * the kind). For writers that bypass the Store's methods — the backup
   * merge stamps imported task ids and the catalogs they touched — and must
   * be called inside the same transaction as those writes.
   */
  stampRevisions(
    kind: ResourceKind,
    keys: Iterable<number | string>,
    scopes: readonly ResourceScope[] = scopesOf(kind),
  ): void {
    for (const scope of scopes) {
      if (!scopesOf(kind).includes(scope)) throw new TypeError(`'${scope}' is not a revision scope of a ${kind}`);
    }
    this.db.transaction(() => {
      for (const key of keys) this.bump(kind, key, scopes);
    })();
  }

  /**
   * Forget the body-sync record (agent memory) of tasks written by a raw
   * writer, which must call it inside the same transaction: the backup merge
   * can reissue a deleted id, whose stale record (left by an older binary's
   * delete) must not make the restored task look synced. Those tasks fall
   * back to their archived `created`.
   */
  forgetBodySync(taskIds: Iterable<number>): void {
    this.db.transaction(() => {
      for (const id of taskIds) this.db.run(`DELETE FROM _body_edits WHERE task_id = ?;`, [id]);
    })();
  }

  /** Record a body sync at `ts`, watermarked with the task's highest update id (call inside the write's transaction). */
  private recordBodySync(id: number, ts: number): void {
    this.db.run(
      `INSERT OR REPLACE INTO _body_edits (task_id, edited, update_id)
       VALUES (?, ?, COALESCE((SELECT MAX(id) FROM updates WHERE task_id = ?), 0));`,
      [id, ts, id],
    );
  }

  private resourceExists(kind: ResourceKind, key: number | string): boolean {
    const sql =
      kind === "task"
        ? `SELECT 1 AS one FROM tasks WHERE id = ?;`
        : kind === "lane"
          ? `SELECT 1 AS one FROM lanes WHERE name = ?;`
          : `SELECT 1 AS one FROM tags WHERE name = ?;`;
    return this.db.query<{ one: number }, [number | string]>(sql).get(key) !== null;
  }

  private readVersions(kind: ResourceKind, key: number | string): Versions {
    const resource = resourceKey(kind, key);
    const rows = this.db
      .query<{ scope: ResourceScope; token: string }, [string]>(
        `SELECT scope, token FROM _resource_revisions WHERE resource = ?;`,
      )
      .all(resource);
    const stored = new Map(rows.map(row => [row.scope, row.token]));
    const versions: Versions = {};
    for (const scope of scopesOf(kind)) {
      versions[scope] = stored.get(scope) ?? this.implicitToken(resource, scope);
    }
    return versions;
  }

  /**
   * Token for a scope never stamped (rows written before revisions existed or
   * by raw SQL): derived from (database UUID, resource, scope), so reads stay
   * write-free and tokens never coincide across databases. The first real
   * write replaces it with a random token.
   */
  private implicitToken(resource: string, scope: ResourceScope): string {
    return createHash("sha256").update(`${this.databaseId()}\n${resource}\n${scope}`).digest("hex").slice(0, 32);
  }

  /** Fresh random tokens for `scopes`; rows are upserted, never deleted (tombstones). */
  private bump(kind: ResourceKind, key: number | string, scopes: readonly ResourceScope[]): void {
    const resource = resourceKey(kind, key);
    const upsert = this.db.query<unknown, [string, string, string]>(
      `INSERT INTO _resource_revisions (resource, scope, token) VALUES (?, ?, ?)
       ON CONFLICT(resource, scope) DO UPDATE SET token = excluded.token;`,
    );
    for (const scope of scopes) upsert.run(resource, scope, newToken());
  }

  /**
   * Validate a guard for a write that changes `changed` scopes (pure; before
   * any read). `expected`, when present, opts into compare-and-set and must
   * name every changed scope; extra scopes of the same resource are extra
   * preconditions. A `mutationId` must belong to the enclosing runIdempotent.
   * Returns the versions to compare, or undefined for an unguarded write.
   */
  private parseGuard(
    guard: WriteGuard | undefined,
    target: string,
    allowed: readonly ResourceScope[],
    changed: readonly ResourceScope[],
  ): Versions | undefined {
    if (guard === undefined) return undefined;
    if (!isPlainObject(guard)) throw new WriteGuardError("guard must be an object");
    for (const field of Object.keys(guard)) {
      if (field !== "expected" && field !== "mutationId") throw new WriteGuardError(`unknown guard field '${field}'`);
    }
    if (guard.mutationId !== undefined) {
      validateMutationId(guard.mutationId);
      if (guard.mutationId !== this.activeMutationId) {
        throw new WriteGuardError(`mutationId '${guard.mutationId}' must be applied through Store.runIdempotent`);
      }
    }
    if (guard.expected === undefined) return undefined;
    if (!isPlainObject(guard.expected)) throw new WriteGuardError("guard.expected must map scopes to tokens");
    const expected: Versions = {};
    for (const [scope, value] of Object.entries(guard.expected)) {
      if (value === undefined) continue;
      if (!(allowed as readonly string[]).includes(scope)) {
        throw new WriteGuardError(`'${scope}' is not a revision scope of ${target}`);
      }
      if (typeof value !== "string" || value.length === 0 || value.length > MAX_TOKEN_LENGTH) {
        throw new WriteGuardError(`guard.expected.${scope} must be a non-empty token string`);
      }
      expected[scope as ResourceScope] = value;
    }
    const missing = changed.filter(scope => expected[scope] === undefined);
    if (missing.length > 0) {
      throw new WriteGuardError(`guard must cover every changed scope; missing: ${missing.join(", ")}`);
    }
    return expected;
  }

  /** Compare a parsed guard with the current tokens; call inside the write's transaction, before writing. */
  private assertVersions(kind: ResourceKind, key: number | string, expected: Versions | undefined): void {
    if (expected === undefined) return;
    const current = this.readVersions(kind, key);
    const mismatches: VersionMismatch[] = [];
    for (const scope of scopesOf(kind)) {
      const want = expected[scope];
      const have = current[scope];
      if (want !== undefined && have !== undefined && want !== have) {
        mismatches.push({ scope, expected: want, current: have });
      }
    }
    if (mismatches.length > 0) throw new ConflictError(kind, key, mismatches, current);
  }

  // ---------- task methods ----------

  /**
   * Idempotently create a lane with default settings if it doesn't exist.
   * Used by addTask/moveTask so callers don't have to pre-create lanes.
   * Returns whether the lane was created.
   */
  private ensureLane(name: string): boolean {
    return this.db.run(`INSERT OR IGNORE INTO lanes (name, color, sort) VALUES (?, NULL, 0);`, [name]).changes > 0;
  }

  /** Insert missing tag rows (existing rows keep their colors); returns the names created. */
  private ensureTags(names: readonly string[], ts: number): Set<string> {
    const created = new Set<string>();
    for (const name of names) {
      const inserted = this.db.run(`INSERT OR IGNORE INTO tags (name, color, created) VALUES (?, NULL, ?);`, [
        name,
        ts,
      ]);
      if (inserted.changes > 0) created.add(name);
    }
    return created;
  }

  /** Task ids currently in a lane or carrying a tag (the dependents a rename/delete cascades into). */
  private memberTaskIds(kind: "lane" | "tag", name: string): number[] {
    const sql =
      kind === "lane"
        ? `SELECT id FROM tasks WHERE lane = ? ORDER BY id;`
        : `SELECT task_id AS id FROM task_tags WHERE tag_name = ? ORDER BY task_id;`;
    return this.db
      .query<{ id: number }, [string]>(sql)
      .all(name)
      .map(row => row.id);
  }

  /**
   * Internal row shape for the LEFT JOIN that materialises a task plus its
   * comma-separated tag list; `splitTags` sorts it so JSON output is
   * deterministic, and the CLI/UI never re-sort.
   */
  private rowToTask(row: TaskRow): Task {
    const { tag_csv, memory_excluded, excluded_by, reason, excluded_at, ...rest } = row;
    return {
      ...rest,
      tags: splitTags(tag_csv),
      memory_excluded: memory_excluded === 1,
      ...(memory_excluded === 1 ? { memory_exclusion: { excluded_by, reason, excluded_at } } : {}),
    };
  }

  /**
   * Create a task. Tags, the optional `created` attribution row and the
   * opt-in `untitled-<id>` title all commit in the insert's transaction,
   * after validation, so a create never half-applies. A guard may carry a
   * mutationId (see runIdempotent); a create has no prior versions, so
   * `expected` must be empty.
   */
  addTask(input: AddTaskInput, guard?: WriteGuard): Task {
    return this.createTask(input, guard).task;
  }

  /**
   * addTask returning every row it committed (task, `created` update,
   * notification) so the daemon can publish them after the transaction.
   */
  createTask(input: AddTaskInput, guard?: WriteGuard): CreatedTask {
    const lane = input.lane ?? "now";
    const status: TaskStatus = input.status ?? "open";
    const priority = input.priority ?? null;
    const body = input.body ?? null;
    if (input.untitled === true && input.title !== undefined) {
      throw new Error("an untitled create takes its title from the new id; omit title");
    }
    const title = input.untitled === true ? "untitled" : input.title;
    const tags = Array.from(new Set((input.tags ?? []).map(name => validateTagName(name))));
    const author = input.author === undefined ? undefined : validateAuthorTag(input.author);
    const notification = input.notification;
    const exclusionReason = validateInitialExclusionReason(input.memoryExclusionReason, input.memoryExcluded === true);
    this.parseGuard(guard, "a new task", [], []);
    const ts = now();
    return this.db.transaction((): CreatedTask => {
      const laneCreated = this.ensureLane(lane);
      const row = this.db
        .query<{ id: number }, [string, string, string | null, TaskStatus, number | null, number, number]>(
          `INSERT INTO tasks (lane, title, body, status, priority, created, updated)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           RETURNING id;`,
        )
        .get(lane, title, body, status, priority, ts, ts);
      if (!row) throw new Error("failed to insert task");
      if (input.untitled === true) {
        this.db.run(`UPDATE tasks SET title = ? WHERE id = ?;`, [`untitled-${row.id}`, row.id]);
      }
      const createdTags = this.ensureTags(tags, ts);
      for (const name of tags) {
        this.db.run(`INSERT INTO task_tags (task_id, tag_name) VALUES (?, ?);`, [row.id, name]);
      }
      let created: Update | null = null;
      if (author !== undefined) {
        created = this.db
          .query<Update, [number, string, number]>(
            `INSERT INTO updates (task_id, author, summary, body, severity, created)
             VALUES (?, ?, 'created', NULL, 'progress', ?)
             RETURNING *;`,
          )
          .get(row.id, author, ts);
        if (!created) throw new Error("failed to insert created update");
      }
      if (input.memoryExcluded) {
        this.db.run("INSERT INTO memory_exclusions (task_id, excluded_by, reason, excluded_at) VALUES (?, ?, ?, ?);", [
          row.id,
          author ?? notification?.author ?? null,
          exclusionReason ?? null,
          ts,
        ]);
      }
      // The body as created is the stream's first sync (agent memory).
      this.recordBodySync(row.id, ts);
      // Every scope starts fresh (an id reissued after a legacy rebuild never
      // inherits old tokens); the lane and tags gained a member.
      this.bump("task", row.id, TASK_SCOPES);
      this.bump("lane", lane, laneCreated ? CATALOG_SCOPES : ["entity"]);
      for (const name of tags) this.bump("tag", name, createdTags.has(name) ? CATALOG_SCOPES : ["entity"]);
      const full = this.getTask(row.id);
      if (!full) throw new Error("failed to materialise inserted task");
      const notice =
        notification === undefined
          ? null
          : this.insertNotification(
              {
                task_id: full.id,
                author: notification.author,
                status: full.status,
                title: `[${full.id}] ${full.title}`,
                message: "created",
              },
              ts,
            );
      return { task: full, created, notification: notice };
    })();
  }

  /**
   * Run `fn` in one transaction (a savepoint when nested), so a caller can
   * pair a write with reads of its result, e.g. the versions of the row it
   * returned. `fn` must be synchronous and use Store methods only.
   */
  atomically<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  /** Tasks, lanes, tags and notifications from ONE read transaction (GET /api/workspace). Never writes. */
  workspace(): { tasks: Task[]; lanes: Lane[]; tags: (Tag & { task_count: number })[]; notifications: Notification[] } {
    return this.db.transaction(() => ({
      tasks: this.listTasks(),
      lanes: this.listLanes(),
      tags: this.listTags(),
      notifications: this.listNotifications(),
    }))();
  }

  listTasks(filter: ListTasksFilter = {}): Task[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (filter.lane) {
      clauses.push("t.lane = ?");
      params.push(filter.lane);
    }
    if (filter.status) {
      clauses.push("t.status = ?");
      params.push(filter.status);
    }
    if (filter.tags && filter.tags.length > 0) {
      // AND filter: a task must carry every listed tag. Counting DISTINCT
      // matches against the IN list yields the intersection without an N-way
      // self-join. `validateTagName` is NOT called here — callers (CLI flag
      // parsers, HTTP route handlers) gate input; this method trusts its
      // inputs the same way `lane` and `status` are trusted.
      const placeholders = filter.tags.map(() => "?").join(",");
      clauses.push(
        `t.id IN (SELECT task_id FROM task_tags WHERE tag_name IN (${placeholders}) GROUP BY task_id HAVING COUNT(DISTINCT tag_name) = ?)`,
      );
      params.push(...filter.tags, filter.tags.length);
    }
    if (filter.search) {
      const q = `%${filter.search.toLowerCase()}%`;
      clauses.push(`(LOWER(t.title) LIKE ? OR LOWER(COALESCE(t.body, '')) LIKE ?)`);
      params.push(q, q);
    }
    if (filter.title) {
      const q = `%${filter.title.toLowerCase()}%`;
      clauses.push(`LOWER(t.title) LIKE ?`);
      params.push(q);
    }
    if (filter.tagQuery) {
      const q = `%${filter.tagQuery.toLowerCase()}%`;
      clauses.push(`t.id IN (SELECT task_id FROM task_tags WHERE LOWER(tag_name) LIKE ?)`);
      params.push(q);
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    // priority ASC so 0 (highest) sorts first; tie-break by oldest-created.
    // `(t.priority IS NULL)` is a 0/1 expression — sorting it ASC pushes
    // null-priority rows AFTER all prioritized rows while preserving the
    // created-time tie-break inside each group. COALESCE turns the empty
    // join (no tags) into '' so `splitTags` produces [] uniformly.
    const memory = this.taskMemoryProjection();
    const sql = `
      SELECT t.*,
             COALESCE(GROUP_CONCAT(tt.tag_name, ','), '') AS tag_csv,
             ${memory.select}
        FROM tasks t
        LEFT JOIN task_tags tt ON tt.task_id = t.id
        ${memory.join}
        ${where}
       GROUP BY t.id
       ORDER BY (t.priority IS NULL), t.priority ASC, t.created ASC;
    `;
    const rows = this.db.query<TaskRow, (string | number)[]>(sql).all(...params);
    return rows.map(r => this.rowToTask(r));
  }

  getTask(id: number): Task | null {
    const memory = this.taskMemoryProjection();
    const row = this.db
      .query<TaskRow, [number]>(
        `SELECT t.*,
                COALESCE(GROUP_CONCAT(tt.tag_name, ','), '') AS tag_csv,
                ${memory.select}
           FROM tasks t
           LEFT JOIN task_tags tt ON tt.task_id = t.id
           ${memory.join}
          WHERE t.id = ?
          GROUP BY t.id;`,
      )
      .get(id);
    return row ? this.rowToTask(row) : null;
  }

  /**
   * Compute the three Related buckets for `id`. Inbound references are
   * resolved at the SQL boundary via a bracketed `LIKE` substring search
   * (`'%@[<id>]%'`); bracket delimiters make the match unambiguous — id 1
   * cannot match `@[12]` because `]` immediately follows the captured id.
   * Outbound references re-use the same `REF_RE` grammar over the active
   * task's body + update summaries so the UI and server see one ruleset.
   *
   * Buckets are pairwise-disjoint: `mentions` wins over `mentioned`, both
   * win over `shared`. The active task itself is never returned. Each
   * bucket is materialised through `getTask()` so callers see the
   * standard `Task` shape with tags resolved.
   */
  relatedTasks(id: number): RelatedTasks {
    // --- referencedBy: other tasks whose body OR any update summary mentions `@id`.
    //
    // SQLite LIKE has no regex/word-boundary support, so we use a cheap
    // substring scan (`%@123%`) and then post-filter each candidate's
    // corpus with the canonical REF_RE on the server side. The post-filter
    // is necessary to reject false positives like `@1234` matching
    // `%@123%`. The LIKE pass keeps us off a full table scan when many
    // rows clearly don't reference us.
    const likePat = `%@${id}%`;
    const candidateRows = this.db
      .query<{ id: number; body: string | null }, [number, string, string]>(
        `SELECT DISTINCT t.id, t.body
           FROM tasks t
           LEFT JOIN updates u ON u.task_id = t.id
          WHERE t.id != ?
            AND (t.body LIKE ? OR u.summary LIKE ?);`,
      )
      .all(id, likePat, likePat);
    const referencedByIds = new Set<number>();
    // Resolve referencedBy with a strict regex pass over each candidate's
    // body + update summaries. Distinct REF_RE instance per loop iteration
    // (matchAll consumes lastIndex internally; recreating defensively).
    for (const row of candidateRows) {
      if (referencedByIds.has(row.id)) continue;
      const corpus: string[] = [];
      if (row.body) corpus.push(row.body);
      for (const u of this.listUpdates(row.id)) corpus.push(u.summary);
      const text = corpus.join("\n");
      const scan = new RegExp(REF_RE.source, REF_RE.flags);
      for (const m of text.matchAll(scan)) {
        if (m[1] && Number(m[1]) === id) {
          referencedByIds.add(row.id);
          break;
        }
      }
    }
    const referencedBy = [...referencedByIds]
      .map(rid => this.getTask(rid))
      .filter((t): t is Task => t !== null)
      // null priority sorts last — mirrors the `(priority IS NULL)`
      // ORDER BY in listTasks() so Related output matches list output.
      .sort(
        (a, b) => (a.priority ?? Number.POSITIVE_INFINITY) - (b.priority ?? Number.POSITIVE_INFINITY) || a.id - b.id,
      );
    const referencedByIdSet = new Set(referencedBy.map(t => t.id));

    // --- references: this task's body + update summaries -> outbound @id
    const me = this.getTask(id);
    const corpus: string[] = [];
    if (me?.body) corpus.push(me.body);
    for (const u of this.listUpdates(id)) corpus.push(u.summary);
    const joined = corpus.join("\n");
    const outboundIds = new Set<number>();
    const refScan = new RegExp(REF_RE.source, REF_RE.flags);
    for (const m of joined.matchAll(refScan)) {
      if (m[1]) {
        const targetId = Number(m[1]);
        if (Number.isFinite(targetId) && targetId !== id) outboundIds.add(targetId);
      }
    }
    const references = [...outboundIds]
      .map(tid => this.getTask(tid))
      .filter((t): t is Task => t !== null && !referencedByIdSet.has(t.id))
      .sort(
        (a, b) => (a.priority ?? Number.POSITIVE_INFINITY) - (b.priority ?? Number.POSITIVE_INFINITY) || a.id - b.id,
      );
    const referencesIdSet = new Set(references.map(t => t.id));

    // --- shared: tasks sharing ≥1 NON-blocklisted tag with the active task.
    //
    // Build the candidate tagset in JS (filtering blocklist) instead of
    // embedding the blocklist in SQL — the set is short-lived, comes from
    // the live constant, and avoids parameter-binding gymnastics with
    // dynamic IN lists. Falls back to an empty result when every tag of
    // the active task is blocklisted (e.g. a ["plan"]-only task).
    const myTagsRow = me?.tags ?? [];
    const myTopicalTags = myTagsRow.filter(t => !SHARED_TAG_BLOCKLIST.has(t));
    let shared: Task[] = [];
    if (myTopicalTags.length > 0) {
      // Dynamic placeholder list; safe because tag names are validated at
      // ingest (TAG_NAME_RE) and bound via params.
      const placeholders = myTopicalTags.map(() => "?").join(", ");
      const sharedRows = this.db
        .query<{ id: number }, (string | number)[]>(
          `SELECT DISTINCT t.id
             FROM tasks t
             JOIN task_tags tt ON tt.task_id = t.id
            WHERE t.id != ?
              AND tt.tag_name IN (${placeholders})
            ORDER BY t.priority ASC, t.id ASC;`,
        )
        .all(id, ...myTopicalTags);
      shared = sharedRows
        .map(r => this.getTask(r.id))
        .filter((t): t is Task => t !== null && !referencedByIdSet.has(t.id) && !referencesIdSet.has(t.id))
        .sort(
          (a, b) => (a.priority ?? Number.POSITIVE_INFINITY) - (b.priority ?? Number.POSITIVE_INFINITY) || a.id - b.id,
        );
    }

    return { referencedBy, references, shared };
  }

  /**
   * Edit title/body/priority. With a guard, `expected` must cover each
   * requested field (a body-search counts as `body`) and is compared in the
   * write's transaction (412 ConflictError, nothing written). Unguarded
   * calls stay last-writer-wins. Only values that actually change advance
   * their field token; any accepted write advances `entity`.
   */
  editTask(id: number, fields: EditTaskFields, guard?: WriteGuard): EditedTask {
    const note = validateEditNote(fields.note);
    fields.unlessStatus?.forEach(assertTaskStatus);
    // Mutual-exclusion with `body` is enforced at the API layer (server.ts);
    // the store throws a generic Error too (defensive belt + braces).
    const anchored = fields.bodySearch !== undefined || fields.bodyReplace !== undefined;
    if (anchored) {
      if (fields.body !== undefined) {
        throw new Error("editTask: bodySearch/bodyReplace cannot be combined with body");
      }
      if (fields.bodySearch === undefined || fields.bodyReplace === undefined) {
        throw new Error("editTask: bodySearch and bodyReplace must be provided together");
      }
      if (fields.bodySearch.length === 0) {
        throw new Error("editTask: bodySearch cannot be empty");
      }
    }
    const changed: ResourceScope[] = [];
    if (fields.title !== undefined) changed.push("title");
    if (fields.body !== undefined || anchored) changed.push("body");
    if (fields.priority !== undefined) changed.push("priority");
    if (note && changed.length === 0) throw new Error("an edit note requires an editable field");
    const expected = this.parseGuard(guard, "a task", TASK_SCOPES, changed);
    return this.db.transaction(() => {
      const existing = this.getTask(id);
      if (!existing) throw new Error(`task ${id} not found`);
      this.assertVersions("task", id, expected);
      if (fields.unlessStatus?.includes(existing.status)) throw new EditStatusError(id, existing.status);
      // Resolve bodySearch/bodyReplace into a concrete body string inside the
      // same transaction so the read-then-splice-then-write is atomic against
      // any concurrent writer.
      let resolvedBody: string | null | undefined = fields.body;
      if (fields.bodySearch !== undefined && fields.bodyReplace !== undefined) {
        const current = existing.body ?? "";
        const matches = countOccurrences(current, fields.bodySearch);
        if (matches === 0) {
          throw new BodySearchError("not_found", "body-search anchor not found in body");
        }
        if (matches > 1) {
          throw new BodySearchError(
            "ambiguous",
            `body-search anchor matched ${matches} times; refine for uniqueness`,
            matches,
          );
        }
        const idx = current.indexOf(fields.bodySearch);
        resolvedBody = current.slice(0, idx) + fields.bodyReplace + current.slice(idx + fields.bodySearch.length);
      }
      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      if (fields.title !== undefined) {
        sets.push("title = ?");
        params.push(fields.title);
      }
      if (resolvedBody !== undefined) {
        sets.push("body = ?");
        params.push(resolvedBody);
      }
      if (fields.priority !== undefined) {
        sets.push("priority = ?");
        params.push(fields.priority);
      }
      if (sets.length === 0) return existing;
      const ts = now();
      sets.push("updated = ?");
      params.push(ts);
      params.push(id);
      const sql = `UPDATE tasks SET ${sets.join(", ")} WHERE id = ? RETURNING id;`;
      const row = this.db.query<{ id: number }, (string | number | null)[]>(sql).get(...params);
      if (!row) throw new Error(`task ${id} not found`);
      const bumped: ResourceScope[] = ["entity"];
      if (fields.title !== undefined && fields.title !== existing.title) bumped.push("title");
      if (resolvedBody !== undefined && resolvedBody !== existing.body) {
        bumped.push("body");
        this.recordBodySync(id, ts);
      }
      if (fields.priority !== undefined && fields.priority !== existing.priority) bumped.push("priority");
      this.bump("task", id, bumped);
      const update = note ? this.addUpdate({ task_id: id, ...note }) : undefined;
      const full = this.getTask(row.id);
      if (!full) throw new Error(`task ${id} not found`);
      return update ? { ...full, update } : full;
    })();
  }

  /** Move a task to a lane (auto-created if missing). A guard must cover `lane`. */
  moveTask(id: number, lane: string, guard?: WriteGuard): Task {
    const expected = this.parseGuard(guard, "a task", TASK_SCOPES, ["lane"]);
    return this.db.transaction(() => {
      const existing = this.getTask(id);
      if (!existing) throw new Error(`task ${id} not found`);
      this.assertVersions("task", id, expected);
      const laneCreated = this.ensureLane(lane);
      const row = this.db
        .query<{ id: number }, [string, number, number]>(
          `UPDATE tasks SET lane = ?, updated = ? WHERE id = ? RETURNING id;`,
        )
        .get(lane, now(), id);
      if (!row) throw new Error(`task ${id} not found`);
      if (existing.lane !== lane) {
        this.bump("task", id, ["entity", "lane"]);
        this.bump("lane", existing.lane, ["entity"]);
        this.bump("lane", lane, laneCreated ? CATALOG_SCOPES : ["entity"]);
      } else {
        this.bump("task", id, ["entity"]);
      }
      const full = this.getTask(row.id);
      if (!full) throw new Error(`task ${id} not found`);
      return full;
    })();
  }

  /**
   * Mutate a task's status AND append an audit-trail row to `updates` in the
   * SAME transaction. Conflicting status changes from parallel coding agents
   * become inbox history (chronological), not silent overwrites.
   *
   * `opts.author` is the attribution stamp for the audit row. The CLI passes
   * the validated `--as` value; an unattributed HTTP change (the desktop app) passes
   * the server-side cascade (`resolveAuthor()`). See transitionStatus for `notify`/guards.
   */
  setStatus(id: number, status: TaskStatus, opts: StatusOptions = {}, guard?: WriteGuard): Task {
    return this.transitionStatus(id, status, opts, guard).task;
  }

  /**
   * setStatus returning everything it committed (task, previous status, audit
   * row, notification) so callers can publish after the transaction. Every
   * accepted write — same status included — is audited and advances the
   * `status` token; a transition notification is persisted only with
   * `opts.notify` and an actual change. A guard must cover `status`.
   */
  transitionStatus(id: number, status: TaskStatus, opts: StatusOptions = {}, guard?: WriteGuard): StatusChange {
    assertTaskStatus(status);
    const expected = this.parseGuard(guard, "a task", TASK_SCOPES, ["status"]);
    return this.db.transaction(() => {
      if (!this.getTask(id)) throw new Error(`task ${id} not found`);
      this.assertVersions("task", id, expected);
      return this.writeStatus(id, status, opts);
    })();
  }

  /** The status write shared by transitionStatus and status-bearing posts; runs inside the caller's transaction. */
  private writeStatus(id: number, status: TaskStatus, opts: StatusOptions): StatusChange {
    const existing = this.getTask(id);
    if (!existing) throw new Error(`task ${id} not found`);
    const ts = now();
    this.db.run(`UPDATE tasks SET status = ?, updated = ? WHERE id = ?;`, [status, ts, id]);
    // Audit-trail: an append-only marker row in `updates` so the inbox
    // surfaces every status flip, attributed to its caller. This audit-row
    // write is load-bearing: keep it verbatim.
    const audit = this.db
      .query<Update, [number, string, string, number]>(
        `INSERT INTO updates (task_id, author, summary, body, severity, created)
         VALUES (?, ?, ?, NULL, 'progress', ?)
         RETURNING *;`,
      )
      .get(id, opts.author ?? "system", `status \u2192 ${status}`, ts);
    if (!audit) throw new Error("failed to insert status audit row");
    this.bump("task", id, ["entity", "status"]);
    const notification =
      opts.notify === true && existing.status !== status
        ? this.insertNotification(
            {
              task_id: id,
              author: opts.author ?? null,
              status,
              title: `[${id}] ${existing.title}`,
              message: `${existing.status} \u2192 ${status}`,
            },
            ts,
          )
        : null;
    const task = this.getTask(id);
    if (!task) throw new Error(`task ${id} not found`);
    return { task, previous: existing.status, audit, notification };
  }

  databasePath(): string {
    return this.databaseFile;
  }

  /**
   * Raw access for callers that need their own SQL inside one transaction
   * (the backup merge). Such writes bypass revision stamping: call
   * stampRevisions for what they touched before returning.
   */
  runInTransaction<T>(fn: (db: Database) => T): T {
    return this.db.transaction(() => fn(this.db))();
  }

  /**
   * Delete a task (updates, tags and notifications cascade). Every scope gets
   * a fresh tombstone token, so a guard read before the delete never matches a
   * reissued id. A guard must cover `entity`, which every accepted task write
   * and every committed update (posts, status audits, `created` rows)
   * advances, so a confirmed delete never cascades a row committed after the
   * confirmation's read. Reports how many notification rows the cascade
   * removed.
   */
  removeTask(id: number, guard?: WriteGuard): { notifications: number } {
    const expected = this.parseGuard(guard, "a task", TASK_SCOPES, ["entity"]);
    return this.db.transaction(() => {
      const existing = this.getTask(id);
      if (!existing) throw new Error(`task ${id} not found`);
      this.assertVersions("task", id, expected);
      const cascaded =
        this.db.query<{ n: number }, [number]>(`SELECT COUNT(*) AS n FROM notifications WHERE task_id = ?;`).get(id)
          ?.n ?? 0;
      this.db.run(`DELETE FROM tasks WHERE id = ?;`, [id]);
      this.db.run(`DELETE FROM _body_edits WHERE task_id = ?;`, [id]);
      this.bump("task", id, TASK_SCOPES);
      this.bump("lane", existing.lane, ["entity"]);
      for (const tag of existing.tags) this.bump("tag", tag, ["entity"]);
      return { notifications: cascaded };
    })();
  }

  // ---------- tag methods ----------

  /**
   * Create a tag explicitly (CLI `cortex tag add`). Note that tags are
   * auto-created on first reference via `setTaskTags()`, so this is for
   * pre-creating a tag with a custom color. A new tag has no prior versions,
   * so a guard may only carry a mutationId (see runIdempotent).
   */
  addTag(input: { name: string; color?: string | null }, guard?: WriteGuard): Tag {
    const name = validateTagName(input.name);
    const color = input.color ?? null;
    this.parseGuard(guard, "a new tag", [], []);
    const ts = now();
    return this.db.transaction(() => {
      const row = this.db
        .query<Tag, [string, string | null, number]>(
          `INSERT INTO tags (name, color, created)
           VALUES (?, ?, ?)
           RETURNING *;`,
        )
        .get(name, color, ts);
      if (!row) throw new Error("failed to insert tag");
      // Fresh tokens even when the name existed before (tombstone), so a
      // recreated tag never matches a guard read from its predecessor.
      this.bump("tag", row.name, CATALOG_SCOPES);
      return row;
    })();
  }

  /**
   * List every tag with the count of tasks currently carrying it. Powers
   * `cortex tag ls` and the desktop app's tag picker. Sorted alphabetically.
   */
  listTags(): (Tag & { task_count: number })[] {
    return this.db
      .query<Tag & { task_count: number }, []>(
        `SELECT g.name, g.color, g.created,
                COALESCE(COUNT(tt.task_id), 0) AS task_count
           FROM tags g
           LEFT JOIN task_tags tt ON tt.tag_name = g.name
          GROUP BY g.name
          ORDER BY g.name ASC;`,
      )
      .all();
  }

  /**
   * Recolor and/or rename a tag. A guard must cover `definition`, plus
   * `entity` for a rename: the old name is retired (tombstoned), the new one
   * starts fresh and every tagged task's entity token advances.
   */
  editTag(name: string, fields: { color?: string | null; rename?: string }, guard?: WriteGuard): Tag {
    // Validate the new name BEFORE writing; ON UPDATE CASCADE on
    // task_tags propagates the change to join rows automatically.
    const rename = fields.rename === undefined ? undefined : validateTagName(fields.rename);
    const changed: ResourceScope[] = [];
    if (fields.color !== undefined || rename !== undefined) changed.push("definition");
    if (rename !== undefined) changed.push("entity");
    const expected = this.parseGuard(guard, "a tag", CATALOG_SCOPES, changed);
    return this.db.transaction(() => {
      const existing = this.db.query<Tag, [string]>(`SELECT * FROM tags WHERE name = ?;`).get(name);
      if (!existing) throw new Error(`tag ${name} not found`);
      this.assertVersions("tag", name, expected);
      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      if (fields.color !== undefined) {
        sets.push("color = ?");
        params.push(fields.color);
      }
      if (rename !== undefined) {
        sets.push("name = ?");
        params.push(rename);
      }
      if (sets.length === 0) return existing;
      const members = rename !== undefined && rename !== name ? this.memberTaskIds("tag", name) : [];
      params.push(name);
      const sql = `UPDATE tags SET ${sets.join(", ")} WHERE name = ? RETURNING *;`;
      const row = this.db.query<Tag, (string | number | null)[]>(sql).get(...params);
      if (!row) throw new Error(`tag ${name} not found`);
      if (row.name !== name) {
        this.bump("tag", name, CATALOG_SCOPES);
        this.bump("tag", row.name, CATALOG_SCOPES);
        for (const taskId of members) this.bump("task", taskId, ["entity"]);
      } else if (row.color !== existing.color) {
        this.bump("tag", name, CATALOG_SCOPES);
      }
      return row;
    })();
  }

  /**
   * Remove a tag. Refuses if any task still uses it unless `force: true`,
   * mirroring `removeLane`. With force, FK ON DELETE CASCADE drops join
   * rows automatically; tasks themselves are never touched (their entity
   * tokens advance). A guard must cover `entity`, which moves whenever the
   * tag's membership does, so a confirmed impact count cannot go stale. The
   * guard is compared before the membership policy: a confirmation raced by
   * a new member is a conflict, not a refusal.
   */
  removeTag(name: string, opts: { force?: boolean } = {}, guard?: WriteGuard): void {
    const expected = this.parseGuard(guard, "a tag", CATALOG_SCOPES, ["entity"]);
    this.db.transaction(() => {
      const existing = this.db.query<Tag, [string]>(`SELECT * FROM tags WHERE name = ?;`).get(name);
      if (!existing) throw new Error(`tag ${name} not found`);
      this.assertVersions("tag", name, expected);
      const members = this.memberTaskIds("tag", name);
      if (!opts.force && members.length > 0) {
        throw new Error(`cannot remove tag '${name}': ${members.length} task(s) reference it (use --force)`);
      }
      this.db.run(`DELETE FROM tags WHERE name = ?;`, [name]);
      this.bump("tag", name, CATALOG_SCOPES);
      for (const taskId of members) this.bump("task", taskId, ["entity"]);
    })();
  }

  /**
   * Replace a task's tag set. The CLI computes the new set in TS for
   * `--add-tag`/`--rm-tag`/`--set-tags` and calls this once — single
   * transaction, no partial-failure states. Auto-creates any tag rows
   * referenced for the first time (`INSERT OR IGNORE`). Whole-set
   * replacement from a stale snapshot is what `entity` guards against, so a
   * guard must cover it.
   */
  setTaskTags(id: number, names: string[], guard?: WriteGuard): Task {
    // Validate every name BEFORE opening the transaction so a bad input
    // can't leave the DB half-modified.
    const validated = names.map(n => validateTagName(n));
    const unique = Array.from(new Set(validated));
    const expected = this.parseGuard(guard, "a task", TASK_SCOPES, ["entity"]);
    return this.db.transaction(() => {
      const existing = this.getTask(id);
      if (!existing) throw new Error(`task ${id} not found`);
      this.assertVersions("task", id, expected);
      // Auto-create missing tag rows. INSERT OR IGNORE so existing tags
      // (with their custom colors) are preserved.
      const created = this.ensureTags(unique, now());
      // Replace semantics: drop everything, then re-insert.
      this.db.run(`DELETE FROM task_tags WHERE task_id = ?;`, [id]);
      for (const n of unique) {
        this.db.run(`INSERT INTO task_tags (task_id, tag_name) VALUES (?, ?);`, [id, n]);
      }
      const before = new Set(existing.tags);
      const after = new Set(unique);
      const touched = [...existing.tags.filter(n => !after.has(n)), ...unique.filter(n => !before.has(n))];
      if (touched.length > 0) this.bump("task", id, ["entity"]);
      for (const n of touched) this.bump("tag", n, created.has(n) ? CATALOG_SCOPES : ["entity"]);
      const full = this.getTask(id);
      if (!full) throw new Error(`task ${id} not found`);
      return full;
    })();
  }

  /**
   * Add and/or remove tag memberships in ONE transaction without replacing
   * the rest of the set, so concurrent unrelated membership changes survive
   * (no read-then-replace). Names are validated first; a name in both lists
   * is rejected. Missing tag rows are auto-created for adds; removing an
   * absent membership is a no-op. Deltas are commutative, so a guard is
   * optional and covers nothing by itself: any scopes it names are extra
   * preconditions. Only real membership changes advance the task's `entity`
   * and each touched tag's tokens.
   */
  changeTaskTags(id: number, delta: TagDelta, guard?: WriteGuard): Task {
    const adds = Array.from(new Set((delta.add ?? []).map(n => validateTagName(n))));
    const removes = Array.from(new Set((delta.remove ?? []).map(n => validateTagName(n))));
    const overlap = adds.filter(n => removes.includes(n));
    if (overlap.length > 0) {
      throw new Error(`tag(s) cannot be both added and removed: ${overlap.join(", ")}`);
    }
    const expected = this.parseGuard(guard, "a task", TASK_SCOPES, []);
    return this.db.transaction(() => {
      if (!this.getTask(id)) throw new Error(`task ${id} not found`);
      this.assertVersions("task", id, expected);
      const created = this.ensureTags(adds, now());
      const touched: string[] = [];
      for (const n of adds) {
        const inserted = this.db.run(`INSERT OR IGNORE INTO task_tags (task_id, tag_name) VALUES (?, ?);`, [id, n]);
        if (inserted.changes > 0) touched.push(n);
      }
      for (const n of removes) {
        const deleted = this.db.run(`DELETE FROM task_tags WHERE task_id = ? AND tag_name = ?;`, [id, n]);
        if (deleted.changes > 0) touched.push(n);
      }
      if (touched.length > 0) this.bump("task", id, ["entity"]);
      for (const n of touched) this.bump("tag", n, created.has(n) ? CATALOG_SCOPES : ["entity"]);
      const full = this.getTask(id);
      if (!full) throw new Error(`task ${id} not found`);
      return full;
    })();
  }

  /**
   * Keep the task out of what agent memory offers (`excluded`), or let
   * memory offer it again. Setting the current value is a no-op, so like a
   * tag delta a guard is optional and covers nothing by itself; only a real
   * change advances the task's `entity`. Memory reads pick it up on their
   * next reconcile; a load by id is never affected.
   */
  setMemoryExcluded(
    id: number,
    excluded: boolean,
    guard?: WriteGuard,
    options: { author?: string; reason?: string } = {},
  ): { task: Task; changed: boolean; update: Update | null } {
    const author = options.author === undefined ? null : validateAuthorTag(options.author);
    if (author === "") throw new Error("author cannot be empty");
    const reason = options.reason?.trim();
    if (reason === "") throw new Error("reason cannot be blank");
    if (reason !== undefined && author === null) throw new Error("a reason requires an author");
    const expected = this.parseGuard(guard, "a task", TASK_SCOPES, []);
    return this.db.transaction(() => {
      const before = this.getTask(id);
      if (!before) throw new Error(`task ${id} not found`);
      this.assertVersions("task", id, expected);
      if (before.memory_excluded === excluded) return { task: before, changed: false, update: null };
      if (excluded) {
        this.db.run("INSERT INTO memory_exclusions (task_id, excluded_by, reason, excluded_at) VALUES (?, ?, ?, ?);", [
          id,
          author,
          reason ?? null,
          now(),
        ]);
      } else {
        this.db.run("DELETE FROM memory_exclusions WHERE task_id = ?;", [id]);
      }
      const update =
        author !== null && reason !== undefined
          ? this.addUpdate({
              task_id: id,
              author,
              summary: `${excluded ? "Excluded from memory" : "Included in memory again"}: ${reason}`,
            })
          : null;
      if (!update) this.bump("task", id, ["entity"]);
      const task = this.getTask(id);
      if (!task) throw new Error(`task ${id} not found`);
      return { task, changed: true, update };
    })();
  }

  // ---------- update methods ----------

  /** Post an update and return its row. See postUpdate for `status`/`notify` and guards. */
  addUpdate(input: AddUpdateInput, guard?: WriteGuard): Update {
    return this.postUpdate(input, guard).update;
  }

  /**
   * Post an update. With `status`, ONE transaction writes the message row,
   * then the task's status and its `status → x` audit row by the same author
   * and, with `notify`, the transition notification. Every post advances the
   * task's `entity` token (a delete would cascade the new row, so a delete
   * confirmed before it must conflict) and never a field token, so title/body
   * drafts stay valid. A guard must cover `status` when one is set; a stale
   * guard writes neither row.
   */
  postUpdate(input: AddUpdateInput, guard?: WriteGuard): PostedUpdate {
    // Schema requires a non-null severity, but the column is inert — no
    // flag writes to it, no UI surfaces it. Always 'progress'. The column
    // stays in the schema (zero migration cost); a future plan can drop it.
    const severity: Severity = "progress";
    const body = input.body ?? null;
    // Validate the author tag at the single chokepoint. The CLI also
    // validates at flag-parse time (defense in depth) and the HTTP server
    // validates the request body before calling us.
    if (input.author !== undefined && input.author !== null) {
      validateAuthorTag(input.author);
    }
    const status = input.status;
    if (status !== undefined) assertTaskStatus(status);
    const expected = this.parseGuard(guard, "a task", TASK_SCOPES, status === undefined ? [] : ["status"]);
    return this.db.transaction(() => {
      // Plain posts keep the foreign-key failure for a missing task; status or
      // guarded posts check first so the guard is compared before any write.
      if (status !== undefined || expected !== undefined) {
        if (!this.getTask(input.task_id)) throw new Error(`task ${input.task_id} not found`);
        this.assertVersions("task", input.task_id, expected);
      }
      let update: Update | null;
      try {
        update = this.db
          .query<Update, [number, string, string, string | null, Severity, number]>(
            `INSERT INTO updates (task_id, author, summary, body, severity, created)
             VALUES (?, ?, ?, ?, ?, ?)
             RETURNING *;`,
          )
          .get(input.task_id, input.author, input.summary, body, severity, now());
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("CHECK constraint failed")) {
          throw new Error("summary too long (max 4096 chars)");
        }
        throw err;
      }
      if (!update) throw new Error("failed to insert update");
      // writeStatus advances `entity` (with `status`) for a status post.
      if (status === undefined) this.bump("task", input.task_id, ["entity"]);
      const change =
        status === undefined
          ? null
          : this.writeStatus(input.task_id, status, { author: input.author, notify: input.notify });
      return { update, status: change };
    })();
  }

  /** Chronological; `id` breaks same-millisecond ties (a status post's message precedes its audit row). */
  listUpdates(taskId: number): Update[] {
    return this.db
      .query<Update, [number]>(`SELECT * FROM updates WHERE task_id = ? ORDER BY created ASC, id ASC;`)
      .all(taskId);
  }

  // ---------- memory index (derived; lazily created; reconciled on every search) ----------

  /**
   * Create the derived FTS5 index on first use, never in migrate(): a SQLite
   * built without FTS5 then breaks only memory search, loudly. The derived tables
   * are private (not in backup.ts TABLES), so backups never export them.
   *
   * The index unit is a SECTION (src/memory.ts memorySections), not a whole
   * task: each row carries its task's title and tags plus one body or
   * update-log section, and search coverage is decided per section, so terms
   * scattered across a long document no longer qualify it. Measured on a
   * 382-task corpus: tag P@5 0.653 -> 0.707, known-item MRR 0.966 -> 0.999.
   * `_memory_section_map` holds each task's signature and the contiguous
   * rowid range of its sections. The first version's whole-document tables
   * (`_memory_fts`, `_memory_index`) are derived data: dropped here and
   * rebuilt as sections by the reconcile.
   *
   * `_memory_links` is the derived `@id` graph: one row per task and every
   * `@<id>` its body or update summaries cite, maintained with the sections.
   * An index built before it existed is rebuilt whole once, so every task's
   * links are recorded.
   */
  private ensureMemoryIndex(): void {
    this.db.run(`DROP TABLE IF EXISTS _memory_fts;`);
    this.db.run(`DROP TABLE IF EXISTS _memory_index;`);
    const hasLinks = this.db
      .query<{ found: number }, []>(
        `SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = '_memory_links';`,
      )
      .get();
    if (!hasLinks) {
      this.db.run(`DROP TABLE IF EXISTS _memory_sections;`);
      this.db.run(`DROP TABLE IF EXISTS _memory_section_map;`);
    }
    this.db.run(
      `CREATE VIRTUAL TABLE IF NOT EXISTS _memory_sections
         USING fts5(task_id UNINDEXED, title, tags, text, tokenize='porter unicode61');`,
    );
    this.db.run(
      `CREATE TABLE IF NOT EXISTS _memory_section_map (
         task_id     INTEGER PRIMARY KEY,
         sig         TEXT    NOT NULL,
         first_rowid INTEGER NOT NULL,
         last_rowid  INTEGER NOT NULL
       ) WITHOUT ROWID;`,
    );
    this.db.run(
      `CREATE TABLE IF NOT EXISTS _memory_links (
         task_id INTEGER NOT NULL,
         ref_id  INTEGER NOT NULL,
         PRIMARY KEY (task_id, ref_id)
       ) WITHOUT ROWID;`,
    );
  }

  /**
   * Bring the index in line with `tasks` (reconcile-on-read: no write path
   * knows the index exists). A task is re-indexed when its signature differs:
   * the `entity` revision token, fresh on EVERY accepted task write (edits,
   * moves, status, posts, tag changes and cascades, restores), plus `updated`
   * for rows never stamped. Its old sections are deleted by rowid range and
   * its new ones get fresh, contiguous rowids above every existing row.
   * Removed tasks leave the index. The log holds update summaries minus
   * machine rows (status audits, `created`). A re-indexed task's
   * `_memory_links` rows are rewritten from the `@id` refs of its body and
   * log (self excluded); a removed task's rows are deleted.
   *
   * A task the user excluded from memory gets NO sections, so no search can
   * match its text or count it in ranking, while its links are kept (a load
   * by id still finds the stream continuing it). Exclusion is part of the
   * signature, so toggling it re-indexes the task by itself.
   */
  private reconcileMemoryIndex(): void {
    const current = this.db
      .query<{ id: number; base: string; excluded: number }, []>(
        `SELECT t.id AS id, COALESCE(r.token, '') || ':' || t.updated AS base, ${MEMORY_EXCLUDED_SQL} AS excluded
           FROM tasks t
           LEFT JOIN _resource_revisions r ON r.resource = 'task:' || t.id AND r.scope = 'entity';`,
      )
      .all();
    type MapRow = { task_id: number; sig: string; first_rowid: number; last_rowid: number };
    const indexed = new Map(
      this.db
        .query<MapRow, []>(`SELECT task_id, sig, first_rowid, last_rowid FROM _memory_section_map;`)
        .all()
        .map(row => [row.task_id, row]),
    );
    const drop = this.db.query<unknown, [number, number]>(`DELETE FROM _memory_sections WHERE rowid BETWEEN ? AND ?;`);
    const insert = this.db.query<unknown, [number, number, string, string, string]>(
      `INSERT INTO _memory_sections (rowid, task_id, title, tags, text) VALUES (?, ?, ?, ?, ?);`,
    );
    const stamp = this.db.query<unknown, [number, string, number, number]>(
      `INSERT OR REPLACE INTO _memory_section_map (task_id, sig, first_rowid, last_rowid) VALUES (?, ?, ?, ?);`,
    );
    const unlink = this.db.query<unknown, [number]>(`DELETE FROM _memory_links WHERE task_id = ?;`);
    const link = this.db.query<unknown, [number, number]>(
      `INSERT OR IGNORE INTO _memory_links (task_id, ref_id) VALUES (?, ?);`,
    );
    const log = this.db.query<{ summary: string }, [number]>(MEMORY_UPDATE_SUMMARIES_SQL);
    let next =
      (this.db.query<{ max: number | null }, []>(`SELECT MAX(rowid) AS max FROM _memory_sections;`).get()?.max ?? 0) +
      1;
    for (const { id, base, excluded } of current) {
      const sig = excluded ? `${base}:excluded` : base;
      const seen = indexed.get(id);
      indexed.delete(id);
      if (seen?.sig === sig) continue;
      const task = this.getTask(id);
      if (!task) continue;
      if (seen) drop.run(seen.first_rowid, seen.last_rowid);
      const tags = task.tags.join(" ");
      const summaries = log
        .all(id)
        .map(row => row.summary)
        .join("\n");
      const texts = excluded ? [] : memorySections(task.body ?? "", MEMORY_LIMITS.sectionChars);
      if (summaries && !excluded) texts.push(...memorySections(summaries, MEMORY_LIMITS.logSectionChars));
      const first = next;
      for (const text of texts) insert.run(next++, id, task.title, tags, text);
      stamp.run(id, sig, first, next - 1);
      unlink.run(id);
      for (const match of `${task.body ?? ""}\n${summaries}`.matchAll(new RegExp(REF_RE.source, REF_RE.flags))) {
        const ref = match[1] === undefined ? 0 : Number(match[1]);
        if (ref > 0 && ref !== id) link.run(id, ref);
      }
    }
    for (const [gone, row] of indexed) {
      drop.run(row.first_rowid, row.last_rowid);
      this.db.run(`DELETE FROM _memory_section_map WHERE task_id = ?;`, [gone]);
      unlink.run(gone);
    }
  }

  /**
   * The newest stream reached from `id` through same-lane `@id` links (either
   * direction) to LATER-created tasks: each hop takes the linked candidate
   * with the newest activity, at most MEMORY_LIMITS.chainHops hops (creation
   * order makes it cycle-free; a visited set guards anyway). A task excluded
   * from memory is never a hop, so it is never named or passed through. Null
   * when no later linked stream exists. Needs the index reconciled first.
   */
  private latestLinked(id: number): LinkedStream | null {
    const origin = this.db
      .query<{ lane: string; created: number }, [number]>(`SELECT lane, created FROM tasks WHERE id = ?;`)
      .get(id);
    if (!origin) return null;
    const nextHop = this.db.query<LinkedStream & { created: number }, [number, number, string, number]>(
      `SELECT t.id, t.status, t.created, ${ACTIVITY_SQL} AS activity
         FROM tasks t LEFT JOIN _body_edits e ON e.task_id = t.id
        WHERE t.id IN (SELECT task_id FROM _memory_links WHERE ref_id = ?1
                       UNION SELECT ref_id FROM _memory_links WHERE task_id = ?2)
          AND t.lane = ?3 AND t.created > ?4 AND NOT ${MEMORY_EXCLUDED_SQL}
        ORDER BY activity DESC, t.id DESC LIMIT 1;`,
    );
    const visited = new Set([id]);
    let head: (LinkedStream & { created: number }) | null = null;
    let current = { id, created: origin.created };
    for (let hop = 0; hop < MEMORY_LIMITS.chainHops; hop++) {
      const row = nextHop.get(current.id, current.id, origin.lane, current.created);
      if (!row || visited.has(row.id)) break;
      visited.add(row.id);
      head = row;
      current = row;
    }
    return head ? { id: head.id, status: head.status, activity: head.activity } : null;
  }

  private withPreparedMemory<T>(lookup: () => T): T {
    return this.db.transaction(() => {
      this.ensureMemoryIndex();
      this.reconcileMemoryIndex();
      return lookup();
    })();
  }

  /** Resolve linked and lexical hits from one reconciled snapshot, sharing the response budget. */
  queryMemory(
    q: string,
    opts: {
      lane?: string;
      boost?: string;
      limit?: number;
      exclude?: readonly number[];
      related?: string;
      self?: string;
      linkedOnly?: boolean;
    } = {},
  ): MemorySearchResult {
    const { terms, recent } = recencyIntent(memoryTerms(q));
    const refs = { ...memoryRefs(q), parent: opts.related };
    const linked = Boolean(
      refs.parent || refs.ids.length || refs.threads.length || refs.tickets.length || refs.prs.length,
    );
    const lexical = terms.length > 0 && !opts.linkedOnly;
    if (!linked && !lexical) return { terms, recent, hits: [] };

    const phrases = lexical ? memoryPhrases(q) : undefined;
    const limit = clampInt(Math.min(opts.limit ?? MEMORY_LIMITS.hits, MEMORY_LIMITS.maxHits), 1, MEMORY_LIMITS.maxHits);
    return this.withPreparedMemory(() => {
      // The caller already knows its own work, but can explicitly name one of its streams.
      const own = opts.self ? this.memoryStreams({ author: opts.self, limit: 50 }).map(row => row.id) : [];
      const hits = linked
        ? this.linkedMemoryFromIndex(refs, { ...opts, own, limit: Math.min(limit, MEMORY_LIMITS.linked) })
        : [];
      if (lexical && hits.length < limit) {
        hits.push(
          ...this.searchMemoryFromIndex(
            terms,
            {
              ...opts,
              limit: limit - hits.length,
              exclude: [...(opts.exclude ?? []), ...own, ...hits.map(hit => hit.id)],
              recent,
              phrases,
            },
            this.lexicalPrScope(refs.prs),
          ),
        );
      }
      return { terms, recent, hits };
    });
  }

  private lexicalPrScope(prs: readonly string[]): ((id: number) => boolean) | undefined {
    if (prs.length === 0) return;
    const suffix = (key: string) => key.slice(key.lastIndexOf("/"));
    const requested = new Set(prs.map(key => key.toLowerCase()));
    const requestedSuffixes = new Set([...requested].map(suffix));
    // Parse the original fields separately so a fence in one field cannot hide a citation in another.
    const sources = this.db.query<{ text: string }, [number]>(
      `SELECT title AS text FROM tasks WHERE id = ?1
       UNION ALL SELECT body FROM tasks WHERE id = ?1 AND body IS NOT NULL
       UNION ALL SELECT summary FROM (${MEMORY_UPDATE_SUMMARIES_SQL});`,
    );
    return id => {
      let conflicting = false;
      for (const { text } of sources.all(id)) {
        // Every supported qualified spelling puts a #, ! or / before its digits after normalization.
        if (!/[#!/]\d/.test(text.normalize("NFKC"))) continue;
        for (const key of memoryKeys(text).prs.keys()) {
          if (requested.has(key)) return true;
          conflicting ||= requestedSuffixes.has(suffix(key));
        }
      }
      return !conflicting;
    };
  }

  /**
   * Ranked memory hits for already-tokenized `terms` (src/memory.ts
   * memoryTerms: the ONLY text that may reach MATCH, each term quoted).
   * Coverage is per SECTION and counts STEMS, not terms: query terms whose
   * section match sets are identical share a porter stem (implement /
   * implementer / implementation) and form ONE group, so one word never
   * counts two or three times. A section qualifies when it matches at least
   * min(groups, minMatched) groups (title and tags count in every section),
   * so incidental matches spread across a long body do not (a wrong memory
   * is worse than none). `matched` still lists every
   * matching term.
   *
   * Search spans ALL lanes; `lane` is an explicit filter, `boost` the
   * caller's lane, whose BM25 scores count MEMORY_LIMITS.laneBoost times.
   * A task is represented by its best qualifying section (more groups, then
   * BM25 with title > tags > text), and tasks sort by: (1) a section matching
   * one of `phrases` (a hyphen/underscore/dot compound as adjacent tokens:
   * `routing-events`), (2) not dormant (a done stream that is a digest with
   * MEMORY_LIMITS.digestLinks outgoing links or unsynced past oldDays ranks
   * after the rest), (3) more groups, (4) the boosted BM25 score, or, when
   * the query asked for the newest (`recent`), the newest activity: recency
   * only re-orders equally covered streams. `matched` and the snippet come
   * from the kept section (the snippet from its text, or from the title when
   * only the title/tags matched); `latest` is the hit's latest linked
   * stream. Ensures and reconciles the index in the same transaction, so a
   * hit always reflects the current task.
   */
  searchMemory(terms: readonly string[], opts: MemoryRankingOptions = {}): MemoryHit[] {
    if (terms.length === 0) return [];
    return this.withPreparedMemory(() => this.searchMemoryFromIndex(terms, opts));
  }

  private searchMemoryFromIndex(
    terms: readonly string[],
    opts: MemoryRankingOptions,
    inScope?: (id: number) => boolean,
  ): MemoryHit[] {
    const limit = clampInt(opts.limit ?? MEMORY_LIMITS.hits, 1, MEMORY_LIMITS.maxHits);
    const exclude = new Set(opts.exclude ?? []);
    const matchOne = this.db.query<{ id: number }, [string]>(
      `SELECT rowid AS id FROM _memory_sections WHERE _memory_sections MATCH ?;`,
    );
    const sets = terms.map(term => new Set(matchOne.all(quoteTerm(term)).map(row => row.id)));
    // One group per distinct match set; a term matching nothing is its own group.
    const groups = new Map<string, Set<number>>();
    sets.forEach((set, i) => {
      const key = set.size === 0 ? `none:${i}` : [...set].sort((a, b) => a - b).join(",");
      groups.set(key, set);
    });
    const needed = Math.min(groups.size, MEMORY_LIMITS.minMatched);
    const coverage = new Map<number, number>();
    for (const set of groups.values()) for (const id of set) coverage.set(id, (coverage.get(id) ?? 0) + 1);
    const qualifying = new Set([...coverage].filter(([, n]) => n >= needed).map(([id]) => id));
    if (qualifying.size === 0) return [];
    const match = terms.map(quoteTerm).join(" OR ");
    const params: string[] = [match];
    let laneClause = "";
    if (opts.lane) {
      laneClause = "AND t.lane = ?";
      params.push(opts.lane);
    }
    const phrased = new Set<number>();
    for (const parts of (opts.phrases ?? []).slice(0, MEMORY_LIMITS.phrases)) {
      for (const row of matchOne.all(quoteTerm(parts.join(" ")))) phrased.add(row.id);
    }
    // Walk the ranked sections once (no IN list over thousands of rowids),
    // keeping each task's best qualifying section: more groups, then BM25.
    const ranked = this.db
      .query<{ rowid: number; task_id: number; lane: string; rank: number }, string[]>(
        `SELECT _memory_sections.rowid AS rowid, _memory_sections.task_id AS task_id, t.lane AS lane,
                  bm25(_memory_sections, 0.0, 6.0, 4.0, 1.0) AS rank
             FROM _memory_sections JOIN tasks t ON t.id = _memory_sections.task_id
            WHERE _memory_sections MATCH ? ${laneClause}
            ORDER BY rank;`,
      )
      .all(...params);
    type Kept = { rowid: number; taskId: number; groups: number; score: number; activity: number; dormant: boolean };
    const kept = new Map<number, Kept>();
    const phraseTasks = new Set<number>();
    for (const row of ranked) {
      if (exclude.has(row.task_id)) continue;
      if (phrased.has(row.rowid)) phraseTasks.add(row.task_id);
      if (!qualifying.has(row.rowid)) continue;
      const groups = coverage.get(row.rowid) ?? 0;
      const current = kept.get(row.task_id);
      if (current && current.groups >= groups) continue; // ranked order: the first of equal groups has the best BM25
      const boost = opts.boost !== undefined && row.lane === opts.boost ? MEMORY_LIMITS.laneBoost : 1;
      kept.set(row.task_id, {
        rowid: row.rowid,
        taskId: row.task_id,
        groups,
        score: -row.rank * boost,
        activity: 0,
        dormant: false,
      });
    }
    // A done digest (many outgoing links, as a journal has) or a done stream whose body went unsynced past oldDays
    // was rarely what an agent opened: it ranks after the rest, and still fills a slot when nothing else qualifies.
    // An open umbrella stream that cites many tasks is still live work, so status gates both.
    const dormantOf = this.db.query<{ links: number; status: string; synced: number }, [number]>(
      `SELECT (SELECT COUNT(*) FROM _memory_links WHERE task_id = t.id) AS links, t.status,
                COALESCE(e.edited, t.created) AS synced
           FROM tasks t LEFT JOIN _body_edits e ON e.task_id = t.id WHERE t.id = ?;`,
    );
    const oldBefore = Date.now() - MEMORY_LIMITS.oldDays * 86_400_000;
    for (const hit of kept.values()) {
      const row = dormantOf.get(hit.taskId);
      hit.dormant =
        row !== null && row.status === "done" && (row.links >= MEMORY_LIMITS.digestLinks || row.synced < oldBefore);
    }
    if (opts.recent) {
      const activityOf = this.db.query<{ activity: number }, [number]>(
        `SELECT ${ACTIVITY_SQL} AS activity FROM tasks t LEFT JOIN _body_edits e ON e.task_id = t.id WHERE t.id = ?;`,
      );
      for (const hit of kept.values()) hit.activity = activityOf.get(hit.taskId)?.activity ?? 0;
    }
    const sorted = [...kept.values()].sort(
      (a, b) =>
        Number(phraseTasks.has(b.taskId)) - Number(phraseTasks.has(a.taskId)) ||
        Number(a.dormant) - Number(b.dormant) ||
        b.groups - a.groups ||
        (opts.recent ? b.activity - a.activity : 0) ||
        b.score - a.score ||
        b.taskId - a.taskId,
    );
    const best: Kept[] = [];
    for (const hit of sorted) {
      if (inScope && !inScope(hit.taskId)) continue;
      best.push(hit);
      if (best.length === limit) break;
    }
    // The snippet comes from the section TEXT (column 3) when it matched, else
    // from the title (column 1): a tags-column snippet is just the tag names.
    const snippetOf = (column: number) =>
      this.db.query<{ snippet: string }, [string, number]>(
        `SELECT snippet(_memory_sections, ${column}, '**', '**', '\u2026', ${MEMORY_LIMITS.snippetTokens}) AS snippet
             FROM _memory_sections WHERE _memory_sections MATCH ? AND rowid = ?;`,
      );
    const textSnippet = snippetOf(3);
    const titleSnippet = snippetOf(1);
    const textMatch = `text : (${match})`;
    return best.flatMap(hit => {
      const stream = this.streamRow(hit.taskId);
      if (!stream) return [];
      const matched = terms.filter((_, i) => sets[i]?.has(hit.rowid));
      const snippet =
        textSnippet.get(textMatch, hit.rowid)?.snippet ?? titleSnippet.get(match, hit.rowid)?.snippet ?? "";
      const latest = this.latestLinked(hit.taskId);
      return [{ ...stream, score: Number(hit.score.toPrecision(4)), matched, snippet, latest }];
    });
  }

  /**
   * Streams linked to a request by identifiers, never by keywords (src/memory.ts memoryRefs): the `ids` it
   * names, then the streams the `parent` author tag posted to, then those of each thread in `threads` (as
   * author `bb-<thread>`), then ticket keys, then qualified pull requests. For each key a literal citation
   * outranks shorthand: a ticket phrase (`lane 8`), or a PR number (`#12`, `!12` or `/pull/12`) with the repo
   * basename in the lane, title or body. Shorthand never overrides a conflicting qualified citation. Each
   * tier is newest activity first, digests after the rest in the key tiers. A task is listed once.
   * Left out: tasks excluded from memory (a named id too: this is a search, not a load by id), `exclude`,
   * other lanes when `lane` filters, and `own` (the caller's own streams) for every reason but a name: a
   * request that names its own stream still gets it. At most `limit`, default MEMORY_LIMITS.linked.
   * Ensures and reconciles the index in the same transaction, like searchMemory.
   */
  memoryLinked(refs: LinkedMemoryRefs, opts: LinkedMemoryOptions = {}): MemoryHit[] {
    return this.withPreparedMemory(() => this.linkedMemoryFromIndex(refs, opts));
  }

  private linkedMemoryFromIndex(refs: LinkedMemoryRefs, opts: LinkedMemoryOptions): MemoryHit[] {
    const limit = clampInt(opts.limit ?? MEMORY_LIMITS.linked, 1, MEMORY_LIMITS.maxHits);
    const skip = new Set(opts.exclude ?? []);
    const own = new Set(opts.own ?? []);
    const out: MemoryHit[] = [];
    const full = (): boolean => out.length >= limit;
    const add = (row: MemoryStreamRow | null, via: MemoryLink): void => {
      if (!row || full() || skip.has(row.id) || row.memory_excluded) return;
      if ((opts.lane && row.lane !== opts.lane) || (via.kind !== "named" && own.has(row.id))) return;
      skip.add(row.id);
      out.push({ ...row, score: 0, matched: [], snippet: "", latest: this.latestLinked(row.id), via });
    };
    for (const id of refs.ids ?? []) if (!full()) add(this.streamRow(id), { kind: "named", key: String(id) });
    // The widest page, so streams left out above (shown, own, another lane) never hide older ones.
    const byAuthor = (author: string, via: MemoryLink): void => {
      for (const row of full() ? [] : this.memoryStreams({ author, limit: 50 })) add(row, via);
    };
    if (refs.parent) byAuthor(refs.parent, { kind: "parent", key: refs.parent });
    for (const thread of refs.threads ?? []) byAuthor(`bb-${thread}`, { kind: "thread", key: thread });
    if (full() || !(refs.tickets?.length || refs.prs?.length)) return out;

    type Candidate = { id: number; lane: string; title: string; body: string | null };
    const mentioning = this.db.query<Candidate, [string, string | null, string | null, string]>(
      `SELECT t.id, t.lane, t.title, t.body FROM tasks t LEFT JOIN _body_edits e ON e.task_id = t.id
          WHERE t.id IN (SELECT task_id FROM _memory_sections WHERE _memory_sections MATCH ?1)
            AND (?2 IS NULL OR t.lane = ?2)
            AND (?3 IS NULL OR lower(t.lane) = ?3 OR t.id IN (
              SELECT task_id FROM _memory_sections WHERE _memory_sections MATCH ?4
            ))
          ORDER BY (SELECT COUNT(*) FROM _memory_links WHERE task_id = t.id) >= ${MEMORY_LIMITS.digestLinks},
                   ${ACTIVITY_SQL} DESC, t.id DESC;`,
    );
    const log = this.db.query<{ summary: string }, [number]>(MEMORY_UPDATE_SUMMARIES_SQL);
    const indexedText = this.db.query<{ text: string }, [number]>(
      `SELECT text FROM _memory_sections WHERE rowid BETWEEN
         (SELECT first_rowid FROM _memory_section_map WHERE task_id = ?1)
         AND (SELECT last_rowid FROM _memory_section_map WHERE task_id = ?1);`,
    );
    function* sources(row: Candidate) {
      yield row.title.normalize("NFKC");
      if (row.body) yield row.body.normalize("NFKC");
      for (const { summary } of log.all(row.id)) yield summary.normalize("NFKC");
    }
    const byKey = (
      via: MemoryLink,
      candidates: Iterable<Candidate>,
      classify: (row: Candidate) => "exact" | "shorthand" | undefined,
    ): void => {
      const shorthand: number[] = [];
      // Don't stop at a fixed candidate page: recent weaker mentions could hide the exact citation.
      for (const row of candidates) {
        if (skip.has(row.id) || own.has(row.id)) continue;
        const match = classify(row);
        if (match === "exact") add(this.streamRow(row.id), via);
        if (full()) return;
        if (match === "shorthand" && shorthand.length < limit) shorthand.push(row.id);
      }
      for (const id of shorthand) if (!full()) add(this.streamRow(id), via);
    };
    for (const ticket of refs.tickets ?? []) {
      if (full()) break;
      const key = ticket.toUpperCase();
      const [, prefix, number] = /^([A-Z][A-Z0-9]*)-(\d+)$/.exec(key) ?? [];
      if (!prefix || !number) continue;
      const phrase = quoteTerm(`${prefix} ${number}`);
      const startsTicket = `${prefix}(?:-|\\s+)`;
      const marker = new RegExp(`${startsTicket}\\d`, "iu");
      const cites = new RegExp(`(?<![\\p{L}\\p{N}_-])${startsTicket}${number}(?![\\p{L}\\p{N}_]|[-.,]\\d)`, "iu");
      const otherTicket = `${prefix}-`;
      byKey({ kind: "ticket", key: ticket }, mentioning.all(phrase, opts.lane || null, null, phrase), row => {
        let conflicting = false;
        let shorthand = false;
        for (const text of sources(row)) {
          if (!marker.test(text)) continue;
          const { prose, tickets } = memoryKeys(text);
          if (tickets.has(key)) return "exact";
          for (const other of tickets) conflicting ||= other.startsWith(otherTicket);
          shorthand ||= cites.test(prose);
        }
        return !conflicting && shorthand ? "shorthand" : undefined;
      });
    }
    for (const key of refs.prs ?? []) {
      if (full()) break;
      const pr = /^(.+)#(\d+)$/.exec(key);
      if (!pr?.[1] || !pr[2]) continue;
      const repo = (pr[1].split("/").pop() ?? "").toLowerCase();
      if (!repo) continue;
      const canonical = key.toLowerCase();
      const suffix = `/${repo}#${pr[2]}`;
      const escaped = repo.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
      const word = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu");
      const citation = "(?:[#!]|/(?:pulls?|merge_requests)/)";
      const cites = new RegExp(`${citation}${pr[2]}(?![\\p{L}\\p{N}_])`, "iu");
      // memoryKeys rounds unsafe integers, so their written digits may differ from the canonical key.
      const digits = Number.isSafeInteger(Number(pr[2])) ? `0*${pr[2]}(?!\\d)` : "\\d";
      const marker = new RegExp(`${citation}${digits}`, "i");
      const candidates = mentioning.all(quoteTerm(pr[2]), opts.lane || null, repo, quoteTerm(repo));
      byKey({ kind: "pr", key }, candidates, row => {
        // Sections preserve whole lines. Use them only to rule out misses; parse the original fields for fences.
        if (
          !marker.test(row.title.normalize("NFKC")) &&
          !indexedText.all(row.id).some(({ text }) => marker.test(text.normalize("NFKC")))
        )
          return;
        let conflicting = false;
        let shorthand = false;
        for (const text of sources(row)) {
          if (!marker.test(text)) continue;
          const { barePrProse, prs } = memoryKeys(text);
          if (prs.has(canonical)) return "exact";
          for (const other of prs.keys()) conflicting ||= other.endsWith(suffix);
          shorthand ||= cites.test(barePrProse);
        }
        const namesRepo = row.lane.toLowerCase() === repo || word.test(`${row.title}\n${row.body ?? ""}`);
        return !conflicting && namesRepo && shorthand ? "shorthand" : undefined;
      });
    }
    return out;
  }

  /**
   * Bodiless stream rows, newest `activity` first: `lane`, `excludeLane`
   * (every other lane), `author` (tasks with an update by exactly that tag)
   * and `active` (not done) filters. Powers the agent primer (GET
   * /api/memory/streams). Tasks excluded from memory are left out unless
   * `withExcluded`, which only the user's own views pass (bb's thread list).
   */
  memoryStreams(
    filter: {
      lane?: string;
      excludeLane?: string;
      author?: string;
      active?: boolean;
      withExcluded?: boolean;
      limit?: number;
    } = {},
  ): MemoryStreamRow[] {
    const clauses: string[] = [];
    if (!filter.withExcluded) clauses.push(`NOT ${MEMORY_EXCLUDED_SQL}`);
    const params: (string | number)[] = [];
    if (filter.lane) {
      clauses.push("t.lane = ?");
      params.push(filter.lane);
    }
    if (filter.excludeLane) {
      clauses.push("t.lane <> ?");
      params.push(filter.excludeLane);
    }
    if (filter.author) {
      clauses.push("t.id IN (SELECT task_id FROM updates WHERE author = ?)");
      params.push(filter.author);
    }
    if (filter.active) clauses.push("t.status <> 'done'");
    params.push(clampInt(filter.limit ?? MEMORY_LIMITS.primerStreams + 1, 1, 50));
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    return this.db
      .query<StreamRowSql, (string | number)[]>(
        `${STREAM_ROW_SELECT} ${where} ORDER BY activity DESC, t.id DESC LIMIT ?;`,
      )
      .all(...params)
      .map(rowToStream);
  }

  /**
   * One stream with its full update history, body-sync time and latest
   * linked stream, from one transaction (which ensures and reconciles the
   * memory index, like searchMemory); null when missing.
   */
  memoryStream(id: number): MemoryStream | null {
    return this.db.transaction((): MemoryStream | null => {
      const task = this.getTask(id);
      if (!task) return null;
      this.ensureMemoryIndex();
      this.reconcileMemoryIndex();
      const latest = this.latestLinked(id);
      const updates = this.listUpdates(id);
      const sync = this.db
        .query<{ edited: number; update_id: number }, [number]>(
          `SELECT edited, update_id FROM _body_edits WHERE task_id = ?;`,
        )
        .get(id);
      if (sync) return { task, updates, synced: sync.edited, syncedUpdateId: sync.update_id, latest };
      // No record (legacy, restored, or written by an older binary): the body
      // as created is the sync; updates written with the task are not breadcrumbs.
      const atCreation = updates.filter(u => u.created <= task.created).reduce((max, u) => Math.max(max, u.id), 0);
      return { task, updates, synced: task.created, syncedUpdateId: atCreation, latest };
    })();
  }

  private streamRow(id: number): MemoryStreamRow | null {
    const row = this.db.query<StreamRowSql, [number]>(`${STREAM_ROW_SELECT} WHERE t.id = ?;`).get(id);
    return row ? rowToStream(row) : null;
  }

  // ---------- notification methods ----------

  /**
   * Convert the SQLite row shape (read INTEGER 0/1) to the public
   * `Notification` (read boolean). Mirrors rowToTask() at the data
   * boundary so the rest of the codebase never sees the 0/1 encoding.
   */
  private rowToNotification(row: NotificationRow): Notification {
    const { read, ...rest } = row;
    return { ...rest, read: read === 1 };
  }

  /** Insert a notification row. The CHECK constraint on `status` rejects
   *  values outside the TaskStatus enum at the SQL boundary. */
  addNotification(input: AddNotificationInput): Notification {
    return this.insertNotification(input, now());
  }

  private insertNotification(input: AddNotificationInput, ts: number): Notification {
    const taskId = input.task_id ?? null;
    const author = input.author ?? null;
    const row = this.db
      .query<NotificationRow, [number | null, string | null, TaskStatus, string, string, number]>(
        `INSERT INTO notifications (task_id, author, status, title, message, created)
         VALUES (?, ?, ?, ?, ?, ?)
         RETURNING *;`,
      )
      .get(taskId, author, input.status, input.title, input.message, ts);
    if (!row) throw new Error("failed to insert notification");
    return this.rowToNotification(row);
  }

  /** Newest-first listing for the notification feed. The composite ORDER BY
   *  (created DESC, id DESC) tie-breaks rows that share a millisecond
   *  timestamp by insertion order, so test ordering is deterministic. */
  listNotifications(): Notification[] {
    const rows = this.db
      .query<NotificationRow, []>(`SELECT * FROM notifications ORDER BY created DESC, id DESC;`)
      .all();
    return rows.map(r => this.rowToNotification(r));
  }

  /** Returns whether a row changed (false for an unknown or already-read id). */
  markNotificationRead(id: number): boolean {
    return this.db.run(`UPDATE notifications SET read = 1 WHERE id = ? AND read = 0;`, [id]).changes > 0;
  }

  /** Flip a previously-read notification back to unread. Pairs with
   *  markNotificationRead so a user who read one too quickly can
   *  re-pin the row to the top of the list (the merged feed sorts
   *  unread-first). */
  markNotificationUnread(id: number): boolean {
    return this.db.run(`UPDATE notifications SET read = 0 WHERE id = ? AND read = 1;`, [id]).changes > 0;
  }

  /** Returns how many rows flipped to read. */
  markAllNotificationsRead(): number {
    return this.db.run(`UPDATE notifications SET read = 1 WHERE read = 0;`).changes;
  }

  /** Returns whether a row was deleted. */
  dismissNotification(id: number): boolean {
    return this.db.run(`DELETE FROM notifications WHERE id = ?;`, [id]).changes > 0;
  }

  /** Returns how many rows were deleted. */
  clearNotifications(): number {
    return this.db.run(`DELETE FROM notifications;`).changes;
  }

  // ---------- lane methods ----------

  /** Create a lane. A new lane has no prior versions, so a guard may only carry a mutationId. */
  addLane(input: AddLaneInput, guard?: WriteGuard): Lane {
    const color = input.color ?? null;
    const sort = input.sort ?? 0;
    this.parseGuard(guard, "a new lane", [], []);
    return this.db.transaction(() => {
      const row = this.db
        .query<Lane, [string, string | null, number]>(
          `INSERT INTO lanes (name, color, sort)
           VALUES (?, ?, ?)
           RETURNING *;`,
        )
        .get(input.name, color, sort);
      if (!row) throw new Error("failed to insert lane");
      // Fresh tokens even for a previously deleted name (tombstone).
      this.bump("lane", row.name, CATALOG_SCOPES);
      return row;
    })();
  }

  listLanes(): Lane[] {
    return this.db.query<Lane, []>(`SELECT * FROM lanes ORDER BY sort ASC, name ASC;`).all();
  }

  /**
   * Recolor, re-sort and/or rename a lane. A guard must cover `definition`,
   * plus `entity` for a rename: the old name is retired (tombstoned), the new
   * one starts fresh, and every member task's `lane` and `entity` tokens
   * advance (ON UPDATE CASCADE rewrote their lane).
   */
  editLane(name: string, fields: EditLaneFields, guard?: WriteGuard): Lane {
    const changed: ResourceScope[] = [];
    if (fields.color !== undefined || fields.sort !== undefined || fields.rename !== undefined) {
      changed.push("definition");
    }
    if (fields.rename !== undefined) changed.push("entity");
    const expected = this.parseGuard(guard, "a lane", CATALOG_SCOPES, changed);
    return this.db.transaction(() => {
      const existing = this.db.query<Lane, [string]>(`SELECT * FROM lanes WHERE name = ?;`).get(name);
      if (!existing) throw new Error(`lane ${name} not found`);
      this.assertVersions("lane", name, expected);
      const sets: string[] = [];
      const params: Array<string | number | null> = [];
      if (fields.color !== undefined) {
        sets.push("color = ?");
        params.push(fields.color);
      }
      if (fields.sort !== undefined) {
        sets.push("sort = ?");
        params.push(fields.sort);
      }
      if (fields.rename !== undefined) {
        sets.push("name = ?");
        params.push(fields.rename);
      }
      if (sets.length === 0) return existing;
      const members = fields.rename !== undefined && fields.rename !== name ? this.memberTaskIds("lane", name) : [];
      params.push(name);
      const sql = `UPDATE lanes SET ${sets.join(", ")} WHERE name = ? RETURNING *;`;
      const row = this.db.query<Lane, (string | number | null)[]>(sql).get(...params);
      if (!row) throw new Error(`lane ${name} not found`);
      if (row.name !== name) {
        this.bump("lane", name, CATALOG_SCOPES);
        this.bump("lane", row.name, CATALOG_SCOPES);
        for (const taskId of members) this.bump("task", taskId, ["entity", "lane"]);
      } else if (row.color !== existing.color || row.sort !== existing.sort) {
        this.bump("lane", name, CATALOG_SCOPES);
      }
      return row;
    })();
  }

  /**
   * Delete an empty, non-`now` lane. A guard must cover `entity` (membership
   * moves it); it is compared before the emptiness policy, so a confirmation
   * raced by a new member is a conflict, not a refusal.
   */
  removeLane(name: string, guard?: WriteGuard): void {
    if (name === "now") {
      throw new Error("cannot remove the 'now' lane");
    }
    const expected = this.parseGuard(guard, "a lane", CATALOG_SCOPES, ["entity"]);
    this.db.transaction(() => {
      const existing = this.db.query<Lane, [string]>(`SELECT * FROM lanes WHERE name = ?;`).get(name);
      if (!existing) throw new Error(`lane ${name} not found`);
      this.assertVersions("lane", name, expected);
      const refs = this.db.query<{ n: number }, [string]>(`SELECT COUNT(*) AS n FROM tasks WHERE lane = ?;`).get(name);
      if (refs && refs.n > 0) {
        throw new Error(`cannot remove lane '${name}': ${refs.n} task(s) reference it`);
      }
      this.db.run(`DELETE FROM lanes WHERE name = ?;`, [name]);
      this.bump("lane", name, CATALOG_SCOPES);
    })();
  }

  /** Close the connection, then release the ownership lease if (and only if) this Store acquired it. */
  close(): void {
    try {
      this.db.close();
    } finally {
      this.ownedLease?.release();
    }
  }
}
