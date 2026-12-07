/**
 * Lets a check script import a Next route handler as Next serves it (#395).
 *
 * tsconfig's `@/` alias and extensionless imports resolve under Next and not
 * under Node. This changes resolution only: every byte executed is the file on
 * disk, so what runs is production code rather than a copy of it.
 */
import { existsSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const NEXT_SUBPATHS = new Set(['next/server', 'next/headers', 'next/navigation', 'next/cache']);

export function installNextRouteHooks(root) {
  registerHooks({
    resolve(specifier, context, next) {
      if (NEXT_SUBPATHS.has(specifier)) return next(`${specifier}.js`, context);
      const local = specifier.startsWith('@/')
        ? join(root, 'src', specifier.slice(2))
        : specifier.startsWith('.') && context.parentURL?.includes('/src/')
          ? resolvePath(fileURLToPath(new URL('.', context.parentURL)), specifier)
          : null;
      if (local && !/\.[a-z]+$/.test(local) && existsSync(`${local}.ts`)) {
        return next(pathToFileURL(`${local}.ts`).href, context);
      }
      return next(local ? pathToFileURL(local).href : specifier, context);
    },
  });
}

export function importSrc(root, rel) {
  return import(pathToFileURL(join(root, 'src', rel)).href);
}
