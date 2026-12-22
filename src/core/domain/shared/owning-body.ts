/** A place in a source: a 1-based line and a 0-based column, counted as the parser that placed it counts them. */
export interface SourcePosition {
  line: number;
  column: number;
}

/** The span of a declaration, its end exclusive. */
export interface SourceSpan {
  start: SourcePosition;
  end: SourcePosition;
}

export function comparePositions(a: SourcePosition, b: SourcePosition): number {
  return a.line - b.line || a.column - b.column;
}

/** Whether `at` lies inside `span`, from its start up to, and not including, its end. */
export function containsPosition(span: SourceSpan, at: SourcePosition): boolean {
  return comparePositions(span.start, at) <= 0 && comparePositions(at, span.end) < 0;
}

/**
 * The body a place belongs to: the innermost of `bodies` whose span contains it, so a place inside a nested declaration
 * belongs to that declaration and never to one around it or beside it. Declarations nest, so the innermost is the one
 * that starts last, and of two that start together the one that ends first.
 */
export function owningBody<T extends SourceSpan>(bodies: readonly T[], at: SourcePosition): T | undefined {
  let owner: T | undefined;
  for (const body of bodies) {
    if (!containsPosition(body, at)) continue;
    if (owner === undefined || comparePositions(body.start, owner.start) > 0 || (comparePositions(body.start, owner.start) === 0 && comparePositions(body.end, owner.end) < 0)) owner = body;
  }
  return owner;
}

/** The exact source span transported by an indexed declaration. */
export function declarationSpan(declaration: { startLine: number; startColumn: number; endLine: number; endColumn: number }): SourceSpan {
  return { start: { line: declaration.startLine, column: declaration.startColumn }, end: { line: declaration.endLine, column: declaration.endColumn } };
}

/** Whether a place inside the declaration of a value stands outside every function value written in it: it runs when the value is built, never when the value is called. */
export function buildsValue(declaration: SourceSpan, values: readonly SourceSpan[], at: SourcePosition): boolean {
  return containsPosition(declaration, at) && !values.some((value) => containsPosition(declaration, value.start) && containsPosition(value, at));
}

/**
 * Whether a place inside a body runs when the body does: no function value stands between them. A value containing the
 * whole body is that body or its ancestor, and `run` are the values a run of the body runs itself, as a call of a
 * property that holds a function runs that function.
 */
export function executesInBody(body: SourceSpan, values: readonly SourceSpan[], at: SourcePosition, run: readonly SourceSpan[] = []): boolean {
  const isRun = (value: SourceSpan): boolean => run.some(({ start, end }) => comparePositions(start, value.start) === 0 && comparePositions(end, value.end) === 0);
  return !values.some((value) => containsPosition(value, at) && !(containsPosition(value, body.start) && comparePositions(body.end, value.end) <= 0) && !isRun(value));
}
