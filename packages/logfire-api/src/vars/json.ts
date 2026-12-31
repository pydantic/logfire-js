/** `JSON.parse` quotes part of its input, which makes the message differ for each value. */
export function parseSerializedValue(serializedValue: string): unknown {
  try {
    return JSON.parse(serializedValue)
  } catch {
    throw new SyntaxError('Variable value is not valid JSON')
  }
}
