import type { RelayAgentActivityState } from "@t3tools/contracts/relay";
import { RelayAgentActivityState as RelayAgentActivityStateSchema } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Function from "effect/Function";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { and, desc, eq, isNull, lt, or, sql } from "drizzle-orm";

import * as RelayDb from "../db.ts";
import { relayAgentActivityRows, relayEnvironmentLinks } from "../persistence/schema.ts";
import { MAX_AGENT_ACTIVITY_ROW_TTL_MS } from "./agentActivityPayloads.ts";

export class AgentActivityRowUpsertPersistenceError extends Schema.TaggedError<AgentActivityRowUpsertPersistenceError>()(
  "AgentActivityRowUpsertPersistenceError",
  {
    environmentId: Schema.String,
    threadId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist agent activity state for environment ${this.environmentId}, thread ${this.threadId}.`;
  }
}

export class AgentActivityRowPrunePersistenceError extends Schema.TaggedError<AgentActivityRowPrunePersistenceError>()(
  "AgentActivityRowPrunePersistenceError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to prune finished and expired agent activity rows.";
  }
}

const TERMINAL_AGENT_ACTIVITY_ROW_RETENTION_MINUTES = 30;

export class AgentActivityRowListPersistenceError extends Schema.TaggedError<AgentActivityRowListPersistenceError>()(
  "AgentActivityRowListPersistenceError",
  {
    userId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to list agent activity state for user ${this.userId}.`;
  }
}

/** The claims of a verified publish proof that order and deduplicate writes. */
export interface AgentActivityPublishProof {
  readonly iat: number;
  readonly jti: string;
}

export class AgentActivityRows extends Context.Service<
  AgentActivityRows,
  {
    /**
     * Stores a published state, or a tombstone for `null`. False when the proof was already
     * applied or a newer one was, in which case nothing is written.
     */
    readonly write: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly threadId: string;
      readonly state: RelayAgentActivityState | null;
      readonly proof: AgentActivityPublishProof;
    }) => Effect.Effect<boolean, AgentActivityRowUpsertPersistenceError>;
    /** Deletes finished rows after a short grace and any row the read side already treats as expired. */
    readonly prune: Effect.Effect<void, AgentActivityRowPrunePersistenceError>;
    readonly listForUser: (input: {
      readonly userId: string;
    }) => Effect.Effect<
      ReadonlyArray<RelayAgentActivityState>,
      AgentActivityRowListPersistenceError
    >;
    readonly getForUserThread: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly threadId: string;
    }) => Effect.Effect<RelayAgentActivityState | null, AgentActivityRowListPersistenceError>;
  }
>()("t3code-relay/agentActivity/AgentActivityRows") {}

const decodeJsonString = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const encodeRelayAgentActivityStateJson = Schema.encodeEffect(
  Schema.fromJsonString(RelayAgentActivityStateSchema),
);

