import { useEffect, useState } from "react";
import { Check, Copy, Download, X } from "lucide-react";
import { useLang } from "../lib/i18n.tsx";

export interface LightboxImage {
  url: string;
  alt: string;
}

const SUPPORTED_DATA_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i;

export function decodeImageDataUrlToBlob(url: string): Blob | null {
  const match = SUPPORTED_DATA_URL_RE.exec(url);
  if (!match) return null;
  const rawMime = match[1]!.toLowerCase();
  const mime = rawMime === "image/jpg" ? "image/jpeg" : rawMime;
  const binary = atob(match[2]!.replace(/\s+/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

export async function imageDataUrlToPngBlob(url: string): Promise<Blob> {
  const rawBlob = decodeImageDataUrlToBlob(url);
  if (!rawBlob) {
    throw new Error("Unsupported image data URL");
  }
  if (rawBlob.type === "image/png") {
    return rawBlob;
  }
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("Image decode failed"));
    el.src = url;
  });
  const canvas = document.createElement("canvas");
  canvas.width = img.naturalWidth || img.width;
  canvas.height = img.naturalHeight || img.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas unavailable");
  ctx.drawImage(img, 0, 0);
  const converted = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  if (!converted) throw new Error("PNG conversion failed");
  return converted;
}

async function copyImageDataUrl(url: string): Promise<void> {
  if (typeof navigator === "undefined" || !navigator.clipboard?.write || typeof ClipboardItem === "undefined") {
    throw new Error("Clipboard image API unavailable");
  }
  const pngBlob = await imageDataUrlToPngBlob(url);
  await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
}

function downloadImage(url: string, alt: string) {
  const mimeMatch = /^data:image\/([a-z0-9+.-]+);/i.exec(url);
  const rawExt = (mimeMatch?.[1] ?? "png").toLowerCase().replace("jpeg", "jpg");
  const cleanName = (alt || "image").replace(/[\\/:*?"<>|]+/g, "_").trim() || "image";
  const filename = /\.(?:png|jpg|jpeg|webp|gif)$/i.test(cleanName) ? cleanName : `${cleanName}.${rawExt}`;
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export function ImageLightbox({
  image,
  onClose,
}: {
  image: LightboxImage;
  onClose: () => void;
}) {
  const lang = useLang();
  const isEn = lang === "en";
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const handleCopy = async () => {
    setCopyError(null);
    try {
      await copyImageDataUrl(image.url);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
      setCopyError(isEn ? "Copy failed — right-click the image to copy" : "复制失败，请右键图片复制");
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      data-image-lightbox
      onClick={onClose}
      className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-3 bg-black/70 p-6 backdrop-blur-xs"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="flex items-center gap-2 rounded-full border border-white/15 bg-black/75 px-3 py-1.5 text-[12px] text-white shadow-lg"
      >
        <button
          type="button"
          data-lightbox-copy
          onClick={() => void handleCopy()}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 transition hover:bg-white/15"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
          <span>{copied ? (isEn ? "Copied" : "已复制") : (isEn ? "Copy image" : "复制图片")}</span>
        </button>
        <button
          type="button"
          data-lightbox-save
          onClick={() => downloadImage(image.url, image.alt)}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-full px-2.5 py-1 transition hover:bg-white/15"
        >
          <Download className="h-3.5 w-3.5" />
          <span>{isEn ? "Save" : "保存图片"}</span>
        </button>
        <button
          type="button"
          data-lightbox-close
          onClick={onClose}
          title={isEn ? "Close (Esc)" : "关闭 (Esc)"}
          className="inline-flex cursor-pointer items-center rounded-full p-1 transition hover:bg-white/15"
        >
          <X className="h-4 w-4" />
        </button>
      </div>
      {copyError && (
        <div
          role="alert"
          data-lightbox-error
          onClick={(e) => e.stopPropagation()}
          className="rounded-lg bg-red-950/90 px-3 py-1 text-[12px] text-red-100 shadow"
        >
          {copyError}
        </div>
      )}
      <img
        src={image.url}
        alt={image.alt}
        onClick={(e) => e.stopPropagation()}
        className="max-h-[82vh] max-w-[88vw] rounded-xl shadow-2xl"
      />
    </div>
  );
}
