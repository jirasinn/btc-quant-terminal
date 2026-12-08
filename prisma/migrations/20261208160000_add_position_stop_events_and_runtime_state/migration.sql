-- Additive migration for P0-1: append-only stop-loss history & tick watermark state
CREATE TABLE "position_stop_events" (
    "id" TEXT NOT NULL,
    "position_id" TEXT NOT NULL,
    "stop_loss" DECIMAL(18,8) NOT NULL,
    "stop_client_order_id" TEXT,
    "effective_from" TIMESTAMP(3) NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "position_stop_events_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "position_stop_events_position_id_effective_from_created_at_idx"
    ON "position_stop_events"("position_id", "effective_from" ASC, "created_at" ASC);

ALTER TABLE "position_stop_events"
    ADD CONSTRAINT "position_stop_events_position_id_fkey"
    FOREIGN KEY ("position_id") REFERENCES "positions"("id")
    ON DELETE CASCADE ON UPDATE CASCADE;

CREATE TABLE "runtime_state" (
    "key" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "runtime_state_pkey" PRIMARY KEY ("key")
);

-- Seed 1 initial stop event per currently OPEN position (using derived sl_<id>_S)
INSERT INTO "position_stop_events" ("id", "position_id", "stop_loss", "stop_client_order_id", "effective_from", "created_at")
SELECT
    gen_random_uuid()::text,
    p."id",
    p."stop_loss",
    LEFT('sl_' || LEFT(regexp_replace(p."id", '[^a-zA-Z0-9_-]', '', 'g'), 24) || '_S', 36),
    NOW(),
    NOW()
FROM "positions" p
WHERE p."status" = 'OPEN' AND p."stop_loss" IS NOT NULL;

-- If an OPEN position already trailed prior to migration, also seed its derived tsl_ candidate id
INSERT INTO "position_stop_events" ("id", "position_id", "stop_loss", "stop_client_order_id", "effective_from", "created_at")
SELECT
    gen_random_uuid()::text,
    p."id",
    p."stop_loss",
    LEFT(
        'tsl_' ||
        LEFT(
            RIGHT(regexp_replace(p."id", '[^a-zA-Z0-9_-]', '', 'g'), 10) || '_' ||
            ROUND(p."stop_loss")::bigint::text,
            24
        ) || '_S',
        36
    ),
    NOW(),
    NOW()
FROM "positions" p
WHERE p."status" = 'OPEN'
  AND p."stop_loss" IS NOT NULL
  AND p."initial_stop_loss" IS NOT NULL
  AND p."stop_loss" IS DISTINCT FROM p."initial_stop_loss";

-- Seed initial watermark at migration time
INSERT INTO "runtime_state" ("key", "at", "updated_at")
VALUES ('last_processed_tick_at', NOW(), NOW())
ON CONFLICT ("key") DO NOTHING;
