-- Body type the scale uses for its body-fat calculation: 'standard' or
-- 'athlete'. NULL until changed: the imported value or the default applies.
ALTER TABLE users ADD COLUMN body_type TEXT;
