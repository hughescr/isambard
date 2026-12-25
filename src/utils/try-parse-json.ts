/** Decode JSON text, returning the fallback (default undefined) only for invalid JSON. */
export function tryParseJson(text: string, fallback?: unknown): unknown {
    let value = fallback;
    try {
        value = JSON.parse(text);
    } catch{
        // Invalid JSON leaves the fallback in place.
    }
    return value;
}
