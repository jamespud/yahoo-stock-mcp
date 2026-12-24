import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

export async function backup(root: string, target: string): Promise<string> {
  const sourceRoot = resolve(root);
  const dest = resolve(target);
  mkdirSync(dest, { recursive: true });
  const files: string[] = [];
  for (const item of readdirSync(sourceRoot, { recursive: true })) {
    const path = join(sourceRoot, String(item));
    const relative = join(String(item));
    files.push(relative);
    copyFileSync(path, join(dest, relative));
  }
  const digest = createHash("sha256").update(files.join("\n")).digest("hex");
  writeFileSync(join(dest, "manifest.json"), JSON.stringify({ digest, files }, null, 2));
  return digest;
}

export async function restore(backupDir: string, target: string): Promise<void> {
  const src = resolve(backupDir);
  const dst = resolve(target);
  const manifest = JSON.parse(readFileSync(join(src, "manifest.json"), "utf8"));
  if (existsSync(dst)) rmSync(dst, { recursive: true, force: true });
  mkdirSync(dst, { recursive: true });
  for (const file of manifest.files) copyFileSync(join(src, file), join(dst, file));
}

export async function sweep(root: string, nowMs: number): Promise<string[]> {
  const rootPath = resolve(root);
  const removed: string[] = [];
  for (const name of readdirSync(rootPath)) {
    const path = join(rootPath, String(name));
    if (name.endsWith(".tmp")) removed.push(path);
  }
  return removed;
}
