import type { PersonaPreferenceRepository } from "../storage/persona-preference-repository";
import { defaultPersonaId, isPersonaId, personaDefinitions, personaIds, type PersonaId } from "./definitions";

export class PersonaPreferenceStorageError extends Error {
  constructor(readonly operation: "read" | "write", cause: unknown) {
    super(`Persona preference ${operation} failed.`, { cause });
  }
}

export class PersonaPreferenceService {
  constructor(private readonly repository: Pick<PersonaPreferenceRepository, "findPersonaId" | "save">) {}

  getDefaultPersonaId(): PersonaId {
    return defaultPersonaId;
  }

  listOptions() {
    return personaIds.map((id) => ({ id, ...personaDefinitions[id] }));
  }

  isValidPersonaId(value: string): value is PersonaId {
    return isPersonaId(value);
  }

  getCurrentPersonaId(userId: string): PersonaId {
    let stored: string | undefined;
    try {
      stored = this.repository.findPersonaId(userId);
    } catch (error) {
      throw new PersonaPreferenceStorageError("read", error);
    }

    if (stored !== undefined) {
      if (this.isValidPersonaId(stored)) return stored;
      console.warn("Unsupported stored persona preference. Using the default persona.");
    }
    return this.getDefaultPersonaId();
  }

  setPersona(userId: string, value: string): PersonaId | undefined {
    if (!this.isValidPersonaId(value)) return undefined;
    try {
      this.repository.save(userId, value);
    } catch (error) {
      throw new PersonaPreferenceStorageError("write", error);
    }
    return value;
  }
}
