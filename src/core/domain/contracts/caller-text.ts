import { isJavaSource } from "../languages/java.ts";
import { isUncoveredJvmSource } from "../languages/path-class.ts";

const INSTALLED_PACKAGES = /(^|\/)node_modules\//;
/** Data, styles, prose and media: formats that hold no code a JavaScript engine runs. */
const NO_CODE = /\.(json|ya?ml|toml|xml|properties|sql|csv|lock|css|s[ac]ss|less|md|txt|png|jpe?g|gif|ico|webp|avif|woff2?|ttf|otf|eot|pdf|zip|gz|jar|map)$/i;

/** Whether a file may hold a call of a TypeScript function: any text but one no JavaScript runs from, whatever language it is in. */
export function mayCallTypeScript(path: string): boolean {
  return !INSTALLED_PACKAGES.test(path) && !NO_CODE.test(path) && !isJavaSource(path) && !isUncoveredJvmSource(path);
}
