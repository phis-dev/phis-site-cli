/**
 * Text that Core, a package or a file named, made safe for a terminal: an escape sequence in it could
 * rewrite what the operator reads. Line breaks and tabs stay.
 */
export function printablePhisText(text: string) {
  return text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, "");
}
