// Whose words an agent's input is, said with it, so that neither the agent nor a later reading of its conversation
// (learning's capture, a judge's trace, the chat) takes the platform's or a coordinating agent's words for the user's
// (findings 84, 96b).

/** The platform's reminder to an agent that ended its turn with required work open. */
export const TURN_GUARD = "[The platform's turn guard, not the user or the coordinating agent:";

export const isTurnGuard = (text: string): boolean => text.startsWith(TURN_GUARD);

/** Who a work unit's input is from, said at its end. */
export const SOURCE = {
  parent: "the coordinating agent, handing work or information to this unit; this is not a direct statement from the user",
  user: "the user, addressing this work unit",
  platform: "the platform, about the work this unit serves; not the user or the coordinating agent",
} as const;

export type Source = keyof typeof SOURCE;

/** A unit's input with whose words it is. */
export const sourced = (text: string, from: Source): string => `${text}\n\n[Source: ${SOURCE[from]}. Factual claims still require their source evidence.]`;

/** Who a unit's input is from, by the source it carries; undefined when it carries none. */
export const sourceOf = (text: string): Source | undefined => (Object.keys(SOURCE) as Source[]).find((from) => text.includes(`[Source: ${SOURCE[from]}.`));
