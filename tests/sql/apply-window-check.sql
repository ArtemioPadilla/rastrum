-- Second half of apply-window-watch.sql: run after the watched apply.
DROP EVENT TRIGGER apply_window_watch;

DO $$
DECLARE bad text;
BEGIN
  SELECT string_agg(format('%s for %s (at a %s)', fn, role, tag), E'\n  ' ORDER BY fn, role) INTO bad
    FROM apply_window.opened;
  IF bad IS NOT NULL THEN
    RAISE EXCEPTION E'Executable part-way through an apply, though not after it:\n  %\nGrant to authenticated per function, and do not DROP a function on every apply (it resets its permissions).', bad;
  END IF;
END
$$;

SET client_min_messages = warning;
DROP SCHEMA apply_window CASCADE;
