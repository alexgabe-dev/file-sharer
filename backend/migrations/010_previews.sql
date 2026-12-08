-- Rendered large previews for images browsers cannot show (SVG, TIFF, HEIC). Forward-only, applied after 009.

ALTER TABLE files ADD COLUMN preview_storage_key TEXT;
