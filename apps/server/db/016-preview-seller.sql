-- The seller product established for a preview (a kb.product ID). Empty until identification;
-- the product's name and URL are read from the registry when the status is built.
ALTER TABLE ws.preview_run ADD COLUMN product_id text CHECK (product_id <> '');
