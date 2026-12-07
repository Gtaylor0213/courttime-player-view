-- Newsletters: people left out of an "all" audience (e.g. every club admin
-- except one). User ids; anyone sharing an excluded user's email is left out
-- too. Ignored for the selected_* audiences, which list who they reach.

ALTER TABLE newsletters
  ADD COLUMN IF NOT EXISTS excluded_ids TEXT[] NOT NULL DEFAULT '{}';
