import type { ExternalCalls } from "../../core/domain/trace/trace-fact.ts";

const STRING = /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/gs;

/** A call as its receiver chain spells it: the texts between its argument lists, and what each list shows. */
interface Chain { texts: readonly string[]; lists: readonly string[] }

const OPENING = "([{", CLOSING = ")]}";
/** An opening parenthesis that starts an argument list: it follows a name, a type argument or another call. */
const ARGUMENTS = /(?<=[\p{ID_Continue}$>\])]\s*)\(/gu;

/** The text with its strings blanked, so what is left is code. */
const codeOf = (text: string): string => text.replace(STRING, (literal) => " ".repeat(literal.length));

/** The text on one line, its strings as they are. */
function onOneLine(text: string): string {
  const strings = text.match(STRING) ?? [];
  return text.split(STRING).map((code, index) => `${code.replace(/\s+/g, " ").replace(/ ?\. ?/g, ".")}${strings[index] ?? ""}`).join("").trim();
}

/** Where the bracket opened at `open` closes; undefined when it does not. */
function closeOf(code: string, open: number): number | undefined {
  let depth = 0;
  for (let index = open; index < code.length; index++) {
    if (OPENING.includes(code[index]!)) depth++;
    else if (CLOSING.includes(code[index]!) && --depth === 0) return index;
  }
  return undefined;
}

function argumentsOf(list: string): string[] {
  const code = codeOf(list);
  const items: string[] = [];
  let from = 0;
  for (let index = 0; index < code.length; index++) {
    if (OPENING.includes(code[index]!)) index = closeOf(code, index) ?? code.length;
    else if (code[index] === ",") { items.push(list.slice(from, index)); from = index + 1; }
  }
  return [...items, list.slice(from)];
}

/** Whether a reply shows an argument: a string with a URL or a path is written in it, and it is no code to run later. */
const isShown = (argument: string): boolean => !/\{|=>|->/.test(codeOf(argument)) && (argument.match(STRING) ?? []).some((literal) => literal.includes("/"));

function chainOf(name: string): Chain {
  const code = codeOf(name);
  const texts: string[] = [], lists: string[] = [];
  let from = 0;
  for (const { index: open } of code.matchAll(ARGUMENTS)) {
    const close = open < from ? undefined : closeOf(code, open);
    if (close === undefined) continue;
    texts.push(onOneLine(name.slice(from, open)));
    lists.push(argumentsOf(name.slice(open + 1, close)).filter(isShown).map(onOneLine).join(", "));
    from = close + 1;
  }
  return { texts: [...texts, onOneLine(name.slice(from))], lists };
}

const textOf = ({ texts, lists }: Chain): string => texts.map((text, index) => index < lists.length ? `${text}(${lists[index]})` : text).join("");

/** Whether `whole` goes on where `start` ends and shows every argument it shows. */
const continues = (whole: Chain, start: Chain): boolean =>
  whole.lists.length > start.lists.length && start.texts.every((text, index) => text === whole.texts[index]) && start.lists.every((list, index) => list === "" || list === whole.lists[index]);

/**
 * The external calls of a step with each chain of calls written once, whole: the engine records every call of
 * `a.build().get().uri()` under its own name, and each is the start of the next. A name whose group says where it comes
 * from is left out only for a chain of that group; an unnamed one for any chain of the step.
 */
export function chainsOf(groups: readonly ExternalCalls[]): { group: ExternalCalls; names: readonly string[] }[] {
  const chains = groups.map(({ names }) => names.map(chainOf));
  return groups.flatMap((group, index) => {
    const beside = group.kind === "unnamed" ? chains.flat() : chains[index]!;
    const names = [...new Set(chains[index]!.filter((start) => !beside.some((whole) => continues(whole, start))).map(textOf))];
    return names.length === 0 ? [] : [{ group, names }];
  });
}
