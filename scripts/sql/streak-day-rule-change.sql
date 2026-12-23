-- How many streaks change when streak days move from UTC days to the
-- member's own days (member_day_zone / local_day, supabase-schema.sql).
-- Read-only: it defines temporary functions only and prints counts, never
-- a member, a day or a place. Run with a role that can read observations
-- and users (the service role):
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/sql/streak-day-rule-change.sql
--
-- For every member with streaks on it walks the qualifying days the way
-- recompute_streak does (consecutive days, one grace miss in the last 30
-- days, broken when the last day is before yesterday), once with UTC days
-- and "today" in UTC, once with the member's days. Freezes are left out:
-- they depend on the stored row, not on which day an observation falls.
-- Run it before the nightly recompute after the deploy (the old rule is
-- what members see until then).

CREATE OR REPLACE FUNCTION pg_temp.streak_run(p_days date[], p_today date)
RETURNS integer LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  cur integer := 1;
  prev date;
  grace boolean := false;
BEGIN
  IF p_days IS NULL OR cardinality(p_days) = 0 THEN RETURN 0; END IF;
  IF p_today - p_days[1] > 1 THEN RETURN 0; END IF;
  prev := p_days[1];
  FOR i IN 2..cardinality(p_days) LOOP
    IF prev - p_days[i] = 1 THEN
      cur := cur + 1;
    ELSIF prev - p_days[i] = 2 AND NOT grace AND p_today - prev <= 30 THEN
      cur := cur + 1; grace := true;
    ELSE
      EXIT;
    END IF;
    prev := p_days[i];
  END LOOP;
  RETURN cur;
END $$;

WITH members AS (
  SELECT u.id, z.zone,
         CASE WHEN z.zone IS NULL THEN public.member_day_longitude(u.id) END AS lng
    FROM public.users u
   CROSS JOIN LATERAL (SELECT public.member_day_zone(u.id) AS zone) z
   WHERE u.gamification_opt_in
), days AS (
  SELECT m.id,
         array_agg(DISTINCT (o.observed_at AT TIME ZONE 'UTC')::date ORDER BY (o.observed_at AT TIME ZONE 'UTC')::date DESC) AS utc_days,
         array_agg(DISTINCT public.local_day(o.observed_at, m.zone, COALESCE(ST_X(o.location::geometry), m.lng))
                   ORDER BY public.local_day(o.observed_at, m.zone, COALESCE(ST_X(o.location::geometry), m.lng)) DESC) AS own_days,
         public.local_day(now(), m.zone, m.lng) AS own_today,
         bool_or(m.zone IS NOT NULL) AS has_zone
    FROM members m
    JOIN public.observations o ON o.observer_id = m.id AND o.sync_status = 'synced'
    JOIN public.identifications i ON i.observation_id = o.id AND i.is_primary AND COALESCE(i.confidence, 0) >= 0.4
   GROUP BY m.id, m.zone, m.lng
), runs AS (
  SELECT has_zone,
         pg_temp.streak_run(utc_days, (now() AT TIME ZONE 'UTC')::date) AS before_days,
         pg_temp.streak_run(own_days, own_today) AS after_days
    FROM days
)
SELECT (SELECT count(*) FROM members)                         AS members_with_streaks_on,
       count(*)                                               AS with_qualifying_days,
       count(*) FILTER (WHERE has_zone)                       AS with_a_zone,
       count(*) FILTER (WHERE after_days <> before_days)      AS streaks_that_change,
       count(*) FILTER (WHERE after_days > before_days)       AS longer,
       count(*) FILTER (WHERE after_days < before_days)       AS shorter,
       count(*) FILTER (WHERE before_days = 0 AND after_days > 0) AS broken_now_alive,
       count(*) FILTER (WHERE before_days > 0 AND after_days = 0) AS alive_now_broken
  FROM runs;
