// A UI choice is an ordinary authored request, never an execution or permission token.
export type InvocationChoice = { kind: "skill" | "agent"; id: string; name: string; description: string };
export function invocationQuery(text: string): string | null {
  return text.startsWith("/") && !text.includes("\n") ? text.slice(1).trim() : null;
}
export function invocationText(choice: InvocationChoice): string {
  const id = JSON.stringify(choice.id);
  return choice.kind === "skill" ? `Use the mounted skill ${id} for this request.\n\n` : `Ask your direct report ${id} to handle this request within its existing role and permissions.\n\n`;
}
