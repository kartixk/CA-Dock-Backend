import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import boundaries from "eslint-plugin-boundaries";
import tseslint from "typescript-eslint";

const shared = { element: { type: "shared" } };
const anyModule = { element: { type: "module" } };

// Module rules from PLAN/ARCH.md section 5: a module imports only itself, lib/, middleware/,
// config/ and another module's index.ts. Checked by src/tests/boundaries.test.ts.
export default defineConfig([
  globalIgnores(["dist/**"]),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    files: ["src/**/*.ts"],
    plugins: { boundaries },
    settings: {
      // Needed so that "./x.js" imports resolve to x.ts; unresolved imports are not checked.
      "import/resolver": { typescript: { project: "./tsconfig.json" } },
      "boundaries/include": ["src/**/*.ts"],
      "boundaries/elements": [
        { type: "module", pattern: "src/modules/*", capture: ["name"] },
        { type: "shared", pattern: "src/{lib,middleware,config}" },
      ],
    },
    rules: {
      "boundaries/dependencies": [
        "error",
        {
          default: "allow",
          policies: [
            {
              from: shared,
              disallow: { to: anyModule },
              message: "lib, middleware and config must not import modules.",
            },
            {
              from: anyModule,
              disallow: { to: { element: { type: "module", fileInternalPath: "!index.ts" } } },
              message: "Import another module only through its index.ts.",
            },
            {
              from: anyModule,
              allow: {
                to: {
                  element: { type: "module", captured: { name: "{{from.element.captured.name}}" } },
                },
              },
            },
          ],
        },
      ],
    },
  },
  {
    // Modules must reach tenant data through forFirm(ctx). The few that run before a firm is
    // known (login, invites, public upload, platform) disable this on the line, with a reason.
    files: ["src/modules/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "@prisma/client", importNames: ["PrismaClient"], message: "Use lib/db.ts." },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: "MemberExpression[property.name='system']",
          message: "Unscoped database access. Use forFirm(ctx).",
        },
      ],
    },
  },
]);
