import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";

const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export interface PreparedPromptFiles {
	images: ImageContent[];
	textFilePaths: string[];
}

export function detectImageMimeType(buf: Buffer): string | undefined {
	if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
		return "image/png";
	}
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
		return "image/jpeg";
	}
	if (
		buf.length >= 6 &&
		buf[0] === 0x47 &&
		buf[1] === 0x49 &&
		buf[2] === 0x46 &&
		buf[3] === 0x38 &&
		(buf[4] === 0x37 || buf[4] === 0x39) &&
		buf[5] === 0x61
	) {
		return "image/gif";
	}
	if (
		buf.length >= 12 &&
		buf[0] === 0x52 &&
		buf[1] === 0x49 &&
		buf[2] === 0x46 &&
		buf[3] === 0x46 &&
		buf[8] === 0x57 &&
		buf[9] === 0x45 &&
		buf[10] === 0x42 &&
		buf[11] === 0x50
	) {
		return "image/webp";
	}
	return undefined;
}

/**
 * RPC mode rejects CLI `@file` arguments, so handle `files` explicitly:
 * - Supported images (PNG/JPEG/GIF/WebP up to 10 MiB) attach via RPC `prompt.images`.
 * - All other files pass as verified absolute paths in the prompt text.
 */
export function preparePromptFiles(files: readonly string[], cwd: string): PreparedPromptFiles {
	const images: ImageContent[] = [];
	const textFilePaths: string[] = [];

	for (const rawPath of files) {
		const resolved = resolve(cwd, rawPath);
		if (!existsSync(resolved)) {
			throw new Error(`File not found: ${resolved}`);
		}
		const stat = statSync(resolved);
		if (stat.isDirectory()) {
			textFilePaths.push(resolved);
			continue;
		}
		if (stat.size <= MAX_IMAGE_BYTES && stat.size >= 12) {
			const buf = readFileSync(resolved);
			const mimeType = detectImageMimeType(buf);
			if (mimeType) {
				images.push({
					type: "image",
					data: buf.toString("base64"),
					mimeType,
				});
				continue;
			}
		}
		textFilePaths.push(resolved);
	}

	return { images, textFilePaths };
}

export function buildInitialPrompt(prompt: string | undefined, textFilePaths: readonly string[]): string {
	const sections: string[] = [];
	if (textFilePaths.length > 0) {
		sections.push(
			[
				"Files provided for this task (read them directly as needed):",
				...textFilePaths.map((p) => `- ${p}`),
			].join("\n"),
		);
	}
	if (prompt && prompt.trim().length > 0) {
		sections.push(prompt.trim());
	}
	return sections.join("\n\n") || "Inspect the attached image(s) and respond.";
}
