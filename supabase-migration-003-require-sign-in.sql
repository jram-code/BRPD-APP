-- BRPD Inspector: Migration 003 - require sign-in.
-- Run in the BRPD Supabase project: Dashboard > SQL Editor > New query.
--
-- Run LAST, after:
--   1. Authentication > Providers > Email: "Allow new users to sign up" is OFF.
--   2. Every inspector has an account (Authentication > Users > Add user).
--   3. The new app (with the sign-in screen) is deployed, and each inspector
--      has opened it with signal and signed in, with nothing left to sync.
--
-- After this, the public anon key alone can no longer read or write anything:
-- the app shows nothing to anyone who is not signed in.
-- Do NOT roll back by re-adding "allow all" policies: that re-opens the data
-- to anyone holding the public key.

DROP POLICY IF EXISTS "Allow all on projects" ON projects;
DROP POLICY IF EXISTS "Allow all on inspections" ON inspections;
DROP POLICY IF EXISTS "Allow all on check_items" ON check_items;
DROP POLICY IF EXISTS "Allow all on photos" ON photos;

DROP POLICY IF EXISTS "Signed-in users: projects" ON projects;
DROP POLICY IF EXISTS "Signed-in users: inspections" ON inspections;
DROP POLICY IF EXISTS "Signed-in users: check_items" ON check_items;
DROP POLICY IF EXISTS "Signed-in users: photos" ON photos;

CREATE POLICY "Signed-in users: projects" ON projects FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY "Signed-in users: inspections" ON inspections FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY "Signed-in users: check_items" ON check_items FOR ALL TO authenticated USING (true) WITH CHECK (true);
CREATE POLICY "Signed-in users: photos" ON photos FOR ALL TO authenticated USING (true) WITH CHECK (true);

REVOKE ALL ON projects, inspections, check_items, photos FROM anon;
GRANT SELECT, INSERT, UPDATE, DELETE ON projects, inspections, check_items, photos TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON projects, inspections, check_items, photos TO service_role;

-- Inspection photos: private bucket, signed-in users only. (The app shows
-- photos from the device; nothing relies on the public URL.)
-- The app uploads to 'inspection-photos', but the project only had an empty,
-- public bucket named 'Inspection Photos' (checked 07/11/2026), so uploads
-- would have failed. Create the one the app uses, private, and make the old
-- one private too.
INSERT INTO storage.buckets (id, name, public) VALUES ('inspection-photos', 'inspection-photos', false)
  ON CONFLICT (id) DO UPDATE SET public = false;
UPDATE storage.buckets SET public = false WHERE id IN ('inspection-photos', 'Inspection Photos');
DROP POLICY IF EXISTS "Signed-in users: inspection photos" ON storage.objects;
CREATE POLICY "Signed-in users: inspection photos" ON storage.objects
  FOR ALL TO authenticated
  USING (bucket_id = 'inspection-photos')
  WITH CHECK (bucket_id = 'inspection-photos');
