-- What "a private profile means approved followers only" would change, before
-- it is merged. Read only (the transaction is READ ONLY and rolled back) and
-- counts only: no id, name or position is printed. Run against production
-- from the repository root, on the schema that is live now:
--
--   psql "$SUPABASE_DB_URL" -X -v ON_ERROR_STOP=1 -f scripts/sql/private-profile-count.sql
--
-- A private profile is users.profile_privacy ->> 'profile' = 'private'. After
-- the change its observations, stats and connections open only to its owner,
-- its accepted followers and console staff.
\set ON_ERROR_STOP on
\pset footer off

BEGIN;
SET TRANSACTION READ ONLY;

\echo '== private profiles'
SELECT count(*)                                                AS private_profiles,
       count(*) FILTER (WHERE profile_public)                  AS legacy_flag_still_public,
       count(*) FILTER (WHERE NOT hide_from_leaderboards)      AS listed_in_community_today,
       (SELECT count(*) FROM public.users)                     AS all_profiles
  FROM public.users
 WHERE profile_privacy ->> 'profile' = 'private';

\echo '== their observations'
SELECT count(*)                                                AS observations,
       count(*) FILTER (WHERE o.sync_status = 'synced' AND NOT o.hidden
                          AND (o.obscure_level = 'none' OR o.location_obscured IS NOT NULL))
                                                               AS public_today,
       count(DISTINCT o.observer_id)                           AS observers_with_observations,
       count(*) FILTER (WHERE o.sync_status = 'synced' AND NOT o.hidden
                          AND NOT EXISTS (SELECT 1 FROM public.identifications i
                                           WHERE i.observation_id = o.id AND i.is_research_grade))
                                                               AS open_for_identification_today
  FROM public.observations o
  JOIN public.users u ON u.id = o.observer_id
 WHERE u.profile_privacy ->> 'profile' = 'private';

\echo '== who still sees them'
SELECT count(*) FILTER (WHERE f.status = 'accepted')                          AS accepted_followers,
       count(*) FILTER (WHERE f.status = 'pending')                           AS pending_requests,
       count(*) FILTER (WHERE f.status = 'accepted' AND f.tier = 'collaborator') AS collaborators,
       count(DISTINCT f.followee_id) FILTER (WHERE f.status = 'accepted')     AS private_profiles_with_a_follower
  FROM public.follows f
  JOIN public.users u ON u.id = f.followee_id
 WHERE u.profile_privacy ->> 'profile' = 'private';

\echo '== what non-followers put on their observations (stays, no longer visible to its authors)'
WITH priv_obs AS (
  SELECT o.id, o.observer_id FROM public.observations o
    JOIN public.users u ON u.id = o.observer_id
   WHERE u.profile_privacy ->> 'profile' = 'private'
), outsider AS (
  SELECT p.id AS obs_id, x.author
    FROM priv_obs p
    CROSS JOIN LATERAL (
      SELECT c.author_id AS author FROM public.observation_comments c WHERE c.observation_id = p.id
      UNION ALL
      SELECT i.validated_by FROM public.identifications i WHERE i.observation_id = p.id AND i.validated_by IS NOT NULL
      UNION ALL
      SELECT r.user_id FROM public.observation_reactions r WHERE r.observation_id = p.id
    ) x
   WHERE x.author <> p.observer_id
     AND NOT EXISTS (SELECT 1 FROM public.follows f
                      WHERE f.follower_id = x.author AND f.followee_id = p.observer_id AND f.status = 'accepted')
)
SELECT count(*)               AS comments_ids_reactions_by_non_followers,
       count(DISTINCT obs_id) AS observations_with_them,
       count(DISTINCT author) AS distinct_authors
  FROM outsider;

\echo '== what they gave others (stays, under their username)'
SELECT (SELECT count(*) FROM public.identifications i
          JOIN public.users u ON u.id = i.validated_by
          JOIN public.observations o ON o.id = i.observation_id
         WHERE u.profile_privacy ->> 'profile' = 'private' AND o.observer_id <> u.id) AS identifications_given,
       (SELECT count(*) FROM public.observation_comments c
          JOIN public.users u ON u.id = c.author_id
          JOIN public.observations o ON o.id = c.observation_id
         WHERE u.profile_privacy ->> 'profile' = 'private' AND o.observer_id <> u.id) AS comments_given;

ROLLBACK;
