exports.up = (pgm) => {
  pgm.sql(`
    DO $$
    BEGIN
      IF EXISTS (
        SELECT 1 FROM users
        WHERE user_email IS NOT NULL
        GROUP BY lower(user_email)
        HAVING count(*) > 1
      ) THEN
        RAISE EXCEPTION 'Resolve case-colliding user emails before applying this migration';
      END IF;
    END $$;

    CREATE EXTENSION IF NOT EXISTS citext;
    UPDATE users SET user_email = lower(user_email) WHERE user_email <> lower(user_email);
    ALTER TABLE users ALTER COLUMN user_email TYPE citext USING user_email::citext;
    ALTER TABLE users ADD CONSTRAINT users_email_lowercase
      CHECK (user_email::text = lower(user_email::text));
  `);
};

exports.down = (pgm) => {
  pgm.sql(`
    ALTER TABLE users DROP CONSTRAINT users_email_lowercase;
    ALTER TABLE users ALTER COLUMN user_email TYPE varchar USING user_email::text;
  `);
};