import { isPersonaId, type PersonaId } from "../persona/definitions";
import type { DatabaseClient } from "./database-client";

export class PersonaPreferenceRepository {
  constructor(private readonly database: DatabaseClient) {}

  findPersonaId(userId: string): string | undefined {
    const [row] = this.database.all("SELECT persona_id FROM persona_preferences WHERE user_id = ?", userId);
    return row?.persona_id as string | undefined;
  }

  save(userId: string, personaId: PersonaId): void {
    if (!isPersonaId(personaId)) throw new Error("Invalid persona ID.");
    this.database.run(`
      INSERT INTO persona_preferences (user_id, persona_id, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT (user_id) DO UPDATE SET
        persona_id = excluded.persona_id,
        updated_at = excluded.updated_at
      WHERE persona_preferences.persona_id <> excluded.persona_id
    `, userId, personaId, new Date().toISOString());
  }
}
