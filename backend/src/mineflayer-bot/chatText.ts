type ChatMessage = { json?: unknown; toString(): string };

/** Gradient prefixes can nest the actual message beyond the library's
 * eight-level text limit. Flatten literal components without recursion while
 * leaving translations and other dynamic components to the normal renderer. */
export function chatText(message: ChatMessage): string {
  if (message.json === undefined) return message.toString();
  const pending: unknown[] = [message.json];
  const parts: string[] = [];
  let length = 0, visited = 0;
  while (pending.length && length < 4096 && visited++ < 16_384) {
    const value = pending.pop();
    if (typeof value === "string" || typeof value === "number") {
      const part = String(value);
      parts.push(part); length += part.length;
    } else if (Array.isArray(value)) {
      for (let index = value.length - 1; index >= 0; index--) pending.push(value[index]);
    } else if (value && typeof value === "object") {
      const component = value as Record<string, unknown>;
      if (["translate", "selector", "keybind", "score", "nbt"].some(key => key in component)) return message.toString();
      if (Array.isArray(component.extra)) {
        for (let index = component.extra.length - 1; index >= 0; index--) pending.push(component.extra[index]);
      }
      if (typeof component.text === "string" || typeof component.text === "number") pending.push(component.text);
    }
  }
  return parts.join("").replace(/§[0-9a-z]/gi, "").replace(/§/g, "").replace(/\0/g, "").slice(0, 4096);
}
