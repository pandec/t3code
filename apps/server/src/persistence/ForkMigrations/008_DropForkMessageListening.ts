import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Message listening is gone; agent voice replies keep fork_message_speech. Its leftover
// recordings (origin "user") have audio files a migration cannot see, so the startup purge in
// voice/MessageSpeech.ts deletes them, files first.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE fork_message_speech_scripts`;
  yield* sql`DROP TABLE fork_message_summaries`;
});
