-- Team invites (v16). An invite pre-authorises an email address to join an
-- org with a role; the invitee accepts by signing in with that email
-- (email-code auth), which creates their user row in the inviting org.
-- One account per email product-wide, so at most one pending invite per
-- email address at a time.
--
-- Rollback: DROP TABLE org_invites; (pending invites are lost; members who
-- already joined are ordinary users rows and are unaffected.)

CREATE TABLE IF NOT EXISTS org_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
  email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320),
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'accepted', 'revoked')),
  invited_by uuid REFERENCES users (id) ON DELETE SET NULL,
  expires_at timestamptz NOT NULL,
  accepted_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS org_invites_org_status_idx
  ON org_invites (org_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS org_invites_one_pending_per_email
  ON org_invites (lower(email)) WHERE status = 'pending';

DROP TRIGGER IF EXISTS org_invites_set_updated_at ON org_invites;
CREATE TRIGGER org_invites_set_updated_at BEFORE UPDATE ON org_invites
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
