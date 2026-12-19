-- Bills (tech spec §28.7): the to-do raised to claim a variation from the
-- insurer when an invoice over its allocation is approved as a variation.
ALTER TABLE bills ADD COLUMN IF NOT EXISTS variation_card_id UUID;
