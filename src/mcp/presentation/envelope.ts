import { basename } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import type { RepositoryBinding } from "../repository-targeting.ts";
import type { SemanticQuery } from "../query-schema.ts";
import { joinLines, lineOf, textContent, type ReplyText } from "./reply-text.ts";

/** The key of the result's `_meta` that carries the result fields (mode, status, snapshot, recovery, an unknown reason). */
export const RESULT_META = "ye-ast/result";

/** A repository root a reply states: the repository and the clone read. */
export interface RepositoryRoot { repo: string; path: string }

/** What a reply is made of: lines that precede the family's text, that text, the roots the session did not name, and the closing line. */
export interface EnvelopeParts {
  lead: readonly string[];
  body: ReplyText;
  roots: readonly string[];
  closing: string;
}

/** The text of every successful reply: the lead, the family's text (which opens with its status and snapshot), the roots and one closing line. */
export function envelopeText({ lead, body, roots, closing }: EnvelopeParts): ReplyText {
  return joinLines([...lead.map(lineOf), body, ...roots.map(lineOf), lineOf(closing)]);
}

/** A successful reply: the text, and the result fields beside the sibling signals in `_meta`. */
export function delivered(text: ReplyText, fields: Record<string, unknown>, meta: Readonly<Record<string, unknown>> = {}): CallToolResult {
  return { content: textContent(text), _meta: { ...meta, [RESULT_META]: fields } };
}

/** The digits of an answer's key a reply prints: 48 bits, which two of ten thousand answers of a tool share once in five million caches. */
const KEY_DIGITS = 12;

/**
 * The closing line of a reply that wrote a folder: `answer.json` relative to the cache directory the instructions name.
 * The key is cut to its first digits and `*` stands for the rest, so a shell opens the path as it is written; the whole
 * folder is in `_meta`.
 */
export function answerPointer(folder: string): string {
  const [answers, tool, key] = folder.split(/[\\/]/).filter((segment) => segment !== "").slice(-3) as [string, string, string];
  return `answer: ${answers}/${tool}/${key.length > KEY_DIGITS ? `${key.slice(0, KEY_DIGITS)}*` : key}/answer.json`;
}

/** The repositories a request names: the clones it declares, by path and by id (the root's name when it gives none). */
export function requestedRepositories(query: SemanticQuery): readonly { id: string; path: string }[] {
  const { workspace, repos } = query.arguments as { workspace?: { repos?: readonly { path: string; id?: string }[] }; repos?: readonly { path: string; id?: string }[] };
  return [...(workspace?.repos ?? repos ?? [])].map(({ path, id }) => ({ id: id ?? basename(path), path }));
}

/**
 * The line that names the repositories neither the server instructions (every declared repository with its root) nor the
 * request placed, such as a persisted workspace member: `answer.json` holds their clones, since a reply prints no host path.
 */
export function unnamedRootLines(roots: readonly RepositoryRoot[] | undefined, declared: readonly RepositoryBinding[], query: SemanticQuery): string[] {
  const requested = requestedRepositories(query);
  const unnamed = (roots ?? []).filter(({ repo, path }) => !declared.some((binding) => binding.repoId === repo && binding.path === path) && !requested.some((named) => named.id === repo || named.path === path));
  return unnamed.length === 0 ? [] : [`repository roots of ${unnamed.map(({ repo }) => repo).join(", ")}: answer.json repositoryRoots`];
}
