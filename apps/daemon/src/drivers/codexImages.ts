import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { MAX_IMAGE_BYTES } from "../attachments.ts";
import { codexHome } from "../codex-home.ts";
import type { DriverEvent } from "./types.ts";

const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const threadPattern = new RegExp("^" + uuid + "$", "i");
const outputPattern = new RegExp("^exec-" + uuid + "\\.png$", "i");
const limit = 8;

export function isImageItem(item: Record<string, unknown>) {
  return item.type === "imageGeneration" || item.type === "image_generation" ||
    ((item.type === "extension" || item.type === "Extension") && item.kind === "image_gen.generation");
}

// Some versions of exec --json only send agent text. Look exclusively in this
// thread's generated output, never open a path supplied in a reply or tool call.
function localImages(thread: string, since: number, ids?: Set<string>) {
  const images = new Map<string, string | null>();
  if (!threadPattern.test(thread)) return images;
  try {
    const root = join(realpathSync(codexHome()), "generated_images");
    const dir = join(root, thread);
    if (lstatSync(root).isSymbolicLink() || lstatSync(dir).isSymbolicLink() || realpathSync(dir) !== resolve(dir)) return images;
    const files = [];
    for (const name of readdirSync(dir)) {
      if (!outputPattern.test(name)) continue;
      const id = name.slice(0, -4);
      if (ids && !ids.has(id)) continue;
      const file = join(dir, name);
      const stat = lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1 || stat.birthtimeMs < since || stat.mtimeMs < since ||
          realpathSync(file) !== file) continue;
      files.push({ id, file, time: stat.birthtimeMs, size: stat.size });
    }
    for (const entry of files.sort((a, b) => a.time - b.time).slice(0, limit + 1)) {
      images.set(entry.id, images.size < limit && entry.size <= MAX_IMAGE_BYTES
        ? readFileSync(entry.file).toString("base64") : null);
    }
  } catch { /* Missing session folder is normal for a text-only turn. */ }
  return images;
}

export class CodexImages {
  private started = Date.now();
  private outputs = new Map<string, string | null>();
  private sawItem = false;

  record(item: Record<string, unknown>, completed = true) {
    this.sawItem = true;
    if (!completed || item.status !== "completed" || item.failure || typeof item.id !== "string" || !item.id) return;
    if (this.outputs.has(item.id) || this.outputs.size > limit) return;
    const data = item.result;
    this.outputs.set(item.id, this.outputs.size < limit && typeof data === "string" && data &&
      data.length <= 4 * Math.ceil(MAX_IMAGE_BYTES / 3) ? data : null);
  }

  finish(thread: string, source: "exec" | "app-server"): DriverEvent[] {
    const missing = new Set([...this.outputs].filter(([, data]) => !data).map(([id]) => id));
    if (source === "exec" && !this.sawItem) this.outputs = localImages(thread, this.started);
    else if (missing.size) {
      for (const [id, data] of localImages(thread, this.started, missing)) this.outputs.set(id, data);
    }
    const events: DriverEvent[] = [];
    for (const data of this.outputs.values()) events.push({ kind: "generated_image", data: events.length < limit ? data : null });
    this.outputs.clear();
    return events;
  }
}
