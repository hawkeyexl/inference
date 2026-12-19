/**
 * Lets a plain `node` process import this repo's TypeScript sources.
 *
 * `src/` imports its siblings by their built `.js` names, so this maps a
 * relative `.js` that does not exist to the `.ts` beside it. Node only strips
 * types, and the sources use parameter properties, which need transforming;
 * Node 26 removed `--experimental-transform-types`, so this compiles each `.ts`
 * with the TypeScript the repo already builds with. Used by tests that need a
 * real parent process — one that exits, or is killed, on its own terms —
 * rather than the vitest worker.
 */
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";
import ts from "typescript";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (e) {
      if (/^\.{1,2}\//.test(specifier) && specifier.endsWith(".js")) {
        return nextResolve(specifier.replace(/\.js$/, ".ts"), context);
      }
      throw e;
    }
  },
  load(url, context, nextLoad) {
    if (!url.startsWith("file:") || !url.endsWith(".ts")) return nextLoad(url, context);
    const path = fileURLToPath(url);
    const { outputText } = ts.transpileModule(readFileSync(path, "utf8"), {
      fileName: path,
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
