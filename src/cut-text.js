/** The start of `text`, up to so many bytes of UTF-8, without half a character at its end. */
export function cutToBytes(text, maxBytes) {
  // More characters than bytes never fit, and the rest can be very long.
  const bytes = Buffer.from(text.slice(0, maxBytes)).subarray(0, maxBytes);
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes, { stream: true });
}
