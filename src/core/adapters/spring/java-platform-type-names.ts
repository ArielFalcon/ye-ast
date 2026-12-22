/** Public top-level names in the Java SE 8, 11, 17, 21 and 25 package summaries.
 * The union excludes collisions; an unlisted package remains unknown, never empty.
 * Sources: https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/lang/package-summary.html
 * and https://docs.oracle.com/en/java/javase/25/docs/api/java.base/java/util/package-summary.html
 */
export const PLATFORM_TYPE_NAMES: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["java.lang", new Set("AbstractMethodError Appendable ArithmeticException ArrayIndexOutOfBoundsException ArrayStoreException AssertionError AutoCloseable Boolean BootstrapMethodError Byte CharSequence Character Class ClassCastException ClassCircularityError ClassFormatError ClassLoader ClassNotFoundException ClassValue CloneNotSupportedException Cloneable Comparable Compiler Deprecated Double Enum EnumConstantNotPresentException Error Exception ExceptionInInitializerError Float FunctionalInterface IO IllegalAccessError IllegalAccessException IllegalArgumentException IllegalCallerException IllegalMonitorStateException IllegalStateException IllegalThreadStateException IncompatibleClassChangeError IndexOutOfBoundsException InheritableThreadLocal InstantiationError InstantiationException Integer InternalError InterruptedException Iterable LayerInstantiationException LinkageError Long MatchException Math Module ModuleLayer NegativeArraySizeException NoClassDefFoundError NoSuchFieldError NoSuchFieldException NoSuchMethodError NoSuchMethodException NullPointerException Number NumberFormatException Object OutOfMemoryError Override Package Process ProcessBuilder ProcessHandle Readable Record ReflectiveOperationException Runnable Runtime RuntimeException RuntimePermission SafeVarargs ScopedValue SecurityException SecurityManager Short StableValue StackOverflowError StackTraceElement StackWalker StrictMath String StringBuffer StringBuilder StringIndexOutOfBoundsException StringTemplate SuppressWarnings System Thread ThreadDeath ThreadGroup ThreadLocal Throwable TypeNotPresentException UnknownError UnsatisfiedLinkError UnsupportedClassVersionError UnsupportedOperationException VerifyError VirtualMachineError Void WrongThreadException".split(" "))],
  ["java.util", new Set("AbstractCollection AbstractList AbstractMap AbstractQueue AbstractSequentialList AbstractSet ArrayDeque ArrayList Arrays Base64 BitSet Calendar Collection Collections Comparator ConcurrentModificationException Currency Date Deque Dictionary DoubleSummaryStatistics DuplicateFormatFlagsException EmptyStackException EnumMap EnumSet Enumeration EventListener EventListenerProxy EventObject FormatFlagsConversionMismatchException FormatProcessor Formattable FormattableFlags Formatter FormatterClosedException GregorianCalendar HashMap HashSet Hashtable HexFormat IdentityHashMap IllegalFormatCodePointException IllegalFormatConversionException IllegalFormatException IllegalFormatFlagsException IllegalFormatPrecisionException IllegalFormatWidthException IllformedLocaleException InputMismatchException IntSummaryStatistics InvalidPropertiesFormatException Iterator LinkedHashMap LinkedHashSet LinkedList List ListIterator ListResourceBundle Locale LongSummaryStatistics Map MissingFormatArgumentException MissingFormatWidthException MissingResourceException NavigableMap NavigableSet NoSuchElementException Objects Observable Observer Optional OptionalDouble OptionalInt OptionalLong PrimitiveIterator PriorityQueue Properties PropertyPermission PropertyResourceBundle Queue Random RandomAccess ResourceBundle Scanner SequencedCollection SequencedMap SequencedSet ServiceConfigurationError ServiceLoader Set SimpleTimeZone SortedMap SortedSet Spliterator Spliterators SplittableRandom Stack StringJoiner StringTokenizer TimeZone Timer TimerTask TooManyListenersException TreeMap TreeSet UUID UnknownFormatConversionException UnknownFormatFlagsException Vector WeakHashMap".split(" "))],
]);

/** Names of `PLATFORM_TYPE_NAMES` that at least one Java SE release from 8 to 25 does not declare, read from the `lib/ct.sym` of JDK 25. */
const RELEASE_DEPENDENT_NAMES: ReadonlySet<string> = new Set([
  ..."Compiler IO IllegalCallerException LayerInstantiationException MatchException Module ModuleLayer ProcessHandle Record ScopedValue StableValue StackWalker StringTemplate WrongThreadException".split(" ").map((name) => `java.lang.${name}`),
  ..."FormatProcessor HexFormat SequencedCollection SequencedMap SequencedSet".split(" ").map((name) => `java.util.${name}`),
]);

/** The classes of `PLATFORM_TYPE_NAMES` that every Java SE release from 8 to 25 declares final, read from the `lib/ct.sym` of JDK 25. */
const FINAL_NAMES: ReadonlySet<string> = new Set([
  ..."Boolean Byte Character Class Double Float Integer Long Math ProcessBuilder RuntimePermission Short StackTraceElement StrictMath String StringBuffer StringBuilder System Void".split(" ").map((name) => `java.lang.${name}`),
  ..."Currency Formatter Locale Objects Optional OptionalDouble OptionalInt OptionalLong PropertyPermission Scanner ServiceLoader Spliterators SplittableRandom StringJoiner UUID".split(" ").map((name) => `java.util.${name}`),
]);

/** Whether the platform type is a class nothing extends in any release from 8 to 25; `false` where that is not known without a declared JDK. */
export function everyReleaseFinal(fqn: string): boolean {
  return FINAL_NAMES.has(fqn);
}

/** Whether every release from 8 to 25 declares the listed platform type, so no other package a compiling file imports on demand offers its simple name. */
export function everyReleaseDeclares(fqn: string): boolean {
  const dot = fqn.lastIndexOf(".");
  return PLATFORM_TYPE_NAMES.get(fqn.slice(0, dot))?.has(fqn.slice(dot + 1)) === true && !RELEASE_DEPENDENT_NAMES.has(fqn);
}
