import { statSync } from "node:fs";
import { delimiter, join } from "node:path";

/** The first `bin` file in `PATH`, like `which`. */
export function findInPath(bin: string, pathVar = process.env.PATH ?? ""): string | undefined {
  for (const dir of pathVar.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, bin);
    try {
      if (statSync(candidate).isFile()) return candidate;
    } catch {
      /* not here */
    }
  }
  return undefined;
}