const decodeRelayAgentActivityState = Schema.decodeUnknownOption(RelayAgentActivityStateSchema);

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  return AgentActivityRows.of({
    write: Effect.fn("relay.agent_activity_rows.write")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
        "relay.thread_id": input.threadId,
      });
      const persistenceError = (cause: unknown) =>
        new AgentActivityRowUpsertPersistenceError({
          environmentId: input.environmentId,
          threadId: input.threadId,
          cause,
        });
      const now = yield* DateTime.now;
      const stateJson =
        input.state === null
          ? sql`'null'::jsonb`
          : yield* encodeRelayAgentActivityStateJson(input.state).pipe(
              Effect.flatMap(decodeJsonString),
              Effect.map(Function.cast<unknown, RelayAgentActivityState>),
              Effect.mapError(persistenceError),
            );
      const row = relayAgentActivityRows;
      const written = yield* (
        db
          .insert(row)
          .values({
            environmentId: input.environmentId,
            environmentPublicKey: input.environmentPublicKey,
            threadId: input.threadId,
            stateJson,
            updatedAt: input.state?.updatedAt ?? DateTime.formatIso(now),
            createdAt: DateTime.formatIso(now),
            lastProofIat: input.proof.iat,
            lastProofJtis: [input.proof.jti],
          })
          // This condition is the publish replay guard: only a newer proof applies, or an unseen one
          // from the same second. Every applied publish records its proof, even if the state is equal.
          .onConflictDoUpdate({
            target: [row.environmentId, row.environmentPublicKey, row.threadId],
            set: {
              stateJson: sql`excluded.state_json`,
              updatedAt: sql`excluded.updated_at`,
              lastProofIat: sql`excluded.last_proof_iat`,
              lastProofJtis: sql`case when ${row.lastProofIat} = excluded.last_proof_iat then ${row.lastProofJtis} || excluded.last_proof_jtis else excluded.last_proof_jtis end`,
            },
            setWhere: sql`${row.lastProofIat} is null or ${row.lastProofIat} < excluded.last_proof_iat or (${row.lastProofIat} = excluded.last_proof_iat and not ${row.lastProofJtis} @> excluded.last_proof_jtis)`,
          })
          .returning({ threadId: row.threadId })
          .pipe(Effect.mapError(persistenceError))
      );
      return written.length > 0;
    }),

    prune: Effect.gen(function* () {
      const now = yield* DateTime.now;
      const terminalCutoff = DateTime.subtract(now, {
        minutes: TERMINAL_AGENT_ACTIVITY_ROW_RETENTION_MINUTES,
      });
      const terminalBefore = DateTime.formatIso(terminalCutoff);
      const expiredBefore = DateTime.formatIso(
        DateTime.subtract(now, { milliseconds: MAX_AGENT_ACTIVITY_ROW_TTL_MS }),
      );
      yield* Effect.annotateCurrentSpan({
        "relay.agent_activity_prune.terminal_before": terminalBefore,
        "relay.agent_activity_prune.expired_before": expiredBefore,
      });
      yield* db.delete(relayAgentActivityRows).where(
        and(
          or(
            and(
              sql`(${relayAgentActivityRows.stateJson} ->> 'phase' IN ('completed', 'failed') or jsonb_typeof(${relayAgentActivityRows.stateJson}) = 'null')`,
              lt(relayAgentActivityRows.updatedAt, terminalBefore),
            ),
            lt(relayAgentActivityRows.updatedAt, expiredBefore),
          ),
          // `updatedAt` is the state's own time, so a just-published row can already look old.
          // Keep it well past its proof's five-minute life, or that proof could be replayed.
          or(
            isNull(relayAgentActivityRows.lastProofIat),
            lt(
              relayAgentActivityRows.lastProofIat,
              Math.floor(terminalCutoff.epochMilliseconds / 1_000),
            ),
          ),
        ),
      );
    }).pipe(
      Effect.mapError((cause) => new AgentActivityRowPrunePersistenceError({ cause })),
      Effect.withSpan("relay.agent_activity_rows.prune"),
    ),

    listForUser: Effect.fn("relay.agent_activity_rows.list_for_user")(function* (input) {
      return yield* db
        .select({ stateJson: relayAgentActivityRows.stateJson })
        .from(relayAgentActivityRows)
        .innerJoin(
          relayEnvironmentLinks,
          and(
            eq(relayEnvironmentLinks.environmentId, relayAgentActivityRows.environmentId),
            eq(
              relayEnvironmentLinks.environmentPublicKey,
              relayAgentActivityRows.environmentPublicKey,
            ),
          ),
        )
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            isNull(relayEnvironmentLinks.revokedAt),
            eq(relayEnvironmentLinks.liveActivitiesEnabled, true),
          ),
        )
        .orderBy(desc(relayAgentActivityRows.updatedAt))
        .pipe(
          Effect.map((rows) =>
            rows.flatMap((row) => Option.toArray(decodeRelayAgentActivityState(row.stateJson))),
          ),
          Effect.mapError(
            (cause) =>
              new AgentActivityRowListPersistenceError({
                userId: input.userId,
                cause,
              }),
          ),
        );
    }),

    getForUserThread: Effect.fn("relay.agent_activity_rows.get_for_user_thread")(function* (input) {
      return yield* db
        .select({ stateJson: relayAgentActivityRows.stateJson })
        .from(relayAgentActivityRows)
        .innerJoin(
          relayEnvironmentLinks,
          and(
            eq(relayEnvironmentLinks.environmentId, relayAgentActivityRows.environmentId),
            eq(
              relayEnvironmentLinks.environmentPublicKey,
              relayAgentActivityRows.environmentPublicKey,
            ),
          ),
        )
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            isNull(relayEnvironmentLinks.revokedAt),
            eq(relayAgentActivityRows.environmentId, input.environmentId),
            eq(relayAgentActivityRows.threadId, input.threadId),
          ),
        )
        .orderBy(desc(relayAgentActivityRows.updatedAt))
        .pipe(
          Effect.map((rows) => {
            for (const row of rows) {
              const decoded = decodeRelayAgentActivityState(row.stateJson);
              if (Option.isSome(decoded)) {
                return decoded.value;
              }
            }
            return null;
          }),
          Effect.mapError(
            (cause) =>
              new AgentActivityRowListPersistenceError({
                userId: input.userId,
                cause,
              }),
          ),
        );
    }),
  });
});

export const layer = Layer.effect(AgentActivityRows, make);
