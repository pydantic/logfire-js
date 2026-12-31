/** A unique part for placeholders, so they cannot collide with the text around them. */
export function createPlaceholderId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}
