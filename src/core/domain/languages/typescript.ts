import { LOCKFILE_NAMES } from "../shared/build-outputs.ts";
const SOURCE = /\.[cm]?ts$/;
const DECLARATION = /\.d\.[cm]?ts$/;
const TEST_FILE = /\.(test|spec|e2e-spec|cy)\.[cm]?ts$/;
const TEST_DIRECTORY = /(^|\/)__tests__\//;
const INSTALLED_PACKAGES = /(^|\/)node_modules\//;
const TEMPLATE = /\.html?$/;
const MODULE_CONFIG = /(^|\/)[tj]sconfig(\.[^/]+)?\.json$/;
const ANGULAR_WORKSPACE = /(^|\/)angular\.json$/;

/** A file of the snapshot the type checker reads beside its sources: a lockfile, or one of the repository's own declaration files. */
export function isTypeCheckerInput(path: string): boolean {
  if (INSTALLED_PACKAGES.test(path)) return false;
  return DECLARATION.test(path) || (LOCKFILE_NAMES as readonly string[]).includes(path.slice(path.lastIndexOf("/") + 1));
}

/** A TypeScript test: a `.test`, `.spec`, `.e2e-spec` or Cypress `.cy` module, or one under `__tests__`. */
export function isTypeScriptTestFile(path: string): boolean {
  return TEST_FILE.test(path) || TEST_DIRECTORY.test(path);
}

/** A TypeScript module an extractor parses: not a declaration file, a test, or an installed package. */
export function isTypeScriptSource(path: string): boolean {
  return isTypeScriptFile(path) && !isTypeScriptTestFile(path);
}

export function isTypeScriptFile(path: string): boolean {
  return SOURCE.test(path) && !DECLARATION.test(path) && !INSTALLED_PACKAGES.test(path);
}

/** An extension of code a specifier or a candidate path may carry, so its stem stands for every file of that name; `.json` is none, since a specifier that writes it names that one file. */
const MODULE_EXTENSION = /(\.d)?\.[cm]?[jt]sx?$/;

/** The path a relative specifier names, without a module extension: every file it could resolve to has this stem. */
export function moduleStem(path: string): string {
  return path.replace(MODULE_EXTENSION, "");
}

/** Whether `path` is a file a specifier of this stem could name: the stem with any extension, an entry under it as a directory, or an entry above it the listing does not open. */
export function couldBeNamedBy(stem: string, path: string): boolean {
  return path === stem || path.startsWith(`${stem}.`) || path.startsWith(`${stem}/`) || stem.startsWith(`${path}/`);
}

const MANIFEST = /(^|\/)package\.json$/;

/** A `package.json` at any depth outside `node_modules`: its dependencies name the framework of the project it sits in. */
export function isPackageManifest(path: string): boolean {
  return MANIFEST.test(path) && !INSTALLED_PACKAGES.test(path);
}

/** A `tsconfig` or `jsconfig` file, `extends` targets included, that tells how a module specifier resolves. */
export function isModuleConfigFile(path: string): boolean {
  return MODULE_CONFIG.test(path) && !INSTALLED_PACKAGES.test(path);
}

/** An Angular workspace file, whose `fileReplacements` swap one source for another at build time. */
export function isAngularWorkspace(path: string): boolean {
  return ANGULAR_WORKSPACE.test(path) && !INSTALLED_PACKAGES.test(path);
}

export function nxConfigurationOf(path: string): "workspace" | "project" | undefined {
  if (INSTALLED_PACKAGES.test(path)) return undefined;
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name === "nx.json" ? "workspace" : name === "project.json" ? "project" : undefined;
}

/** A template file a `templateUrl` can name, which the relation reader parses for the components a template uses. */
export function isAngularTemplate(path: string): boolean {
  return TEMPLATE.test(path) && !INSTALLED_PACKAGES.test(path);
}

/** An explicit JSON resource eligible for module resolution, excluding configuration and installed packages. */
export function isJsonModuleResource(path: string): boolean {
  return path.endsWith(".json") && !INSTALLED_PACKAGES.test(path) && !isPackageManifest(path) && !isModuleConfigFile(path);
}
