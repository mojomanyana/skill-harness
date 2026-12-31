/** The first or the last characters of a text, never half of an emoji. */
export const firstChars = (text: string, count: number): string => text.slice(0, count).replace(/[\uD800-\uDBFF]$/, "");
export const lastChars = (text: string, count: number): string => text.slice(-count).replace(/^[\uDC00-\uDFFF]/, "");
