export interface TextPart {
  type: 'text';
  text: string;
}

/** An image, given either as a URL or as base64 data with its MIME type. */
export type ImagePart =
  | { type: 'image'; url: string; data?: undefined; mimeType?: undefined }
  | { type: 'image'; data: string; mimeType: string; url?: undefined };

export interface FilePart {
  type: 'file';
  /** Base64-encoded file contents. */
  data: string;
  mimeType: string;
  filename?: string;
}

/** Model reasoning. Returned by providers; never sent back to them. */
export interface ThinkingPart {
  type: 'thinking';
  text: string;
  signature?: string;
}

export type ContentPart = TextPart | ImagePart | FilePart | ThinkingPart;

export const ContentPart = {
  text(text: string): TextPart {
    return { type: 'text', text };
  },
  imageUrl(url: string): ImagePart {
    return { type: 'image', url };
  },
  imageData(data: string, mimeType: string): ImagePart {
    return { type: 'image', data, mimeType };
  },
  file(data: string, mimeType: string, filename?: string): FilePart {
    return { type: 'file', data, mimeType, filename };
  },
  thinking(text: string, signature?: string): ThinkingPart {
    return { type: 'thinking', text, signature };
  },
};
