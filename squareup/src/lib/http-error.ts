/**
 * An error a route turns into its own status and code, not a 500.
 *
 * Moved out of model.ts (redeye_squareup#466), unchanged, so a module that
 * scripts import directly (audit-write.ts, which Node runs with types
 * stripped, not compiled) can extend it without pulling in model.ts and its
 * extensionless imports. model.ts re-exports it, so `import { HttpError }
 * from '@/lib/model'` keeps working everywhere.
 *
 * Fields are declared and assigned rather than written as constructor
 * parameter properties. Parameter properties are valid TypeScript and tsc
 * compiles them fine, but the scripts import files like this one directly
 * and Node STRIPS types rather than compiling them, and strip-only mode
 * cannot do them: it throws ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX at import time.
 * That took the hourly claim reaper down for four hours (SQ-809) while
 * `tsc --noEmit` stayed green. scripts/strip-mode-check.mjs guards this now,
 * using Node's own stripper.
 */
export class HttpError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}
