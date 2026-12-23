import type { CallToolResult } from "@modelcontextprotocol/server";

declare const structured: unique symbol;
/** Text a tool returns: its only line breaks are the ones between its lines, since every value was written through `lineOf`. */
export type ReplyText = string & { readonly [structured]: true };

/** The characters that end a line, are not printed, or reorder the ones around them: C0, DEL, C1, U+2028, U+2029 and the bidirectional controls. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;
const NAMED: Readonly<Record<string, string>> = { "\n": "\\n", "\r": "\\r", "\t": "\\t" };

/** One line that states `text`: a control character, which a value from a repository can hold, is written as its escape. */
export const lineOf = (text: string): ReplyText => text.replace(CONTROL, (control) => NAMED[control] ?? `\\u${control.charCodeAt(0).toString(16).padStart(4, "0")}`) as ReplyText;

export const joinLines = (lines: readonly ReplyText[]): ReplyText => lines.join("\n") as ReplyText;

/** The content of a tool result; no other module builds one, so no text reaches a client unescaped. */
export const textContent = (text: ReplyText): CallToolResult["content"] => [{ type: "text", text }];

export const plural = (count: number, noun: string): string => `${count} ${noun}${count === 1 ? "" : "s"}`;
