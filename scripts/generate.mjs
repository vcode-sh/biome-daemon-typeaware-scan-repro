#!/usr/bin/env node
/**
 * Generates a synthetic npm-workspaces monorepo that mirrors the structure
 * where the Biome daemon's TypeAware project scan fails to converge
 * (biomejs/biome#11520):
 *
 * - `packages/pkg-<i>` workspace packages, installed as
 *   `node_modules/@repro/pkg-<i>` symlinks by `npm install`.
 * - Each package has a barrel `src/index.ts` re-exporting its modules.
 * - Each module imports several sibling packages BY NAME (through the
 *   node_modules symlink), including guaranteed package-level cycles.
 *
 * The same source file is therefore reachable under two path identities
 * (its real path and its node_modules symlink path), exactly like any
 * bun/npm/pnpm workspaces monorepo.
 *
 * Usage: node scripts/generate.mjs [packages] [modulesPerPackage] [importsPerModule]
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const PACKAGES = Number(process.argv[2] ?? 40);
const MODULES = Number(process.argv[3] ?? 25);
const IMPORTS = Number(process.argv[4] ?? 5);
const EXTERNALS = Number(process.argv[5] ?? 50);
const EXTERNAL_IMPORTS = Number(process.argv[6] ?? 8);

const root = new URL("..", import.meta.url).pathname;
const packagesDir = join(root, "packages");
const vendorDir = join(root, "vendor");

rmSync(packagesDir, { recursive: true, force: true });
rmSync(vendorDir, { recursive: true, force: true });

// "External" dependencies, installed into node_modules via file: specifiers.
// They arrive in the daemon's index during the dependency-scan phase, after
// the project tree walk - the ordering that triggers dependent re-resolution.
for (let e = 0; e < EXTERNALS; e++) {
  const extDir = join(vendorDir, `ext-${e}`);
  mkdirSync(join(extDir, "src"), { recursive: true });
  writeFileSync(
    join(extDir, "package.json"),
    JSON.stringify(
      { name: `ext-${e}`, version: "1.0.0", main: "src/index.ts", types: "src/index.ts" },
      null,
      2,
    ) + "\n",
  );
  writeFileSync(
    join(extDir, "src", "index.ts"),
    `export interface Ext${e}Shape {\n  id: number;\n  tag: string;\n}\n\nexport function ext${e}(input: Ext${e}Shape): number {\n  return input.id + ${e};\n}\n\nexport const EXT_${e} = ${e};\n`,
  );
}

for (let p = 0; p < PACKAGES; p++) {
  const pkgDir = join(packagesDir, `pkg-${p}`);
  mkdirSync(join(pkgDir, "src"), { recursive: true });

  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify(
      {
        name: `@repro/pkg-${p}`,
        version: "1.0.0",
        main: "src/index.ts",
        types: "src/index.ts",
      },
      null,
      2,
    ) + "\n",
  );

  for (let m = 0; m < MODULES; m++) {
    // Deterministic sibling picks; (p+1) and (p-1) guarantee package-level
    // cycles: pkg-p imports pkg-p+1 and pkg-p+1 imports pkg-p.
    const targets = new Set();
    targets.add((p + 1) % PACKAGES);
    targets.add((p + PACKAGES - 1) % PACKAGES);
    for (let k = 0; targets.size < IMPORTS && k < PACKAGES; k++) {
      targets.add((p * 7 + m * 3 + k) % PACKAGES);
    }
    targets.delete(p);

    const workspaceImports = [...targets]
      .map((t, i) => `import * as dep${i} from "@repro/pkg-${t}";`)
      .join("\n");
    const extTargets = Array.from(
      { length: EXTERNAL_IMPORTS },
      (_, k) => (p * 13 + m * 7 + k * 3) % EXTERNALS,
    );
    const extImports = [...new Set(extTargets)]
      .map((e) => `import { ext${e}, EXT_${e} } from "ext-${e}";`)
      .join("\n");
    const extCalls = [...new Set(extTargets)]
      .map((e) => `ext${e}({ id: EXT_${e}, tag: "m" })`)
      .join(" + ");
    const refs = [...targets].map((_, i) => `dep${i}`).join(", ");
    // Mutually recursive generic types across the package cycle: every
    // module's Chain type references the Chain types of the packages it
    // imports, which (via the guaranteed cycles) eventually reference this
    // one back. Type inference has to iterate across package boundaries.
    const typeImports = [...targets]
      .map((t) => `import type { Chain_${t}_0 } from "@repro/pkg-${t}";`)
      .join("\n");
    const nextUnion = [...targets].map((t) => `Chain_${t}_0<T>`).join(" | ");
    writeFileSync(
      join(pkgDir, "src", `module-${m}.ts`),
      `${workspaceImports}
${typeImports}
${extImports}

export type Chain_${p}_${m}<T = number> = {
  value: T;
  depth: number;
  next?: ${nextUnion};
};

export const value_${p}_${m} = ${p * 1000 + m};

export function make_${p}_${m}(): Chain_${p}_${m} {
  return { value: value_${p}_${m}, depth: 0 };
}

export function fn_${p}_${m}(): number {
  return [${refs}].length + value_${p}_${m} + ${extCalls};
}
`,
    );
  }

  writeFileSync(
    join(pkgDir, "src", "index.ts"),
    Array.from({ length: MODULES }, (_, m) => `export * from "./module-${m}";`).join(
      "\n",
    ) + "\n",
  );
}

// Register the vendored "external" packages as file: dependencies so the
// package manager installs them into node_modules.
const pkgJsonPath = join(root, "package.json");
const pkgJson = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
pkgJson.dependencies = Object.fromEntries(
  Array.from({ length: EXTERNALS }, (_, e) => [`ext-${e}`, `file:vendor/ext-${e}`]),
);
writeFileSync(pkgJsonPath, JSON.stringify(pkgJson, null, 2) + "\n");

console.log(
  `Generated ${PACKAGES} workspace packages x ${MODULES} modules ` +
    `(${PACKAGES * (MODULES + 1)} files) + ${EXTERNALS} vendored external packages, ` +
    `~${PACKAGES * MODULES * IMPORTS} workspace imports and ~${PACKAGES * MODULES * EXTERNAL_IMPORTS} external imports.`,
);
console.log("Run your package manager's install to create the node_modules links.");
