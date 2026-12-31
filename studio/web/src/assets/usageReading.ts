/** Host request roots carry their conversation prefix. Only the user's public index authorizes a link. */
export function usageConversations(roots: readonly string[], conversations: readonly { id: string; title: string }[]) {
  const known = new Map(conversations.map(item => [item.id, item]));
  const seen = new Set<string>();
  return roots.flatMap(root => {
    const id = /^(\d+)\//.exec(root)?.[1];
    const conversation = id ? known.get(id) : undefined;
    if (!conversation || seen.has(conversation.id)) return [];
    seen.add(conversation.id);
    return [conversation];
  });
}
