import { mkdirSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";

/** The rows Infinitary reads from a Kiro sign-in, as a test saves them. */
export type SeededKiroSignIn = { accessToken: string; expiresAt: string; profileArn?: string };

/**
 * Save a Kiro account's store as kiro-cli 3.10 lays it out under its data
 * folder (`kiro-cli/data.sqlite3`: `auth_kv` and `state`, keyed rows of JSON
 * text), or save it again as a renewal does. No sign-in removes the token
 * row, as a sign-out leaves the store.
 */
export function seedKiroStore(root: string, signIn: SeededKiroSignIn | undefined): void {
  mkdirSync(join(root, "kiro-cli"), { recursive: true, mode: 0o700 });
  const db = new Database(join(root, "kiro-cli", "data.sqlite3"));
  try {
    // i18n-exempt: SQL, never shown
    db.exec(`CREATE TABLE IF NOT EXISTS auth_kv (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value BLOB);
      DELETE FROM auth_kv WHERE key = 'kirocli:odic:token';`);
    if (!signIn) return;
    // i18n-exempt: SQL, never shown
    db.prepare("INSERT INTO auth_kv (key, value) VALUES ('kirocli:odic:token', ?)").run(
      JSON.stringify({
        access_token: signIn.accessToken,
        expires_at: signIn.expiresAt,
        refresh_token: "stub-refresh",
        region: "us-east-1",
        oauth_flow: "DeviceCode",
      }),
    );
    if (signIn.profileArn) {
      // i18n-exempt: SQL, never shown
      db.prepare(
        "INSERT OR REPLACE INTO state (key, value) VALUES ('api.codewhisperer.profile', ?)",
      ).run(JSON.stringify({ arn: signIn.profileArn, profile_name: "KiroProfile-us-east-1" }));
    }
  } finally {
    db.close();
  }
}
