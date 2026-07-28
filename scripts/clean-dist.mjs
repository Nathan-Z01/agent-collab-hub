#!/usr/bin/env node

import { rm } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distributionDirectory = resolve(packageRoot, "dist");

if (dirname(distributionDirectory) !== packageRoot || basename(distributionDirectory) !== "dist") {
  throw new Error(`Refusing to remove unexpected build path: ${distributionDirectory}`);
}

await rm(distributionDirectory, { recursive: true, force: true });
