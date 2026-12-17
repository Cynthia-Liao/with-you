export const personaDefinitions = {
  neutral: { displayName: "標準管家", description: "中性、禮貌、直接。" },
  gentle_senior: { displayName: "溫柔哥哥", description: "成熟可靠，溫柔地引導你開始。" },
  affectionate_junior: { displayName: "撒嬌小狗", description: "親暱坦率，喜歡陪你一起開始。" },
} as const;

export type PersonaId = keyof typeof personaDefinitions;
export const defaultPersonaId: PersonaId = "neutral";
export const personaIds: readonly PersonaId[] = Object.freeze(Object.keys(personaDefinitions) as PersonaId[]);

export function isPersonaId(value: string): value is PersonaId {
  return Object.hasOwn(personaDefinitions, value);
}
