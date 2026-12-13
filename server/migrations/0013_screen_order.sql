-- A person's screen choice on one scale: the optional screens to show after a
-- weigh-in, in order ("3,12,6"; "" shows none of them). NULL keeps the list
-- from the Withings import or the model default.
ALTER TABLE scale_users ADD COLUMN screens TEXT;
