-- Rows for the backup self-test (.github/workflows/backup.yml, pull
-- requests): accounts, plus the things a backup must leave out.
INSERT INTO auth.users (id, email)
SELECT gen_random_uuid(), 'person' || g || '@example.org' FROM generate_series(1, 50) g;
CREATE TABLE auth.identities (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE);
INSERT INTO auth.identities (user_id) SELECT id FROM auth.users;
CREATE TABLE auth.sessions (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), note text);
INSERT INTO auth.sessions (note) VALUES ('must-not-be-in-a-backup');
CREATE SCHEMA IF NOT EXISTS vault;
CREATE TABLE vault.backup_fixture (note text);
INSERT INTO vault.backup_fixture VALUES ('must-not-be-in-a-backup');
-- A schema nobody listed is still backed up.
CREATE SCHEMA backup_fixture;
CREATE TABLE backup_fixture.rows AS SELECT g AS id FROM generate_series(1, 300) g;
