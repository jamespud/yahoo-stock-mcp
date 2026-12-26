import { constants, copyFileSync, lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

// Resolve existing parents too, including when the importer will create the target.
export function physicalPath(path: string): string {
  const absolute = resolve(path);
  if (lstatSync(absolute, { throwIfNoEntry: false })) return realpathSync(absolute);
  return join(physicalPath(dirname(absolute)), basename(absolute));
}

export function overlapsDatabase(path: string, database: string): boolean {
  return ["", "-wal", "-journal", "-shm", "-objects", "-warehouse"].some(suffix =>
    path === database + suffix || path.startsWith(database + suffix + sep));
}

function files(path: string) {
  return ["", "-wal", "-journal", "-shm"].map(suffix => {
    const stat = lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false });
    if (!stat && suffix) return null;
    if (!stat?.isFile() || stat.nlink !== 1n) throw new Error(`unsafe SQLite file or sidecar: ${path + suffix}`);
    if (suffix === "-journal" && stat.size) throw new Error("SQLite rollback journal present");
    // SQLite can create its shared memory index on read. It is not snapshot data.
    if (suffix === "-shm") return null;
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("/");
  }).join(",");
}

export function checkedDatabase(path: string): string {
  const physical = realpathSync(path);
  files(physical);
  return physical;
}

// SQLite may create -shm even on a read-only open. Only the private copy is
// given to SQLite and to importV5 (including its WAL frame/replay checks).
export async function withSourceSnapshot<T>(source: string,
  verify: (snapshot: string) => Promise<T>): Promise<T> {
  const physical = realpathSync(source);
  const before = files(physical);
  const dir = mkdtempSync(join(tmpdir(), "yahoo-v6-source-"));
  const snapshot = join(dir, basename(source));
  const assertStable = () => {
    if (realpathSync(source) !== physical || files(physical) !== before)
      throw new Error("source database or WAL changed during verification");
  };
  try {
    copyFileSync(physical, snapshot, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    if (lstatSync(physical + "-wal", { throwIfNoEntry: false }))
      copyFileSync(physical + "-wal", snapshot + "-wal", constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    assertStable();
    const result = await verify(snapshot);
    assertStable();
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
