import type { Buffer } from 'node:buffer';

export function deflate(bytes: Buffer): Uint8Array;
export function inflate(bytes: Buffer): Buffer;
