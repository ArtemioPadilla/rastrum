-- db-validate only: applied after ci-supabase-stub.sql and before the schema.
-- Deliberately MORE permissive than production for functions.
-- Production's default privileges do not give anon EXECUTE on new
-- functions (replaying its pg_default_acl shows no such grant).
-- Here every function the schema creates starts with an explicit
-- EXECUTE for anon that `REVOKE ... FROM PUBLIC` does not remove,
-- so "anon cannot ..." assertions and lint check 4 are
-- conservative: a function only passes if the schema revokes anon
-- itself. The flip side: a test that anon CAN execute a function
-- proves nothing about production unless the schema has an
-- explicit GRANT EXECUTE ... TO anon for it
-- (tests/unit/sql-anon-calls-granted.test.ts checks that).
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON FUNCTIONS TO anon, authenticated, service_role;
-- Tables and sequences too, as on a real project: every table the
-- schema creates starts with ALL granted to anon, which the
-- schema's revokes must then remove in a single apply.
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public
  GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
