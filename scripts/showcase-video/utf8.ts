export const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength;
