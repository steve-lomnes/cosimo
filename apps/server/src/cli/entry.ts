/**
 * Entry point of the compiled binary (`scripts/build-binary.ts`). It runs the CLI unconditionally
 * instead of relying on `import.meta.main`, which is false in the cross-compiled Windows executable:
 * that binary printed nothing and exited 0 for every command (#138). `bun src/cli/main.ts` in
 * development still uses main.ts's own `import.meta.main` check.
 */
import { main } from "./main.ts";

const code = await main(process.argv.slice(2));
process.exit(code || process.exitCode || 0);
