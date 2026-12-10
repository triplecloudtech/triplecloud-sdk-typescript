// Fails when `proto/` or `test-vectors/` differ from the Rust SDK's at the pinned commit.
//
// The pin is `triplecloud.vendored` in `package.json`. The trees are compared file by file, byte
// for byte, in both directions, so a file added or removed on either side fails too.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

interface VendoredPin {
  readonly repository: string;
  readonly commit: string;
  readonly paths: readonly string[];
}

const ROOT = join(import.meta.dirname, "..");

function readPin(): VendoredPin {
  const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf-8")) as {
    triplecloud: { vendored: VendoredPin };
  };
  return manifest.triplecloud.vendored;
}

/** The files under `paths` of `root`, keyed by their path from `root`. */
function readFiles(root: string, paths: readonly string[]): Map<string, Buffer> {
  const contentByPath = new Map<string, Buffer>();
  for (const path of paths) {
    const entries = readdirSync(join(root, path), { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        const file = join(entry.parentPath, entry.name);
        contentByPath.set(relative(root, file).split("\\").join("/"), readFileSync(file));
      }
    }
  }
  return contentByPath;
}

async function fetchUpstreamFiles(pin: VendoredPin): Promise<Map<string, Buffer>> {
  const url = `https://codeload.github.com/${pin.repository}/tar.gz/${pin.commit}`;
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`);
  }
  const directory = mkdtempSync(join(tmpdir(), "vendored-"));
  try {
    const archive = join(directory, "upstream.tar.gz");
    writeFileSync(archive, Buffer.from(await response.arrayBuffer()));
    // Every member sits under one top directory named after the repository and commit.
    execFileSync("tar", ["-xzf", archive, "-C", directory, "--strip-components=1"]);
    const presentPaths = pin.paths.filter((path) => readdirSync(directory).includes(path));
    return readFiles(directory, presentPaths);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const pin = readPin();
  const upstream = await fetchUpstreamFiles(pin);
  const local = readFiles(ROOT, pin.paths);
  const label = `${pin.repository}@${pin.commit}`;
  if (upstream.size === 0) {
    console.log(`${label} holds none of ${pin.paths.join(", ")}`);
    return 1;
  }
  const differences = [...new Set([...upstream.keys(), ...local.keys()])]
    .filter((path) => {
      const upstreamFile = upstream.get(path);
      const localFile = local.get(path);
      return (
        upstreamFile === undefined || localFile === undefined || !upstreamFile.equals(localFile)
      );
    })
    .sort();
  for (const path of differences) {
    if (!local.has(path)) {
      console.log(`${path}: missing here`);
    } else if (!upstream.has(path)) {
      console.log(`${path}: not upstream`);
    } else {
      console.log(`${path}: differs`);
    }
  }
  if (differences.length > 0) {
    console.log(`${differences.length} vendored files do not match ${label}`);
    return 1;
  }
  console.log(`${local.size} vendored files match ${label}`);
  return 0;
}

process.exitCode = await main();
