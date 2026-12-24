-- Which client address holds each login code (the same hash as its rate limit),
-- so that a full pool can drop a code of the address holding the most.
ALTER TABLE challenges ADD COLUMN peer TEXT;
