/** The state directory: the last good bundle and the key list it verifies with. */

import { mkdir, open, readFile, rename } from "node:fs/promises";
import { join } from "node:path";

/** The file holding the last good `SignedBundle`, encoded exactly as it was verified. */
export const BUNDLE_FILE = "bundle.pb";
/** The file holding the body of the last `200` of `GET /sdk/v1/signing-keys`, as served. */
export const SIGNING_KEYS_FILE = "signing-keys.json";

/** Only one of the state directory's two files is present. */
export class IncompleteStoreError extends Error {
  override readonly name: string = "IncompleteStoreError";
}

/** A file of the state directory cannot be read; the message is the file name. */
export class UnreadableStoreError extends Error {
  override readonly name: string = "UnreadableStoreError";
}

/** The bytes of both files of a directory, undecoded. */
export interface StoredBundle {
  readonly bundle: Uint8Array;
  readonly signingKeys: Uint8Array;
}

/**
 * The state directory. Each file is written atomically (to `<name>.tmp`, synced, then renamed over
 * the target), so a reader sees a whole old file or a whole new one. The caller writes the keys
 * before the bundle, so a stored bundle's key is already stored.
 */
export class BundleStore {
  readonly #directory: string;

  /** The store in `directory`, which is created at the first write. */
  constructor(directory: string) {
    this.#directory = directory;
  }

  /**
   * Both files; `undefined` when both are absent.
   *
   * @throws IncompleteStoreError one file is absent.
   * @throws UnreadableStoreError a file cannot be read.
   */
  async load(): Promise<StoredBundle | undefined> {
    const [bundle, signingKeys] = await Promise.all([
      this.#readIfPresent(BUNDLE_FILE),
      this.#readIfPresent(SIGNING_KEYS_FILE),
    ]);
    if (bundle === undefined && signingKeys === undefined) {
      return undefined;
    }
    if (bundle === undefined || signingKeys === undefined) {
      throw new IncompleteStoreError();
    }
    return { bundle, signingKeys };
  }

  /**
   * Replace `SIGNING_KEYS_FILE` with `body`.
   *
   * @throws Error the file could not be written; the previous one stays.
   */
  async writeSigningKeys(body: Uint8Array): Promise<void> {
    await this.#writeAtomically(SIGNING_KEYS_FILE, body);
  }

  /**
   * Replace `BUNDLE_FILE` with `envelope`, the encoded `SignedBundle`.
   *
   * @throws Error the file could not be written; the previous one stays.
   */
  async writeBundle(envelope: Uint8Array): Promise<void> {
    await this.#writeAtomically(BUNDLE_FILE, envelope);
  }

  async #writeAtomically(name: string, contents: Uint8Array): Promise<void> {
    await mkdir(this.#directory, { recursive: true });
    const staging = join(this.#directory, `${name}.tmp`);
    const file = await open(staging, "w");
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(staging, join(this.#directory, name));
  }

  async #readIfPresent(name: string): Promise<Uint8Array | undefined> {
    try {
      return await readFile(join(this.#directory, name));
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") {
        return undefined;
      }
      throw new UnreadableStoreError(name, { cause: error });
    }
  }
}
