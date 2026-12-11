/**
 * Pure argument parsing for the control-plane commands. Parsing is
 * separated from execution so invalid-argument handling is unit-testable.
 */

export type ContextCommand =
  | { kind: "summary" }
  | { kind: "diff" }
  | { kind: "full" }
  | { kind: "sources" }
  | { kind: "toggle"; name: string }
  | { kind: "restore" }
  | { kind: "profile"; name: string | null }
  | { kind: "recount" }
  | { kind: "usage" };

export function parseContextArgs(args: string): ContextCommand {
  const trimmed = args.trim();
  if (trimmed.length === 0) return { kind: "summary" };
  const [sub, ...rest] = trimmed.split(/\s+/);
  switch (sub.toLowerCase()) {
    case "diff":
      return rest.length === 0 ? { kind: "diff" } : { kind: "usage" };
    case "full":
      return rest.length === 0 ? { kind: "full" } : { kind: "usage" };
    case "sources":
      return rest.length === 0 ? { kind: "sources" } : { kind: "usage" };
    case "toggle":
      return rest.length > 0 ? { kind: "toggle", name: rest.join(" ") } : { kind: "usage" };
    case "restore":
      return rest.length === 0 ? { kind: "restore" } : { kind: "usage" };
    case "profile":
      if (rest.length === 0) return { kind: "profile", name: null };
      return rest.length === 1 ? { kind: "profile", name: rest[0] } : { kind: "usage" };
    case "recount":
      return rest.length === 0 ? { kind: "recount" } : { kind: "usage" };
    default:
      return { kind: "usage" };
  }
}

export type ScratchpadCommand =
  | { kind: "show" }
  | { kind: "add"; text: string }
  | { kind: "remove"; id: string }
  | { kind: "clear"; force: boolean }
  | { kind: "usage" };

export function parseScratchpadArgs(args: string): ScratchpadCommand {
  const trimmed = args.trim();
  if (trimmed.length === 0) return { kind: "show" };
  const [sub, ...rest] = trimmed.split(/\s+/);
  switch (sub.toLowerCase()) {
    case "add": {
      const text = trimmed.slice(sub.length).trim();
      return text.length > 0 ? { kind: "add", text } : { kind: "usage" };
    }
    case "remove":
      return rest.length === 1 ? { kind: "remove", id: rest[0] } : { kind: "usage" };
    case "clear":
      if (rest.length === 0) return { kind: "clear", force: false };
      if (rest.length === 1 && rest[0].toLowerCase() === "force") return { kind: "clear", force: true };
      return { kind: "usage" };
    default:
      return { kind: "usage" };
  }
}

export type TaskCommand =
  | { kind: "add"; text: string }
  | { kind: "clear" }
  | { kind: "usage" };

export function parseTaskArgs(args: string): TaskCommand {
  const trimmed = args.trim();
  if (/^clear$/i.test(trimmed)) return { kind: "clear" };
  const match = /^add\s+([\s\S]+)$/i.exec(trimmed);
  return match && match[1].trim()
    ? { kind: "add", text: match[1].trim() }
    : { kind: "usage" };
}
